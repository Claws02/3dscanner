// Reconstruction engines. Each adapter exposes:
//   reconstruct({frames, thumb, options, onProgress, signal}) -> {glb: Blob, stats}
// onProgress(fraction 0..1, message) covers the adapter's own share of the work.
import * as THREE from 'three';
import { objectToGlb } from '../exporter.js';

const abortError = () => new DOMException('Cancelled', 'AbortError');
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(abortError()); }, { once: true });
});

// --------------------------------------------------------------------------- //
// Demo: fully offline. Builds a 2.5D relief from the sharpest frame so the
// viewer, history and GLB/USDZ/AR export can be tried without a server.
// It is NOT a real 3D reconstruction.
// --------------------------------------------------------------------------- //
export const demoAdapter = {
  id: 'demo',
  label: 'Demo (offline relief, not a real scan)',
  async reconstruct({ frames, scores, options, onProgress, signal }) {
    onProgress(0.1, 'Demo: building relief mesh');
    let best = 0;
    scores?.forEach((s, i) => { if (s > scores[best]) best = i; });
    const bmp = await createImageBitmap(frames[best]);
    if (signal?.aborted) throw abortError();

    const seg = 160;
    const aspect = bmp.width / bmp.height;
    const sx = aspect >= 1 ? 1 : aspect;
    const sy = aspect >= 1 ? 1 / aspect : 1;
    const c = document.createElement('canvas');
    c.width = seg + 1; c.height = seg + 1;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    const lum = ctx.getImageData(0, 0, c.width, c.height).data;

    const size = options.targetSizeM || 0.3;
    const geo = new THREE.PlaneGeometry(size * sx, size * sy, seg, seg);
    const pos = geo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const j = i * 4;
      const l = (0.299 * lum[j] + 0.587 * lum[j + 1] + 0.114 * lum[j + 2]) / 255;
      pos.setZ(i, l * size * 0.12);
    }
    geo.computeVertexNormals();
    onProgress(0.6, 'Demo: texturing');

    const tc = document.createElement('canvas');
    const ts = Math.min(2048, Math.max(bmp.width, bmp.height));
    tc.width = Math.round(ts * sx); tc.height = Math.round(ts * sy);
    tc.getContext('2d').drawImage(bmp, 0, 0, tc.width, tc.height);
    bmp.close?.();
    const tex = new THREE.CanvasTexture(tc);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ map: tex, roughness: 0.85 }));
    mesh.rotation.x = -Math.PI / 2 + 0.35;  // tilt up so it reads as a standing relief
    mesh.position.y = size * sy * 0.5 * Math.sin(Math.PI / 2 - 0.35);
    const root = new THREE.Group();
    root.add(mesh);
    root.updateMatrixWorld(true);

    const glb = await objectToGlb(root);
    tex.dispose(); geo.dispose();
    await sleep(150, signal);
    onProgress(1, 'Demo model ready');
    return { glb, stats: { demo: true, triangles: seg * seg * 2, images_input: frames.length } };
  },
};

// --------------------------------------------------------------------------- //
// Self-hosted server (backend/server.py, e.g. on Google Colab)
// --------------------------------------------------------------------------- //
const JOB_KEY = 'scanner.pendingJob';

function baseUrl(endpoint) {
  let u = (endpoint || '').trim().replace(/\/+$/, '');
  if (!u) throw new Error('Set the Backend URL in Settings (⚙️).');
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  // Accept URLs pasted with an old /reconstruct suffix or a trailing /health.
  return u.replace(/\/(reconstruct|health|jobs)$/i, '');
}

function headers(apiKey) {
  return apiKey ? { Authorization: `Bearer ${apiKey.trim()}` } : {};
}

async function apiFetch(url, { apiKey, signal, method = 'GET' } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers: headers(apiKey), signal, cache: 'no-store' });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error('Cannot reach the backend. Is the Colab notebook still running and the URL correct?');
  }
  if (res.status === 401) throw new Error('Backend rejected the API key (401). Check Settings.');
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).detail || ''; } catch { /* not JSON */ }
    throw new Error(`Backend error ${res.status}${detail ? ': ' + detail : ''}`);
  }
  return res;
}

export async function checkServer({ endpoint, apiKey }) {
  const base = baseUrl(endpoint);
  const res = await apiFetch(`${base}/health`, { apiKey });
  const h = await res.json();
  if (h.auth && !apiKey) throw new Error('Backend requires an API key. Paste it in Settings.');
  return h;
}

function upload(url, form, { apiKey, signal, onProgress }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    Object.entries(headers(apiKey)).forEach(([k, v]) => xhr.setRequestHeader(k, v));
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300 && body?.id) resolve(body);
      else if (xhr.status === 401) reject(new Error('Backend rejected the API key (401). Check Settings.'));
      else reject(new Error(`Upload failed (${xhr.status})${body?.detail ? ': ' + body.detail : ''}`));
    };
    xhr.onerror = () => reject(new Error('Upload failed: cannot reach the backend.'));
    xhr.ontimeout = () => reject(new Error('Upload timed out.'));
    signal?.addEventListener('abort', () => { xhr.abort(); reject(abortError()); }, { once: true });
    xhr.send(form);
  });
}

export function getPendingJob() {
  try { return JSON.parse(localStorage.getItem(JOB_KEY) || 'null'); } catch { return null; }
}
export function clearPendingJob() { localStorage.removeItem(JOB_KEY); }

/** Poll a job until done, then download the GLB. Shared by fresh runs and resumed runs. */
export async function waitForJob({ endpoint, apiKey, jobId, onProgress, signal }) {
  const base = baseUrl(endpoint);
  let failures = 0;
  for (;;) {
    if (signal?.aborted) throw abortError();
    let job;
    try {
      job = await (await apiFetch(`${base}/jobs/${jobId}`, { apiKey, signal })).json();
      failures = 0;
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      if (/\b404\b/.test(e.message)) { clearPendingJob(); throw new Error('The backend no longer has this job (server restarted?).'); }
      if (++failures >= 15) throw e;   // ~45 s of consecutive network failures
      onProgress(null, `Connection hiccup, retrying… (${failures})`);
      await sleep(3000, signal);
      continue;
    }
    if (job.state === 'queued') onProgress(0, `Queued on server (position ${job.queue_position || 1})`);
    else if (job.state === 'running') onProgress(job.progress * 0.97, job.message);
    else if (job.state === 'done') break;
    else if (job.state === 'cancelled') { clearPendingJob(); throw abortError(); }
    else { clearPendingJob(); throw new Error(job.error || 'Reconstruction failed on the server.'); }
    await sleep(2000, signal);
  }
  onProgress(0.98, 'Downloading model');
  const res = await apiFetch(`${base}/jobs/${jobId}/model.glb`, { apiKey, signal });
  const glb = new Blob([await res.arrayBuffer()], { type: 'model/gltf-binary' });
  const job = await (await apiFetch(`${base}/jobs/${jobId}`, { apiKey, signal })).json().catch(() => ({}));
  clearPendingJob();
  return { glb, stats: job.stats || {} };
}

export async function cancelJob({ endpoint, apiKey, jobId }) {
  try { await apiFetch(`${baseUrl(endpoint)}/jobs/${jobId}`, { apiKey, method: 'DELETE' }); } catch { /* best effort */ }
  clearPendingJob();
}

export const serverAdapter = {
  id: 'server',
  label: 'My server / Google Colab',
  async reconstruct({ frames, thumb, options, onProgress, signal }) {
    const { endpoint, apiKey } = options;
    onProgress(0, 'Connecting to backend');
    const health = await checkServer({ endpoint, apiKey });
    const base = baseUrl(endpoint);

    const form = new FormData();
    frames.forEach((b, i) => form.append('images', b, `frame_${String(i).padStart(4, '0')}.jpg`));
    form.append('options', JSON.stringify({
      quality: options.quality,
      target_size_m: options.targetSizeM,
      crop_background: options.cropBackground,
      remove_ground: options.removeGround,
      max_image_size: options.maxDim,
    }));

    const mb = frames.reduce((s, b) => s + b.size, 0) / 1e6;
    const { id } = await upload(`${base}/jobs`, form, {
      apiKey, signal,
      onProgress: (p) => onProgress(p * 0.15, `Uploading ${frames.length} frames (${mb.toFixed(1)} MB) ${Math.round(p * 100)}%`),
    });
    // Remember the job so it can be resumed if iOS suspends/reloads the app.
    localStorage.setItem(JOB_KEY, JSON.stringify({ jobId: id, endpoint, created: Date.now(), name: options.name, thumb }));
    if (!health.gpu) onProgress(0.15, 'Note: server has no GPU, result will be low detail');

    return waitForJob({
      endpoint, apiKey, jobId: id, signal,
      onProgress: (p, msg) => onProgress(p == null ? null : 0.15 + p * 0.85, msg),
    });
  },
};

export const adapters = { demo: demoAdapter, server: serverAdapter };
