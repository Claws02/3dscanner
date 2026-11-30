"""3D Scanner reconstruction server.

    uvicorn backend.server:app --host 0.0.0.0 --port 8000

API (all JSON unless noted; send `Authorization: Bearer <SCANNER_API_KEY>` if a key is set)
    GET    /health                 -> {ok, gpu, version, auth}
    POST   /jobs                   multipart: images=<file>... , options=<json string>
                                   -> {id}
    GET    /jobs/{id}              -> {id, state, progress, message, stats, error}
    GET    /jobs/{id}/model.glb    -> model/gltf-binary
    DELETE /jobs/{id}              -> cancel / delete

Jobs run one at a time on a background thread (one GPU). Finished jobs are kept for
JOB_TTL_SECONDS, then deleted.
"""
from __future__ import annotations

import json
import logging
import os
import secrets
import shutil
import tempfile
import threading
import time
import traceback
import uuid
from pathlib import Path
from queue import Queue
from typing import List, Optional

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

try:  # works both as `backend.server` and as a plain `server` module
    from . import pipeline
except ImportError:  # pragma: no cover
    import pipeline  # type: ignore

VERSION = "1.0.0"
API_KEY = os.environ.get("SCANNER_API_KEY", "").strip()
DATA_DIR = Path(os.environ.get("SCANNER_DATA_DIR", Path(tempfile.gettempdir()) / "scanner-jobs"))
JOB_TTL_SECONDS = int(os.environ.get("SCANNER_JOB_TTL", 3 * 3600))
MAX_IMAGES = int(os.environ.get("SCANNER_MAX_IMAGES", 300))
MAX_UPLOAD_MB = int(os.environ.get("SCANNER_MAX_UPLOAD_MB", 600))
KEEP_INTERMEDIATES = os.environ.get("SCANNER_KEEP_INTERMEDIATES") == "1"

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("scanner.server")
DATA_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="3D Scanner Backend", version=VERSION)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    max_age=86400,
)


class Job:
    def __init__(self, job_id: str, opts: pipeline.Options, n_images: int):
        self.id = job_id
        self.opts = opts
        self.n_images = n_images
        self.state = "queued"  # queued | running | done | error | cancelled
        self.progress = 0.0
        self.message = "Waiting in queue"
        self.stats: dict = {}
        self.error: Optional[str] = None
        self.created = time.time()
        self.finished: Optional[float] = None
        self.token = None
        self.dir = DATA_DIR / job_id
        self.glb: Optional[Path] = None

    def public(self) -> dict:
        d = {
            "id": self.id, "state": self.state, "progress": round(self.progress, 3),
            "message": self.message, "stats": self.stats, "error": self.error,
            "images": self.n_images, "created": self.created,
        }
        if self.state == "queued":
            d["queue_position"] = _queue_position(self.id)
        return d


JOBS: dict[str, Job] = {}
QUEUE: "Queue[str]" = Queue()
LOCK = threading.Lock()


def _queue_position(job_id: str) -> int:
    with LOCK:
        queued = sorted((j for j in JOBS.values() if j.state == "queued"), key=lambda j: j.created)
    return next((i + 1 for i, j in enumerate(queued) if j.id == job_id), 0)


def _gpu_available() -> bool:
    try:
        import pycolmap
        return bool(pycolmap.has_cuda)
    except Exception:  # noqa: BLE001
        return False


def _worker():
    import pycolmap

    while True:
        job_id = QUEUE.get()
        job = JOBS.get(job_id)
        if job is None or job.state != "queued":
            continue
        job.state = "running"
        job.token = pycolmap.CancellationToken()

        def progress(p: float, msg: str, job=job):
            job.progress = max(job.progress, float(p))
            job.message = msg
            log.info("[%s] %3.0f%% %s", job.id[:8], p * 100, msg)

        try:
            res = pipeline.reconstruct(job.dir / "images", job.dir / "work", job.opts, progress, job.token)
            job.glb = res.glb_path
            job.stats = res.stats
            job.state = "done"
            job.message = "Model ready"
        except pipeline.Cancelled:
            job.state = "cancelled"
            job.message = "Cancelled"
        except pipeline.ReconstructionError as e:
            job.state = "error"
            job.error = str(e)
            job.message = "Reconstruction failed"
        except Exception as e:  # noqa: BLE001
            log.error("Job %s crashed:\n%s", job.id, traceback.format_exc())
            job.state = "error"
            job.error = f"{type(e).__name__}: {e}"
            job.message = "Server error"
        finally:
            job.finished = time.time()
            job.token = None
            if not KEEP_INTERMEDIATES:
                pipeline.cleanup_intermediates(job.dir / "work")
                shutil.rmtree(job.dir / "images", ignore_errors=True)


def _janitor():
    while True:
        time.sleep(300)
        now = time.time()
        with LOCK:
            expired = [j for j in JOBS.values() if j.finished and now - j.finished > JOB_TTL_SECONDS]
            for j in expired:
                JOBS.pop(j.id, None)
        for j in expired:
            shutil.rmtree(j.dir, ignore_errors=True)


threading.Thread(target=_worker, daemon=True, name="recon-worker").start()
threading.Thread(target=_janitor, daemon=True, name="janitor").start()


def require_auth(authorization: Optional[str] = Header(default=None)):
    if not API_KEY:
        return
    token = (authorization or "").removeprefix("Bearer ").strip()
    if not secrets.compare_digest(token, API_KEY):
        raise HTTPException(status_code=401, detail="Invalid or missing API key")


def _get_job(job_id: str) -> Job:
    job = JOBS.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Unknown job (it may have expired)")
    return job


@app.get("/health")
def health():
    return {"ok": True, "gpu": _gpu_available(), "version": VERSION, "auth": bool(API_KEY),
            "queued": sum(1 for j in JOBS.values() if j.state in ("queued", "running"))}


@app.post("/jobs", dependencies=[Depends(require_auth)])
async def create_job(images: List[UploadFile] = File(...), options: str = Form("{}")):
    if len(images) < 3:
        raise HTTPException(400, "Upload at least 3 images (20-80 recommended).")
    if len(images) > MAX_IMAGES:
        raise HTTPException(400, f"Too many images (max {MAX_IMAGES}).")
    try:
        opts = pipeline.Options.from_dict(json.loads(options or "{}"))
    except (ValueError, TypeError) as e:
        raise HTTPException(400, f"Bad options JSON: {e}") from e

    job_id = uuid.uuid4().hex
    job = Job(job_id, opts, len(images))
    img_dir = job.dir / "images"
    img_dir.mkdir(parents=True)
    total = 0
    try:
        for i, up in enumerate(images):
            ext = Path(up.filename or "").suffix.lower()
            if ext not in (".jpg", ".jpeg", ".png"):
                ext = ".png" if (up.content_type or "").endswith("png") else ".jpg"
            dest = img_dir / f"frame_{i:04d}{ext}"
            with dest.open("wb") as f:
                while chunk := await up.read(1 << 20):
                    total += len(chunk)
                    if total > MAX_UPLOAD_MB * (1 << 20):
                        raise HTTPException(413, f"Upload exceeds {MAX_UPLOAD_MB} MB")
                    f.write(chunk)
    except HTTPException:
        shutil.rmtree(job.dir, ignore_errors=True)
        raise

    with LOCK:
        JOBS[job_id] = job
    QUEUE.put(job_id)
    log.info("Job %s queued: %d images, %.1f MB, %s", job_id[:8], len(images), total / 1e6, opts)
    return {"id": job_id, "state": job.state}


@app.get("/jobs/{job_id}", dependencies=[Depends(require_auth)])
def job_status(job_id: str):
    return _get_job(job_id).public()


@app.get("/jobs/{job_id}/model.glb", dependencies=[Depends(require_auth)])
def job_model(job_id: str):
    job = _get_job(job_id)
    if job.state != "done" or not job.glb or not job.glb.exists():
        raise HTTPException(409, f"Model not ready (state: {job.state})")
    return FileResponse(job.glb, media_type="model/gltf-binary", filename=f"scan-{job_id[:8]}.glb")


@app.delete("/jobs/{job_id}", dependencies=[Depends(require_auth)])
def job_delete(job_id: str):
    job = _get_job(job_id)
    if job.state == "queued":
        job.state = "cancelled"
        job.message = "Cancelled"
        job.finished = time.time()
    elif job.state == "running" and job.token is not None:
        job.token.cancel()
        job.message = "Cancelling..."
        return {"id": job_id, "state": "cancelling"}
    with LOCK:
        JOBS.pop(job_id, None)
    shutil.rmtree(job.dir, ignore_errors=True)
    return {"id": job_id, "state": "deleted"}
