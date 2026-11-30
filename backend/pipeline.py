"""Photogrammetry pipeline: images -> textured GLB.

Stages
  1. COLMAP (pycolmap) SIFT features + matching + incremental SfM
  2. Dense MVS: undistort + PatchMatch stereo + fusion   (CUDA only)
     -> falls back to the sparse SfM point cloud when CUDA is unavailable
  3. Background crop around the orbit centre, outlier removal
  4. Open3D screened Poisson meshing, density trim, cleanup, decimation
  5. Orientation (up = +Y), centring and scaling to a real-world size
  6. UV atlas + texture projected from the photos (vertex-colour bake fallback)
  7. Export binary glTF (.glb) via trimesh
"""
from __future__ import annotations

import json
import logging
import shutil
import time
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Callable, Optional

import numpy as np

log = logging.getLogger("scanner.pipeline")

ProgressFn = Callable[[float, str], None]


class Cancelled(Exception):
    pass


class ReconstructionError(Exception):
    pass


@dataclass
class Options:
    quality: str = "high"            # "fast" | "high"
    crop_background: bool = True     # keep only geometry near the orbit centre
    remove_ground: bool = True       # drop the table/floor plane the object stands on
    target_size_m: float = 0.30      # longest side of the exported model, metres
    texture_size: int = 2048
    max_image_size: int = 1600       # SfM/MVS working resolution

    @classmethod
    def from_dict(cls, d: Optional[dict]) -> "Options":
        d = d or {}
        o = cls()
        for k in asdict(o):
            if k in d and d[k] is not None:
                setattr(o, k, type(getattr(o, k))(d[k]))
        if o.quality not in ("fast", "high"):
            o.quality = "high"
        o.texture_size = int(np.clip(o.texture_size, 512, 4096))
        o.max_image_size = int(np.clip(o.max_image_size, 640, 3200))
        o.target_size_m = float(np.clip(o.target_size_m, 0.01, 100.0))
        return o


@dataclass
class Result:
    glb_path: Path
    stats: dict = field(default_factory=dict)


def _cam_from_world(img):
    cfw = img.cam_from_world
    return cfw() if callable(cfw) else cfw


def _check(token):
    if token is None:
        return
    c = token.is_cancelled
    if c() if callable(c) else c:
        raise Cancelled()


# --------------------------------------------------------------------------- #
# 1. Structure from Motion
# --------------------------------------------------------------------------- #
def run_sfm(image_dir: Path, work: Path, opts: Options, use_gpu: bool, progress: ProgressFn, token):
    import pycolmap

    db = work / "database.db"
    sparse = work / "sparse"
    sparse.mkdir(parents=True, exist_ok=True)
    names = sorted(p.name for p in image_dir.iterdir() if p.suffix.lower() in (".jpg", ".jpeg", ".png"))
    if len(names) < 3:
        raise ReconstructionError(f"Need at least 3 images, got {len(names)}.")

    device = pycolmap.Device.cuda if use_gpu else pycolmap.Device.cpu

    progress(0.05, f"Extracting features from {len(names)} images")
    ext = pycolmap.FeatureExtractionOptions()
    ext.max_image_size = opts.max_image_size
    ext.sift.max_num_features = 8192 if opts.quality == "high" else 4096
    if opts.quality == "high":
        ext.sift.estimate_affine_shape = False
        ext.sift.domain_size_pooling = not use_gpu  # DSP is CPU-only in COLMAP
    reader = pycolmap.ImageReaderOptions()
    reader.camera_model = "SIMPLE_RADIAL"
    # All frames from one video / one phone -> share intrinsics; more robust.
    pycolmap.extract_features(
        db, image_dir, image_names=names, camera_mode=pycolmap.CameraMode.SINGLE,
        reader_options=reader, extraction_options=ext, device=device, cancellation_token=token,
    )
    _check(token)

    progress(0.15, "Matching features")
    mopts = pycolmap.FeatureMatchingOptions()
    mopts.guided_matching = opts.quality == "high"
    if len(names) <= 150:
        pycolmap.match_exhaustive(db, matching_options=mopts, device=device, cancellation_token=token)
    else:
        pair = pycolmap.SequentialPairingOptions()
        pair.overlap = 20
        pair.quadratic_overlap = True
        pycolmap.match_sequential(db, matching_options=mopts, pairing_options=pair,
                                  device=device, cancellation_token=token)
    _check(token)

    progress(0.25, "Solving camera poses (SfM)")
    inc = pycolmap.IncrementalPipelineOptions()
    inc.multiple_models = False
    inc.extract_colors = True
    inc.num_threads = -1
    recs = pycolmap.incremental_mapping(db, image_dir, sparse, options=inc, cancellation_token=token)
    _check(token)
    if not recs:
        raise ReconstructionError(
            "Could not solve camera poses. Use more overlap between frames, "
            "a textured object, steady lighting and less motion blur."
        )
    best_id, rec = max(recs.items(), key=lambda kv: kv[1].num_reg_images())
    model_dir = sparse / str(best_id)
    dropped = drop_pose_outliers(rec)
    if dropped:
        log.warning("Dropped %d inconsistent camera(s): %s", len(dropped), ", ".join(dropped))
        model_dir = sparse / "clean"
        model_dir.mkdir(exist_ok=True)
        rec.write(str(model_dir))
    if rec.num_reg_images() < 3:
        raise ReconstructionError("Only %d images could be registered." % rec.num_reg_images())
    log.info("SfM: %d/%d images, %d points", rec.num_reg_images(), len(names), rec.num_points3D())
    return rec, model_dir, len(names)


def drop_pose_outliers(rec, factor: float = 3.0):
    """Deregister cameras that jump away from their neighbours in capture order.

    Frames are uploaded in capture order (video time / photo order), so consecutive
    cameras should be close. Symmetric or repetitive objects can make SfM register a
    frame at a wrong but self-consistent pose; such a frame would smear the texture
    and create ghost geometry. Returns the names of dropped images.
    """
    imgs = sorted((im for im in rec.images.values() if im.has_pose), key=lambda im: im.name)
    if len(imgs) < 8:
        return []
    C = []
    for im in imgs:
        cfw = _cam_from_world(im)
        C.append(-np.asarray(cfw.rotation.matrix()).T @ np.asarray(cfw.translation))
    C = np.array(C)
    step = np.linalg.norm(np.diff(C, axis=0), axis=1)
    med = float(np.median(step))
    if med <= 0:
        return []
    d = lambda i, j: float(np.linalg.norm(C[i] - C[j]))
    lim = factor * med
    bad = []
    for i in range(len(imgs)):
        if 0 < i < len(imgs) - 1:
            # spike: far from both neighbours while the neighbours are close to each other
            if d(i, i - 1) > lim and d(i, i + 1) > lim and d(i - 1, i + 1) < lim:
                bad.append(i)
        else:
            j, k = (1, 2) if i == 0 else (i - 1, i - 2)
            if d(i, j) > lim and d(j, k) < lim:
                bad.append(i)
    if len(bad) > 0.2 * len(imgs):  # not an ordered capture; don't trust the heuristic
        return []
    names = []
    for i in bad:
        rec.deregister_frame(imgs[i].frame_id)
        names.append(imgs[i].name)
    return names


# --------------------------------------------------------------------------- #
# 2. Dense MVS (CUDA)
# --------------------------------------------------------------------------- #
def run_mvs(image_dir: Path, model_dir: Path, work: Path, opts: Options, progress: ProgressFn, token):
    import pycolmap

    dense = work / "dense"
    progress(0.35, "Undistorting images")
    und = pycolmap.UndistortCameraOptions()
    und.max_image_size = opts.max_image_size
    pycolmap.undistort_images(dense, model_dir, image_dir, undistort_options=und, cancellation_token=token)
    _check(token)

    progress(0.42, "Dense stereo (PatchMatch on GPU)")
    pm = pycolmap.PatchMatchOptions()
    pm.max_image_size = opts.max_image_size if opts.quality == "high" else min(opts.max_image_size, 1000)
    pm.geom_consistency = True
    pm.num_iterations = 5 if opts.quality == "high" else 3
    pycolmap.patch_match_stereo(dense, options=pm, cancellation_token=token)
    _check(token)

    progress(0.65, "Fusing depth maps")
    sf = pycolmap.StereoFusionOptions()
    sf.max_image_size = pm.max_image_size
    sf.min_num_pixels = 4 if opts.quality == "high" else 3
    fused = dense / "fused.ply"
    pycolmap.stereo_fusion(fused, dense, options=sf, output_type="PLY", cancellation_token=token)
    _check(token)
    return fused, dense


# --------------------------------------------------------------------------- #
# Geometry helpers
# --------------------------------------------------------------------------- #
def camera_geometry(rec):
    """Camera centres, viewing directions and 'up' vectors in world space."""
    centers, dirs, ups = [], [], []
    for img in rec.images.values():
        if not img.has_pose:
            continue
        cfw = _cam_from_world(img)
        R = np.asarray(cfw.rotation.matrix())
        t = np.asarray(cfw.translation)
        centers.append(-R.T @ t)
        dirs.append(R.T @ np.array([0.0, 0.0, 1.0]))   # camera looks along +Z
        ups.append(R.T @ np.array([0.0, -1.0, 0.0]))   # image up is -Y
    return np.array(centers), np.array(dirs), np.array(ups)


def orbit_center(centers, dirs):
    """Least-squares point closest to all camera optical axes."""
    A = np.zeros((3, 3))
    b = np.zeros(3)
    for c, d in zip(centers, dirs):
        P = np.eye(3) - np.outer(d, d)
        A += P
        b += P @ c
    try:
        return np.linalg.solve(A, b)
    except np.linalg.LinAlgError:
        return centers.mean(axis=0)


def up_vector(centers, ups):
    """Up = normal of the plane the cameras orbit in, signed by the cameras' up vectors."""
    mean_up = ups.mean(axis=0)
    if len(centers) >= 4:
        c = centers - centers.mean(axis=0)
        _, s, vt = np.linalg.svd(c, full_matrices=False)
        n = vt[2]
        # Only trust the plane normal if the cameras actually spread in 2 dims.
        if s[1] > 1e-6 and s[2] / s[1] < 0.5:
            return n if n @ mean_up >= 0 else -n
    n = np.linalg.norm(mean_up)
    return mean_up / n if n > 1e-9 else np.array([0.0, 1.0, 0.0])


def rotation_to(a, b):
    a = a / np.linalg.norm(a)
    b = b / np.linalg.norm(b)
    v = np.cross(a, b)
    c = float(a @ b)
    if c < -0.999999:
        axis = np.cross(a, [1, 0, 0])
        if np.linalg.norm(axis) < 1e-6:
            axis = np.cross(a, [0, 1, 0])
        axis /= np.linalg.norm(axis)
        return 2 * np.outer(axis, axis) - np.eye(3)
    vx = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
    return np.eye(3) + vx + vx @ vx * (1.0 / (1.0 + c))


# --------------------------------------------------------------------------- #
# 3-4. Point cloud -> mesh
# --------------------------------------------------------------------------- #
def load_points(rec, fused: Optional[Path]):
    import open3d as o3d

    if fused is not None and fused.exists():
        pcd = o3d.io.read_point_cloud(str(fused))
        if len(pcd.points) > 0:
            return pcd, "dense"
    # Sparse fallback. Seed each point's normal with the mean direction towards the
    # cameras that observed it, so normal estimation can orient itself correctly.
    centers = {}
    for img in rec.images.values():
        if img.has_pose:
            cfw = _cam_from_world(img)
            centers[img.image_id] = -np.asarray(cfw.rotation.matrix()).T @ np.asarray(cfw.translation)
    xyz, rgb, view = [], [], []
    for p in rec.points3D.values():
        cs = [centers[el.image_id] for el in p.track.elements if el.image_id in centers]
        if not cs:
            continue
        x = np.asarray(p.xyz, dtype=np.float64)
        dvec = (np.asarray(cs) - x)
        dvec /= np.linalg.norm(dvec, axis=1, keepdims=True) + 1e-12
        v = dvec.mean(0)
        xyz.append(x)
        rgb.append(np.asarray(p.color, dtype=np.float64) / 255.0)
        view.append(v / (np.linalg.norm(v) + 1e-12))
    pcd = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(np.array(xyz)))
    pcd.colors = o3d.utility.Vector3dVector(np.array(rgb))
    pcd.normals = o3d.utility.Vector3dVector(np.array(view))
    return pcd, "sparse"


def crop_to_object(pcd, centers, dirs):
    """Keep points within a sphere around the orbit centre (drops floor/background)."""
    center = orbit_center(centers, dirs)
    pts = np.asarray(pcd.points)
    cam_dist = np.median(np.linalg.norm(centers - center, axis=1))
    d = np.linalg.norm(pts - center, axis=1)
    radius = 0.65 * cam_dist
    keep = np.where(d < radius)[0]
    if len(keep) < 0.05 * len(pts) or len(keep) < 200:
        # Probably not an orbit capture (e.g. a few photos) - keep everything.
        return pcd, center, False
    return pcd.select_by_index(keep), center, True


def remove_support_plane(pcd, up):
    """RANSAC the dominant plane; if it is horizontal and under the object, delete it."""
    pts = np.asarray(pcd.points)
    if len(pts) < 500:
        return pcd, False
    diag = float(np.linalg.norm(pts.max(0) - pts.min(0)))
    model, inliers = pcd.segment_plane(distance_threshold=diag * 0.008, ransac_n=3, num_iterations=2000)
    n = np.asarray(model[:3], dtype=np.float64)
    d = float(model[3]) / np.linalg.norm(n)
    n /= np.linalg.norm(n)
    if n @ up < 0:
        n, d = -n, -d
    if n @ up < 0.85 or len(inliers) < 0.08 * len(pts):
        return pcd, False
    height = pts @ n + d                       # signed distance above the plane
    if np.median(height) < 0:                  # plane is above most points: not a floor
        return pcd, False
    keep = np.where(height > diag * 0.012)[0]  # drop plane + anything under it
    if len(keep) < 200:
        return pcd, False
    return pcd.select_by_index(keep), True


def mesh_from_points(pcd, opts: Options, density: str, progress: ProgressFn, token):
    import open3d as o3d

    progress(0.72, f"Cleaning {len(pcd.points):,} points")
    if len(pcd.points) > 3_000_000:
        pcd = pcd.random_down_sample(3_000_000 / len(pcd.points))
    nb = 20 if density == "dense" else 8
    pcd, _ = pcd.remove_statistical_outlier(nb_neighbors=nb, std_ratio=2.0)
    if len(pcd.points) < 100:
        raise ReconstructionError("Too few 3D points survived cleanup (%d)." % len(pcd.points))

    bbox = pcd.get_axis_aligned_bounding_box()
    diag = float(np.linalg.norm(bbox.get_extent()))

    if density != "dense" or not pcd.has_normals():
        # Open3D orients freshly estimated normals to agree with the existing ones
        # (the camera-facing seeds from load_points), so orientation stays correct.
        pcd.estimate_normals(o3d.geometry.KDTreeSearchParamHybrid(radius=diag * 0.03, max_nn=30))
    _check(token)

    progress(0.76, "Building surface (Poisson)")
    depth = (10 if opts.quality == "high" else 9) if density == "dense" else 7
    mesh, dens = o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(pcd, depth=depth, scale=1.1, linear_fit=False)
    dens = np.asarray(dens)
    # Trim the "balloon"/webs Poisson invents where there were no points:
    #  - very low density (far outside the data), and
    #  - vertices farther from any measured point than a few point spacings.
    # Density ~ octree depth of the supporting samples. Unsupported regions sit
    # well below the median; a quantile cut would punch pinholes in good surface.
    if density == "dense":
        mesh.remove_vertices_by_mask(dens < np.median(dens) - 1.0)
    else:
        # Sparse clouds: Poisson balloons dominate the low-density tail; cut it hard.
        mesh.remove_vertices_by_mask(dens < np.quantile(dens, 0.15))
    spacing = float(np.median(np.asarray(pcd.compute_nearest_neighbor_distance())))
    verts = o3d.geometry.PointCloud(mesh.vertices)
    d = np.asarray(verts.compute_point_cloud_distance(pcd))
    # Webs sit far from the data; isolated real-surface vertices are only slightly off.
    k = 6.0 if density == "dense" else 3.0
    mesh.remove_vertices_by_mask(d > max(k * spacing, diag * 0.012))
    log.info("Poisson trim: %d triangles left (spacing %.4g)", len(mesh.triangles), spacing)
    mesh = mesh.crop(bbox.scale(1.05, bbox.get_center()))
    _check(token)

    progress(0.80, "Cleaning mesh")
    mesh.remove_degenerate_triangles()
    mesh.remove_duplicated_triangles()
    mesh.remove_duplicated_vertices()
    mesh.remove_non_manifold_edges()
    if len(mesh.triangles) == 0:
        raise ReconstructionError("Surface reconstruction produced an empty mesh.")
    tri_clusters, cluster_n, _ = mesh.cluster_connected_triangles()
    tri_clusters = np.asarray(tri_clusters)
    cluster_n = np.asarray(cluster_n)
    mesh.remove_triangles_by_mask(cluster_n[tri_clusters] < 0.05 * cluster_n.max())
    mesh.remove_unreferenced_vertices()
    log.info("After cleanup: %d triangles", len(mesh.triangles))

    target = 200_000 if opts.quality == "high" else 60_000
    if len(mesh.triangles) > target:
        progress(0.83, f"Simplifying {len(mesh.triangles):,} -> {target:,} triangles")
        mesh = mesh.simplify_quadric_decimation(target)
    mesh = make_manifold(mesh)
    log.info("Final mesh: %d triangles", len(mesh.triangles))
    if len(mesh.triangles) == 0:
        raise ReconstructionError("Mesh cleanup removed every triangle.")
    mesh.compute_vertex_normals()
    return mesh


def make_manifold(mesh, rounds: int = 4):
    """UV unwrapping needs a manifold mesh; decimation can leave bow-ties and fins."""
    for _ in range(rounds):
        mesh.remove_degenerate_triangles()
        mesh.remove_duplicated_triangles()
        mesh.remove_duplicated_vertices()
        mesh.remove_non_manifold_edges()
        bad_v = np.asarray(mesh.get_non_manifold_vertices())
        if len(bad_v):
            mesh.remove_vertices_by_index(bad_v.tolist())
        mesh.remove_unreferenced_vertices()
        if mesh.is_edge_manifold() and mesh.is_vertex_manifold():
            break
    return mesh


# --------------------------------------------------------------------------- #
# 6. Texturing
# --------------------------------------------------------------------------- #
def texture_mesh(mesh, rec, image_root: Path, opts: Options, progress: ProgressFn, token):
    """Returns (vertices, faces, uvs, normals, texture_rgb_uint8) with per-corner-unique verts."""
    import open3d as o3d
    import open3d.core as o3c

    progress(0.86, "Unwrapping UVs")
    tm = o3d.t.geometry.TriangleMesh.from_legacy(mesh)
    try:
        tm.compute_uvatlas(size=opts.texture_size, parallel_partitions=4 if len(mesh.triangles) > 100_000 else 1)
    except RuntimeError as e:
        log.warning("UV unwrapping failed (%s); exporting vertex colours only", e)
        V = np.asarray(mesh.vertices)
        F = np.asarray(mesh.triangles).astype(np.int64)
        N = np.asarray(mesh.vertex_normals)
        C = np.asarray(mesh.vertex_colors) if mesh.has_vertex_colors() else None
        return V, F, None, N, C, "vertex-colors-only"
    _check(token)

    tex, method = None, "vertex-colors"
    try:
        progress(0.90, "Projecting photos onto texture")
        tex = project_photos(tm, rec, image_root, opts.texture_size, token)
        method = "photo-projection"
    except Cancelled:
        raise
    except Exception as e:  # noqa: BLE001
        log.warning("Photo projection failed (%s); baking vertex colours instead", e)
    if tex is None:
        if "colors" in tm.vertex:
            baked = tm.bake_vertex_attr_textures(opts.texture_size, {"colors"}, update_material=False)["colors"].numpy()
            filled = baked.sum(-1) > 0
            tex = np.clip(dilate_texture(baked * 255.0, filled), 0, 255).astype(np.uint8)
        else:
            tex = np.full((opts.texture_size, opts.texture_size, 3), 200, np.uint8)

    V = tm.vertex.positions.numpy()
    F = tm.triangle.indices.numpy().astype(np.int64)
    UV = tm.triangle.texture_uvs.numpy().reshape(-1, 2)  # per corner
    N = tm.vertex.normals.numpy() if "normals" in tm.vertex else None
    # Unique vertex per corner (seams need it), then let trimesh merge identical ones.
    V2 = V[F.reshape(-1)]
    N2 = N[F.reshape(-1)] if N is not None else None
    F2 = np.arange(len(V2)).reshape(-1, 3)
    return V2, F2, UV, N2, tex, method


def _bilinear(img, u, v):
    """Sample HxWx3 float image at continuous pixel coords (pixel centres at .5)."""
    h, w = img.shape[:2]
    x = np.clip(u - 0.5, 0, w - 1.001)
    y = np.clip(v - 0.5, 0, h - 1.001)
    x0 = x.astype(np.int32)
    y0 = y.astype(np.int32)
    fx = (x - x0)[:, None]
    fy = (y - y0)[:, None]
    a = img[y0, x0]
    b = img[y0, x0 + 1]
    c = img[y0 + 1, x0]
    d = img[y0 + 1, x0 + 1]
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy


def dilate_texture(tex: np.ndarray, filled: np.ndarray, iters: int = 24) -> np.ndarray:
    """Bleed chart colours into the empty gutter so filtering/mipmaps don't pull in black."""
    tex = tex.astype(np.float32)
    filled = filled.copy()
    for _ in range(iters):
        if filled.all():
            break
        acc = np.zeros_like(tex)
        cnt = np.zeros(filled.shape, np.float32)
        for dy, dx in ((0, 1), (0, -1), (1, 0), (-1, 0), (1, 1), (1, -1), (-1, 1), (-1, -1)):
            m = np.roll(filled, (dy, dx), axis=(0, 1))
            acc += np.roll(tex, (dy, dx), axis=(0, 1)) * m[..., None]
            cnt += m
        grow = (~filled) & (cnt > 0)
        tex[grow] = acc[grow] / cnt[grow, None]
        filled |= grow
    return tex


def project_photos(tm, rec, image_root: Path, size: int, token, max_views: int = 60):
    """Visibility-aware texture projection.

    Every texel gets its 3D position/normal (baked through the UV atlas). For each
    registered photo we project the texels with COLMAP's own camera model (handles
    lens distortion), discard texels that are occluded (ray cast against the mesh) or
    seen at a grazing angle, and blend colours weighted by cos(angle)^4 so the most
    head-on view dominates. Texels no photo sees fall back to vertex colours.
    """
    import open3d as o3d
    import open3d.core as o3c
    from PIL import Image

    n = tm.vertex.positions.shape[0]
    tm.vertex["texmask"] = o3c.Tensor(np.ones((n, 1), np.float32))
    attrs = {"positions", "normals", "texmask"} | ({"colors"} if "colors" in tm.vertex else set())
    baked = tm.bake_vertex_attr_textures(size, attrs, margin=2.0, fill=0.0, update_material=False)
    try:
        del tm.vertex["texmask"]
    except Exception:  # noqa: BLE001
        pass
    mask = baked["texmask"].numpy()[..., 0] > 0.5
    P = baked["positions"].numpy()[mask].astype(np.float64)
    Nn = baked["normals"].numpy()[mask].astype(np.float64)
    Nn /= np.linalg.norm(Nn, axis=1, keepdims=True) + 1e-12

    geo = o3d.t.geometry.TriangleMesh()
    geo.vertex.positions = tm.vertex.positions.to(o3c.float32)
    geo.triangle.indices = tm.triangle.indices.to(o3c.uint32)
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(geo)
    diag = float(np.linalg.norm(P.max(0) - P.min(0)))

    acc = np.zeros((len(P), 3), np.float64)
    wsum = np.zeros(len(P), np.float64)
    reg = [im for im in rec.images.values() if im.has_pose]
    reg = reg[:: max(1, int(np.ceil(len(reg) / max_views)))]
    used = 0
    for img in reg:
        _check(token)
        path = image_root / img.name
        if not path.exists():
            continue
        cam = rec.cameras[img.camera_id]
        photo = np.asarray(Image.open(path).convert("RGB"), dtype=np.float32)
        sx, sy = photo.shape[1] / cam.width, photo.shape[0] / cam.height
        cfw = _cam_from_world(img)
        R = np.asarray(cfw.rotation.matrix())
        t = np.asarray(cfw.translation)
        center = -R.T @ t

        pc = P @ R.T + t
        cand = pc[:, 2] > 1e-6
        ray = P - center
        dist = np.linalg.norm(ray, axis=1)
        ray /= dist[:, None] + 1e-12
        cosang = -(ray * Nn).sum(1)
        cand &= cosang > 0.15
        idx = np.nonzero(cand)[0]
        if len(idx) == 0:
            continue
        uv = cam.img_from_cam(pc[idx], check_cheirality=False)
        u, v = uv[:, 0] * sx, uv[:, 1] * sy
        inside = (u >= 1) & (v >= 1) & (u < photo.shape[1] - 1) & (v < photo.shape[0] - 1)
        idx, u, v = idx[inside], u[inside], v[inside]
        if len(idx) == 0:
            continue
        rays = np.concatenate([np.repeat(center[None], len(idx), 0), ray[idx]], axis=1).astype(np.float32)
        t_hit = scene.cast_rays(o3c.Tensor(rays))["t_hit"].numpy()
        visible = np.abs(t_hit - dist[idx]) < 0.004 * diag + 0.01 * dist[idx]
        idx, u, v = idx[visible], u[visible], v[visible]
        if len(idx) == 0:
            continue
        w = cosang[idx] ** 4
        acc[idx] += _bilinear(photo, u, v) * w[:, None]
        wsum[idx] += w
        used += 1
    if used < 2:
        raise RuntimeError("fewer than 2 usable views")

    out = np.zeros((size, size, 3), np.float32)
    if "colors" in baked:
        out[:] = np.clip(baked["colors"].numpy(), 0, 1) * 255.0
    else:
        out[:] = 200
    seen = wsum > 0
    cols = out[mask]
    cols[seen] = acc[seen] / wsum[seen, None]
    out[mask] = cols
    out = dilate_texture(out, mask)
    log.info("Texture: %d views, %.1f%% of texels seen", used, 100.0 * seen.mean())
    return np.clip(out, 0, 255).astype(np.uint8)


# --------------------------------------------------------------------------- #
# 7. Export
# --------------------------------------------------------------------------- #
def export_glb(V, F, UV, N, tex, path: Path):
    """tex is an HxWx3 texture when UV is given, else per-vertex RGB colours (0..1) or None."""
    import trimesh
    from PIL import Image

    if UV is None:
        colors = None if tex is None else np.clip(np.asarray(tex) * 255, 0, 255).astype(np.uint8)
        mesh = trimesh.Trimesh(vertices=V, faces=F, vertex_normals=N, vertex_colors=colors, process=False)
        path.write_bytes(trimesh.Scene(mesh).export(file_type="glb", include_normals=True))
        return len(mesh.vertices), len(mesh.faces)

    # Open3D UVs use the OpenGL convention (origin bottom-left), which is also what
    # trimesh expects: it flips V itself when writing glTF. Do not flip here.
    uv = UV.copy()
    img = Image.fromarray(tex)
    material = trimesh.visual.material.PBRMaterial(
        baseColorTexture=img, metallicFactor=0.0, roughnessFactor=0.9, doubleSided=False
    )
    visual = trimesh.visual.TextureVisuals(uv=uv, material=material)
    mesh = trimesh.Trimesh(vertices=V, faces=F, vertex_normals=N, visual=visual, process=False)
    mesh.merge_vertices(merge_tex=False, merge_norm=False)
    scene = trimesh.Scene(mesh)
    path.write_bytes(scene.export(file_type="glb", include_normals=True))
    return len(mesh.vertices), len(mesh.faces)


# --------------------------------------------------------------------------- #
# Orchestration
# --------------------------------------------------------------------------- #
def reconstruct(image_dir: Path, work: Path, opts: Options, progress: ProgressFn,
                token=None, use_gpu: Optional[bool] = None) -> Result:
    import pycolmap

    t0 = time.time()
    if use_gpu is None:
        use_gpu = bool(pycolmap.has_cuda)
    work.mkdir(parents=True, exist_ok=True)

    rec, model_dir, n_input = run_sfm(image_dir, work, opts, use_gpu, progress, token)
    stats = {"images_input": n_input, "images_registered": rec.num_reg_images(),
             "sparse_points": rec.num_points3D(), "gpu": use_gpu}

    fused, tex_rec, tex_root = None, rec, image_dir
    if use_gpu:
        fused, dense = run_mvs(image_dir, model_dir, work, opts, progress, token)
        # Texture from the undistorted images (pinhole cameras, matches projection model).
        tex_rec = pycolmap.Reconstruction(str(dense / "sparse"))
        tex_root = dense / "images"
    else:
        progress(0.65, "No CUDA GPU: meshing sparse points (low detail)")
        # Projection assumes pinhole; SIMPLE_RADIAL distortion from phones is small.

    pcd, density = load_points(rec, fused)
    stats["points"] = len(pcd.points)
    stats["density"] = density

    centers, dirs, ups = camera_geometry(rec)
    up = up_vector(centers, ups)
    if opts.crop_background:
        pcd, _, cropped = crop_to_object(pcd, centers, dirs)
        stats["cropped"] = cropped
    if opts.remove_ground:
        pcd, ground = remove_support_plane(pcd, up)
        stats["ground_removed"] = ground
    _check(token)

    mesh = mesh_from_points(pcd, opts, density, progress, token)

    V, F, UV, N, tex, method = texture_mesh(mesh, tex_rec, tex_root, opts, progress, token)
    stats["texture"] = method
    _check(token)

    # Orientation and scale: up -> +Y, base on y=0, centred, longest side = target size.
    progress(0.95, "Orienting and scaling model")
    R = rotation_to(up, np.array([0.0, 1.0, 0.0]))
    V = V @ R.T
    if N is not None:
        N = N @ R.T
    mn, mx = V.min(axis=0), V.max(axis=0)
    s = opts.target_size_m / max(float((mx - mn).max()), 1e-9)
    V = (V - np.array([(mn[0] + mx[0]) / 2, mn[1], (mn[2] + mx[2]) / 2])) * s

    progress(0.97, "Writing GLB")
    glb = work / "model.glb"
    nv, nf = export_glb(V, F, UV, N, tex, glb)
    stats.update({"vertices": nv, "triangles": nf, "size_m": opts.target_size_m,
                  "seconds": round(time.time() - t0, 1), "glb_bytes": glb.stat().st_size})
    (work / "stats.json").write_text(json.dumps(stats, indent=2))
    progress(1.0, "Done")
    return Result(glb_path=glb, stats=stats)


def cleanup_intermediates(work: Path):
    for name in ("database.db", "dense", "sparse"):
        p = work / name
        if p.is_dir():
            shutil.rmtree(p, ignore_errors=True)
        elif p.exists():
            p.unlink(missing_ok=True)
