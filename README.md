# 3D Object Scanner (iOS PWA)

An open-source, zero-build Progressive Web App (PWA) designed for **iPhone 15 Pro Max and newer**. Capture or select a walk-around video (or photo), automatically filter out blurry frames on-device, reconstruct a 3D model, preview it in 3D, and save `.USDZ` or `.GLB` files straight to your iPhone.

## Features
- **100% Phone-Friendly Setup:** Zero build step—deploys directly to GitHub Pages.
- **Smart Blur Rejection:** Samples 1.5× frames on-device and scores sharpness via Laplacian variance, discarding blurry frames before upload.
- **iOS Memory Safe:** Caps frame resolution at 1080px, reuses canvases, and revokes `ObjectURL`s immediately.
- **Native iOS Export:** Saves `.USDZ` via the iOS Share Sheet (Save to Files / AirDrop), downloads `.GLB`, and launches **AR QuickLook** (`rel="ar"`).
- **Offline Scan History:** Stores past 3D models in IndexedDB on your phone.
- **Offline Demo Mode:** Test the full extraction, 3D viewer, and `.USDZ` export pipeline immediately without a backend.

## Deploy & Install (All From Your iPhone)
1. Create a new public repository on GitHub.
2. Upload the contents of this folder to the `main` branch.
3. Go to **Settings → Pages → Source: Deploy from a branch (`main`)** and save.
4. Open your `https://<username>.github.io/<repo>/` URL in **Safari** on your iPhone.
5. Tap **Share → Add to Home Screen**.

## Connecting a Real 3D Backend
Open the **⚙️ Settings** drawer in the app and switch from **Demo Mode** to **Custom Server / Google Colab**:
- **Free GPU via Google Colab:** Upload `backend/colab_backend.ipynb` to Google Colab, switch runtime to **T4 GPU**, run both cells, and paste the printed `https://xxxx.trycloudflare.com/reconstruct` URL into the app.
- **Local Mac/PC:** Run `pip install -r backend/requirements.txt` and `uvicorn backend.server:app --host 0.0.0.0 --port 8000`.
