import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

export class Viewer {
  constructor(container) {
    this.container = container;
    this.model = null;
    this.wireframe = false;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.001, 1000);
    this.camera.position.set(0.4, 0.3, 0.6);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;

    this.grid = new THREE.GridHelper(1, 10, 0x3a3a48, 0x26262f);
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.6;
    this.scene.add(this.grid);

    this.loader = new GLTFLoader();
    this._needsRender = true;
    this.controls.addEventListener('change', () => { this._needsRender = true; });

    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(container);
    this.resize();

    const loop = () => {
      this._raf = requestAnimationFrame(loop);
      // controls.update() returns true while damping is still moving the camera
      if (this.controls.update() || this._needsRender) {
        this.renderer.render(this.scene, this.camera);
        this._needsRender = false;
      }
    };
    loop();
  }

  resize() {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this._needsRender = true;
  }

  /** @param {Blob|ArrayBuffer} glb */
  async loadGlb(glb) {
    const buf = glb instanceof Blob ? await glb.arrayBuffer() : glb;
    const gltf = await this.loader.parseAsync(buf, '');
    this.setModel(gltf.scene);
    return this.stats();
  }

  setModel(object) {
    this.clear();
    this.model = object;
    this.scene.add(object);
    this.applyWireframe();
    this.frame();
  }

  clear() {
    if (!this.model) return;
    this.scene.remove(this.model);
    this.model.traverse((o) => {
      if (o.isMesh) {
        o.geometry?.dispose();
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        mats.forEach((m) => {
          Object.values(m).forEach((v) => { if (v && v.isTexture) v.dispose(); });
          m.dispose();
        });
      }
    });
    this.model = null;
    this._needsRender = true;
  }

  frame() {
    if (!this.model) return;
    const box = new THREE.Box3().setFromObject(this.model);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(size.length() / 2, 1e-3);
    const dist = radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.05;
    const dir = new THREE.Vector3(0.6, 0.45, 1).normalize();
    this.camera.position.copy(center).addScaledVector(dir, dist);
    this.camera.near = dist / 100;
    this.camera.far = dist * 100;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(center);
    this.controls.update();

    const g = Math.max(size.x, size.z) * 2.5;
    this.grid.scale.setScalar(g);
    this.grid.position.set(center.x, box.min.y, center.z);
    this._needsRender = true;
  }

  toggleWireframe() {
    this.wireframe = !this.wireframe;
    this.applyWireframe();
    return this.wireframe;
  }

  applyWireframe() {
    this.model?.traverse((o) => {
      if (o.isMesh) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => { m.wireframe = this.wireframe; });
    });
    this._needsRender = true;
  }

  stats() {
    let tris = 0, verts = 0;
    this.model?.traverse((o) => {
      if (o.isMesh) {
        const g = o.geometry;
        verts += g.attributes.position.count;
        tris += g.index ? g.index.count / 3 : g.attributes.position.count / 3;
      }
    });
    const size = this.model ? new THREE.Box3().setFromObject(this.model).getSize(new THREE.Vector3()) : null;
    return { triangles: Math.round(tris), vertices: verts, size };
  }

  /** Small JPEG of the current view (for history thumbnails). */
  snapshot(size = 160) {
    this.renderer.render(this.scene, this.camera);
    const src = this.renderer.domElement;
    const s = size / Math.max(src.width, src.height);
    const c = document.createElement('canvas');
    c.width = Math.round(src.width * s);
    c.height = Math.round(src.height * s);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#1a1a20';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(src, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.75);
  }
}
