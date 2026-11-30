import { Viewer } from './viewer.js';
import { extractFromVideo, extractFromImages } from './frameExtractor.js';
import { objectToUsdz, saveFile, supportsArQuickLook, fileStamp } from './exporter.js';
import { saveScan, listScans, getScan, deleteScan, clearScans, storageEstimate } from './storage.js';
import { adapters, checkServer, getPendingJob, clearPendingJob, waitForJob, cancelJob } from './adapters/index.js';

const $ = (id) => document.getElementById(id);
const el = {
  settingsToggle: $('settingsToggle'), settingsPanel: $('settingsPanel'),
  adapter: $('adapterSelect'), serverFields: $('serverFields'),
  endpoint: $('endpointInput'), apiKey: $('apiKeyInput'),
  testConn: $('testConnBtn'), connStatus: $('connStatus'),
  quality: $('qualitySelect'), frameCount: $('frameCountInput'), frameCountVal: $('frameCountVal'),
  maxDim: $('maxDimSelect'), size: $('sizeInput'), sizeVal: $('sizeVal'),
  crop: $('cropInput'), ground: $('groundInput'),
  viewer: $('viewer'), meshStats: $('meshStats'), wireframe: $('wireframeBtn'), resetCam: $('resetCamBtn'),
  statusCard: document.querySelector('.status-card'), statusText: $('statusText'), stateBadge: $('stateBadge'), progress: $('progressBar'),
  media: $('mediaInput'), fileLabel: $('fileLabel'),
  scan: $('scanBtn'), cancel: $('cancelBtn'),
  saveUsdz: $('saveUsdzBtn'), saveGlb: $('saveGlbBtn'), ar: $('arQuickLookLink'),
  history: $('historyList'), clearHistory: $('clearHistoryBtn'), storageInfo: $('storageInfo'),
};

// ------------------------------------------------------------------ settings
const SETTINGS_KEY = 'scanner.settings';
const defaults = { adapter: 'server', endpoint: '', apiKey: '', quality: 'high', frames: 40, maxDim: 1600, sizeCm: 30, crop: true, ground: true };
let settings = { ...defaults, ...safeJson(localStorage.getItem(SETTINGS_KEY)) };

function safeJson(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }

function loadSettingsUi() {
  el.adapter.value = settings.adapter;
  el.endpoint.value = settings.endpoint;
  el.apiKey.value = settings.apiKey;
  el.quality.value = settings.quality;
  el.frameCount.value = settings.frames;
  el.maxDim.value = String(settings.maxDim);
  el.size.value = settings.sizeCm;
  el.crop.checked = settings.crop;
  el.ground.checked = settings.ground;
  syncSettingsLabels();
}

function syncSettingsLabels() {
  el.frameCountVal.textContent = el.frameCount.value;
  const cm = Number(el.size.value);
  el.sizeVal.textContent = cm >= 100 ? `${(cm / 100).toFixed(2)} m` : `${cm} cm`;
  el.serverFields.classList.toggle('hidden', el.adapter.value !== 'server');
}

function storeSettings() {
  settings = {
    adapter: el.adapter.value, endpoint: el.endpoint.value.trim(), apiKey: el.apiKey.value.trim(),
    quality: el.quality.value, frames: Number(el.frameCount.value), maxDim: Number(el.maxDim.value),
    sizeCm: Number(el.size.value), crop: el.crop.checked, ground: el.ground.checked,
  };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  syncSettingsLabels();
}

el.settingsPanel.addEventListener('input', storeSettings);
el.settingsPanel.addEventListener('change', storeSettings);
el.settingsToggle.addEventListener('click', () => el.settingsPanel.classList.toggle('hidden'));

el.testConn.addEventListener('click', async () => {
  storeSettings();
  el.connStatus.className = 'hint';
  el.connStatus.textContent = 'Checking…';
  try {
    const h = await checkServer(settings);
    el.connStatus.className = 'hint ok';
    el.connStatus.textContent = `Connected ✓ ${h.gpu ? 'GPU' : 'CPU only (low detail)'}${h.queued ? `, ${h.queued} job(s) busy` : ''}`;
  } catch (e) {
    el.connStatus.className = 'hint err';
    el.connStatus.textContent = e.message;
  }
});

// ------------------------------------------------------------------ status
function setStatus(text, state = null, progress = null) {
  if (text != null) el.statusText.textContent = text;
  if (state) {
    el.stateBadge.textContent = state;
    el.stateBadge.className = 'state-badge ' + (state === 'ERROR' ? 'error' : state === 'DONE' ? 'done' : '');
    el.statusCard.classList.toggle('error', state === 'ERROR');
  }
  if (progress != null) el.progress.style.width = `${Math.round(Math.max(0, Math.min(1, progress)) * 100)}%`;
}

function setBusy(busy) {
  el.scan.disabled = busy || !selectedFiles.length;
  el.cancel.classList.toggle('hidden', !busy);
  el.media.disabled = busy;
  el.media.parentElement.style.opacity = busy ? 0.5 : 1;
}

// ------------------------------------------------------------------ viewer
const viewer = new Viewer(el.viewer);
let current = null; // { glb: Blob, name, usdz?: Blob, id? }
let arUrl = null;

el.wireframe.addEventListener('click', () => {
  const on = viewer.toggleWireframe();
  el.wireframe.textContent = on ? 'Textured' : 'Wireframe';
});
el.resetCam.addEventListener('click', () => viewer.frame());

async function showModel(glb, name, id = null) {
  const s = await viewer.loadGlb(glb);
  current = { glb, name, id, usdz: null };
  const dims = s.size ? `${(s.size.x * 100).toFixed(0)}×${(s.size.y * 100).toFixed(0)}×${(s.size.z * 100).toFixed(0)} cm` : '';
  el.meshStats.textContent = `${s.triangles.toLocaleString()} tris · ${dims}`;
  [el.wireframe, el.resetCam, el.saveGlb, el.saveUsdz].forEach((b) => { b.disabled = false; });
  await prepareAr();
}

/** Pre-build the USDZ so tapping "View in AR" opens Quick Look immediately (needs a sync href). */
async function prepareAr() {
  el.ar.classList.add('disabled');
  if (arUrl) { URL.revokeObjectURL(arUrl); arUrl = null; }
  if (!current) return;
  try {
    current.usdz = await objectToUsdz(viewer.model);
    arUrl = URL.createObjectURL(current.usdz);
    el.ar.href = `${arUrl}#allowsContentScaling=1`;
    if (supportsArQuickLook()) el.ar.classList.remove('disabled');
    else el.ar.title = 'AR Quick Look requires Safari on iPhone/iPad';
  } catch (e) {
    console.warn('USDZ export failed', e);
  }
}

el.ar.addEventListener('click', (e) => {
  if (el.ar.classList.contains('disabled')) e.preventDefault();
});

el.saveGlb.addEventListener('click', async () => {
  if (!current) return;
  await saveFile(current.glb, `${current.name}.glb`);
});

el.saveUsdz.addEventListener('click', async () => {
  if (!current) return;
  try {
    if (!current.usdz) current.usdz = await objectToUsdz(viewer.model);
    await saveFile(current.usdz, `${current.name}.usdz`);
  } catch (e) {
    setStatus(`USDZ export failed: ${e.message}`, 'ERROR');
  }
});

// ------------------------------------------------------------------ input
let selectedFiles = [];

el.media.addEventListener('change', () => {
  selectedFiles = Array.from(el.media.files || []);
  const videos = selectedFiles.filter((f) => f.type.startsWith('video/'));
  const images = selectedFiles.filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|heic|heif)$/i.test(f.name));
  if (videos.length) {
    selectedFiles = [videos[0]];
    const mb = (videos[0].size / 1e6).toFixed(0);
    el.fileLabel.textContent = `🎞️ ${videos[0].name || 'Video'} (${mb} MB)`;
    setStatus('Video ready. Tap “Build 3D Model”.', 'READY', 0);
  } else if (images.length) {
    selectedFiles = images;
    el.fileLabel.textContent = `🖼️ ${images.length} photo${images.length > 1 ? 's' : ''} selected`;
    if (images.length < 3 && settings.adapter === 'server') {
      setStatus('Select at least 3 overlapping photos (30–80 is best), or a video.', 'READY', 0);
    } else {
      setStatus('Photos ready. Tap “Build 3D Model”.', 'READY', 0);
    }
  } else {
    selectedFiles = [];
    el.fileLabel.textContent = '📹 Choose Walk-Around Video or Photos';
  }
  el.scan.disabled = !selectedFiles.length;
});

// ------------------------------------------------------------------ pipeline
let abort = null;

el.cancel.addEventListener('click', async () => {
  abort?.abort();
  const pending = getPendingJob();
  if (pending) await cancelJob({ endpoint: pending.endpoint, apiKey: settings.apiKey, jobId: pending.jobId });
});

el.scan.addEventListener('click', runScan);

async function runScan() {
  if (!selectedFiles.length) return;
  storeSettings();
  const adapter = adapters[settings.adapter] || adapters.demo;
  abort = new AbortController();
  const { signal } = abort;
  const name = `scan-${fileStamp()}`;
  setBusy(true);
  // Keep the screen awake during long jobs (iOS 16.4+).
  let wakeLock = null;
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* unsupported */ }

  try {
    // 1) frames (0 - 20 %)
    setStatus('Extracting sharp frames…', 'FRAMES', 0);
    const isVideo = selectedFiles[0].type.startsWith('video/');
    const extractOpts = {
      targetFrames: settings.frames, maxDim: settings.maxDim, signal,
      onProgress: (p, msg) => setStatus(msg, null, p * 0.2),
    };
    const ex = isVideo ? await extractFromVideo(selectedFiles[0], extractOpts) : await extractFromImages(selectedFiles, extractOpts);
    if (settings.adapter === 'server' && ex.frames.length < 3) throw new Error('Not enough usable frames. Try a longer, steadier video.');
    setStatus(`Kept ${ex.frames.length} sharp frames (${ex.rejected} rejected as blurry/redundant)`, null, 0.2);

    // 2) reconstruction (20 - 100 %)
    setStatus(null, settings.adapter === 'demo' ? 'DEMO' : 'SERVER');
    const result = await adapter.reconstruct({
      frames: ex.frames, scores: ex.scores, thumb: ex.thumb, signal,
      options: {
        endpoint: settings.endpoint, apiKey: settings.apiKey, quality: settings.quality,
        targetSizeM: settings.sizeCm / 100, cropBackground: settings.crop, removeGround: settings.ground,
        maxDim: settings.maxDim, name,
      },
      onProgress: (p, msg) => setStatus(msg, null, p == null ? null : 0.2 + p * 0.8),
    });
    await finishScan(result, name, ex.thumb, settings.adapter);
  } catch (e) {
    if (e.name === 'AbortError') setStatus('Cancelled.', 'IDLE', 0);
    else { console.error(e); setStatus(e.message || String(e), 'ERROR'); }
  } finally {
    wakeLock?.release?.().catch(() => {});
    abort = null;
    setBusy(false);
  }
}

async function finishScan(result, name, thumb, source) {
  setStatus('Loading model…', null, 0.99);
  await showModel(result.glb, name);
  const snap = viewer.snapshot();
  const rec = await saveScan({ name, glb: result.glb, thumb: snap || thumb, stats: result.stats, source });
  current.id = rec.id;
  const st = result.stats || {};
  const detail = st.demo ? 'Demo relief (not a real reconstruction)'
    : `${st.images_registered ?? '?'}/${st.images_input ?? '?'} frames aligned · ${st.density || ''} · ${st.seconds ? Math.round(st.seconds) + ' s' : ''}`;
  setStatus(`Done! ${detail}`, 'DONE', 1);
  if (st.gpu === false) setStatus(`Done (server had no GPU, so low detail). ${detail}`);
  renderHistory();
}

/** If iOS killed the app while a server job was running, pick it back up. */
async function resumePendingJob() {
  const pending = getPendingJob();
  if (!pending) return;
  if (Date.now() - pending.created > 6 * 3600 * 1000) { clearPendingJob(); return; }
  abort = new AbortController();
  setBusy(true);
  setStatus('Resuming the scan that was running on your server…', 'SERVER', 0.2);
  try {
    const result = await waitForJob({
      endpoint: pending.endpoint, apiKey: settings.apiKey, jobId: pending.jobId, signal: abort.signal,
      onProgress: (p, msg) => setStatus(msg, null, p == null ? null : 0.35 + p * 0.65),
    });
    await finishScan(result, pending.name || `scan-${fileStamp(new Date(pending.created))}`, pending.thumb, 'server');
  } catch (e) {
    if (e.name === 'AbortError') setStatus('Cancelled.', 'IDLE', 0);
    else setStatus(`Could not resume previous scan: ${e.message}`, 'ERROR');
  } finally {
    abort = null;
    setBusy(false);
  }
}

// ------------------------------------------------------------------ history
function fmtBytes(n) {
  if (n == null) return '';
  return n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`;
}

async function renderHistory() {
  let scans = [];
  try { scans = await listScans(); } catch (e) { console.warn(e); }
  el.history.replaceChildren();
  if (!scans.length) {
    const li = document.createElement('li');
    li.className = 'empty-msg';
    li.textContent = 'No saved scans yet.';
    el.history.append(li);
  }
  for (const s of scans) {
    const li = document.createElement('li');
    li.className = 'history-item';
    const left = document.createElement('div');
    left.className = 'history-left';
    if (s.thumb) {
      const img = document.createElement('img');
      img.className = 'history-thumb';
      img.src = s.thumb;
      img.alt = '';
      left.append(img);
    }
    const meta = document.createElement('div');
    meta.className = 'history-meta';
    const nm = document.createElement('span');
    nm.className = 'history-name';
    nm.textContent = s.name;
    const sub = document.createElement('span');
    sub.className = 'history-sub';
    const tris = s.stats?.triangles ? `${Math.round(s.stats.triangles / 1000)}k tris · ` : '';
    sub.textContent = `${new Date(s.created).toLocaleString()} · ${tris}${fmtBytes(s.glb?.size)}${s.source === 'demo' ? ' · demo' : ''}`;
    meta.append(nm, sub);
    left.append(meta);

    const actions = document.createElement('div');
    actions.className = 'history-actions';
    const open = document.createElement('button');
    open.className = 'mini-btn';
    open.textContent = 'Open';
    open.addEventListener('click', async () => {
      const full = await getScan(s.id);
      if (!full) return renderHistory();
      await showModel(full.glb, full.name, full.id);
      setStatus(`Opened ${full.name}`, 'DONE', 1);
      el.viewer.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    const del = document.createElement('button');
    del.className = 'mini-btn danger';
    del.textContent = '✕';
    del.setAttribute('aria-label', `Delete ${s.name}`);
    del.addEventListener('click', async () => {
      if (!confirm(`Delete ${s.name}?`)) return;
      await deleteScan(s.id);
      renderHistory();
    });
    actions.append(open, del);
    li.append(left, actions);
    el.history.append(li);
  }
  const est = await storageEstimate().catch(() => null);
  el.storageInfo.textContent = est ? `Using ${fmtBytes(est.usage)} of on-device storage` : '';
}

el.clearHistory.addEventListener('click', async () => {
  if (!confirm('Delete all saved scans from this device?')) return;
  await clearScans();
  renderHistory();
});

// ------------------------------------------------------------------ boot
/**
 * One-tap setup: the Colab notebook prints a link like
 *   https://<you>.github.io/3dscanner/#backend=https://x.trycloudflare.com&key=abc
 * The fragment never leaves the phone (not sent to GitHub Pages), and we strip it right away.
 */
function applySetupLink() {
  if (!location.hash.includes('backend=')) return false;
  const p = new URLSearchParams(location.hash.slice(1));
  const backend = p.get('backend');
  if (!backend || !/^https?:\/\//i.test(backend)) return false;
  settings = { ...settings, adapter: 'server', endpoint: backend, apiKey: p.get('key') || '' };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  history.replaceState(null, '', location.pathname + location.search);
  return true;
}
const fromLink = applySetupLink();
loadSettingsUi();
renderHistory();
if (settings.adapter === 'server' && !settings.endpoint) {
  el.settingsPanel.classList.remove('hidden');
  setStatus('First, start the Colab backend and paste its URL + API key in Settings, or switch to Demo Mode.', 'SETUP', 0);
}
if (fromLink) {
  setStatus('Backend configured from your Colab link ✓ Testing connection…', 'SETUP', 0);
  el.settingsPanel.classList.remove('hidden');
  el.testConn.click();
}
resumePendingJob();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW registration failed', e));
}
