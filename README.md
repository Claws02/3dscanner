# 3D Object Scanner (iPhone PWA + free Colab GPU backend)

Record a walk-around video (or a set of photos) of an object on your iPhone. The app picks the sharpest frames on-device and sends them to your own reconstruction server, which runs on a free Google Colab GPU. You get back a textured 3D model you can view, save as `.GLB` / `.USDZ`, or place in your room with AR Quick Look.

Where things stand and what's next: [`docs/STATUS.md`](docs/STATUS.md). What was done: [`docs/LOG.md`](docs/LOG.md).

No build step, no paid APIs, everything open source.

## How it works

**On the phone (`index.html`, `src/`)**
- `frameExtractor.js`: samples about 1.5× the target number of frames from the video, scores sharpness (variance of the Laplacian) and keeps the sharpest frame in each time slot, so coverage around the object stays even.
- `adapters/index.js`: uploads the frames, polls the job, downloads the model. Jobs survive the app being backgrounded or reloaded and resume automatically. **Demo Mode** builds an offline relief (not a real scan) so you can try the viewer and exports without a server.
- `viewer.js`: three.js viewer (orbit, wireframe, reset).
- `exporter.js`: USDZ via three.js `USDZExporter`, iOS share sheet saving, AR Quick Look.
- `storage.js`: scan history in IndexedDB, on the device.
- `sw.js`: offline app shell. It never touches backend requests.

**On the server (`backend/`)**
1. COLMAP (via `pycolmap`): SIFT features, matching, incremental Structure-from-Motion.
2. Drops cameras whose pose jumps out of capture order (protects against symmetric objects).
3. CUDA PatchMatch dense stereo and depth-map fusion, producing a dense coloured point cloud.
4. Crops to the object (cameras' orbit centre) and removes the table/floor plane (RANSAC).
5. Screened Poisson surface, trimmed to where real points exist, cleaned and decimated.
6. UV atlas, then a texture projected from the photos with ray-cast occlusion tests.
7. Turns the model upright (+Y), puts its base at y=0 and scales it to the real size you set, then writes `.glb`.

Without a GPU, step 3 is skipped and the mesh is built from the sparse SfM points (low detail).

## Setup (all from your iPhone)

### 1. Host the app (GitHub Pages)
1. Repo **Settings → Pages → Deploy from a branch → `main` / root**, then Save.
2. Open `https://<username>.github.io/3dscanner/` in **Safari** and tap **Share → Add to Home Screen**.

### 2. Start the backend (Google Colab, free)
1. Open `backend/colab_backend.ipynb` in Colab (on GitHub, open the file, then use "Open in Colab", or upload it at colab.research.google.com).
2. **Runtime → Change runtime type → T4 GPU**.
3. Run cell 1 (install, about 3 min), then cell 2.
4. Cell 2 prints a link: **"Open the scanner app, already configured"**. Tap it. The backend URL and API key are filled in for you; the key stays in the link's `#fragment` and is never sent to GitHub.
   (If your Pages URL differs, change `APP_URL` in cell 2, or paste the URL and key into ⚙️ Settings by hand.)

The tunnel URL changes each time you rerun cell 2, so just tap the new link. Colab stops idle sessions after a while.

### 3. Scan
- Walk slowly around the object: one lap at its height, one lap higher looking down. 20–60 s.
- Even light. Textured, matte objects work best; shiny, transparent or plain single-colour objects don't.
- A patterned surface under the object (newspaper) helps tracking.
- Choose the video, then tap **Build 3D Model**. Expect about 3–15 min on a T4 depending on quality and frames.

## Settings
| Setting | Meaning |
|---|---|
| Quality | `high`: 8k features, 200k triangles, Poisson depth 10. `fast`: lighter. |
| Target frames | How many sharp frames to keep from a video (20–120). |
| Frame resolution | Long side of uploaded frames. 1600 px is a good balance. |
| Real object size | Longest side of the exported model. Photogrammetry has no absolute scale. |
| Crop / remove floor | Background cleanup. Turn off for scenes or objects not on a surface. |

## Running the backend elsewhere
```bash
pip install -r backend/requirements.txt   # use pycolmap-cuda12 instead of pycolmap on an NVIDIA box
SCANNER_API_KEY=choose-a-secret uvicorn backend.server:app --host 0.0.0.0 --port 8000
```
Expose it over HTTPS (the PWA runs on HTTPS), for example with `cloudflared tunnel --url http://localhost:8000`.

API: `GET /health`, `POST /jobs` (multipart `images[]` + `options` JSON), `GET /jobs/{id}`, `GET /jobs/{id}/model.glb`, `DELETE /jobs/{id}`. Send `Authorization: Bearer <key>` when `SCANNER_API_KEY` is set.

Env vars: `SCANNER_API_KEY`, `SCANNER_DATA_DIR`, `SCANNER_JOB_TTL` (seconds, default 3 h), `SCANNER_MAX_IMAGES` (300), `SCANNER_MAX_UPLOAD_MB` (600), `SCANNER_KEEP_INTERMEDIATES=1`.
