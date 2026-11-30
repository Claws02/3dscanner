// On-device frame extraction with blur rejection.
//
// Video: sample ~1.5x the target number of frames evenly over the clip, score each by
// variance of the Laplacian (sharpness), then keep the sharpest frame in each time
// bucket so coverage around the object stays even.
// Photos: decode, downscale, score, drop the blurriest outliers.

const SCORE_SIZE = 320;           // sharpness is measured on a small grayscale copy
const JPEG_QUALITY = 0.92;

/** Variance of a 4-neighbour Laplacian over a grayscale version of `ctx`'s canvas. */
export function sharpness(ctx, w, h) {
  const { data } = ctx.getImageData(0, 0, w, h);
  const g = new Float32Array(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) {
    g[i] = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
  }
  let sum = 0, sumSq = 0, n = 0;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const lap = g[i - 1] + g[i + 1] + g[i - w] + g[i + w] - 4 * g[i];
      sum += lap; sumSq += lap * lap; n++;
    }
  }
  const mean = sum / n;
  return sumSq / n - mean * mean;
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function fit(w, h, maxDim) {
  const s = Math.min(1, maxDim / Math.max(w, h));
  return [Math.round(w * s), Math.round(h * s)];
}

const toBlob = (canvas) => new Promise((resolve, reject) =>
  canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Canvas encode failed'))), 'image/jpeg', JPEG_QUALITY));

function checkAbort(signal) {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
}

class FrameProcessor {
  constructor(maxDim) {
    this.maxDim = maxDim;
    this.full = null;
    this.fullCtx = null;
    this.small = makeCanvas(1, 1);
    this.smallCtx = this.small.getContext('2d', { willReadFrequently: true });
  }

  /** Draw `source` (video/ImageBitmap), return {blob, score, width, height}. */
  async process(source, sw, sh) {
    const [w, h] = fit(sw, sh, this.maxDim);
    if (!this.full || this.full.width !== w || this.full.height !== h) {
      this.full = makeCanvas(w, h);              // reused between frames (iOS memory)
      this.fullCtx = this.full.getContext('2d');
    }
    this.fullCtx.drawImage(source, 0, 0, w, h);
    const [tw, th] = fit(w, h, SCORE_SIZE);
    if (this.small.width !== tw || this.small.height !== th) {
      this.small.width = tw; this.small.height = th;
    }
    this.smallCtx.drawImage(this.full, 0, 0, tw, th);
    const score = sharpness(this.smallCtx, tw, th);
    return { score, width: w, height: h, encode: () => toBlob(this.full) };
  }

  thumbnail(size = 160) {
    const [w, h] = fit(this.full.width, this.full.height, size);
    const c = makeCanvas(w, h);
    c.getContext('2d').drawImage(this.full, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.7);
  }

  release() {
    if (this.full) { this.full.width = this.full.height = 0; }
    this.small.width = this.small.height = 0;
  }
}

function waitEvent(el, ok, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { cleanup(); reject(new Error(`Timed out waiting for video ${ok}`)); }, timeoutMs);
    const onOk = () => { cleanup(); resolve(); };
    const onErr = () => { cleanup(); reject(new Error('This video format could not be decoded by the browser.')); };
    const cleanup = () => { clearTimeout(t); el.removeEventListener(ok, onOk); el.removeEventListener('error', onErr); };
    el.addEventListener(ok, onOk, { once: true });
    el.addEventListener('error', onErr, { once: true });
  });
}

/**
 * @param {File} file video file
 * @param {{targetFrames:number, maxDim:number, onProgress?:(p:number,msg:string)=>void, signal?:AbortSignal}} o
 * @returns {Promise<{frames:Blob[], scores:number[], thumb:string, rejected:number, width:number, height:number}>}
 */
export async function extractFromVideo(file, { targetFrames = 40, maxDim = 1600, onProgress = () => {}, signal } = {}) {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.preload = 'auto';
  video.src = url;
  const proc = new FrameProcessor(maxDim);
  try {
    await waitEvent(video, 'loadedmetadata');
    // iOS Safari will not paint frames for seeking until the element has been "played".
    try { await video.play(); video.pause(); } catch { /* autoplay may be blocked; seeking still works on most builds */ }
    const duration = video.duration;
    if (!isFinite(duration) || duration <= 0) throw new Error('Could not read the video duration.');
    if (!video.videoWidth) await waitEvent(video, 'loadeddata');

    const nCandidates = Math.max(targetFrames, Math.round(targetFrames * 1.5));
    const start = Math.min(0.15, duration * 0.02);
    const end = duration - Math.min(0.15, duration * 0.02);
    const candidates = [];
    for (let i = 0; i < nCandidates; i++) {
      checkAbort(signal);
      const t = start + (end - start) * (i / Math.max(1, nCandidates - 1));
      video.currentTime = t;
      await waitEvent(video, 'seeked');
      const r = await proc.process(video, video.videoWidth, video.videoHeight);
      candidates.push({ t, score: r.score, blob: await r.encode(), w: r.width, h: r.height,
        thumb: i === Math.floor(nCandidates / 2) ? proc.thumbnail() : null });
      onProgress((i + 1) / nCandidates, `Analysing frame ${i + 1}/${nCandidates}`);
    }
    return selectSharpest(candidates, targetFrames);
  } finally {
    proc.release();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

/** Bucket candidates in time order, keep the sharpest per bucket, drop extreme blur. */
function selectSharpest(candidates, target) {
  const buckets = Math.min(target, candidates.length);
  const per = candidates.length / buckets;
  const picked = [];
  for (let b = 0; b < buckets; b++) {
    const group = candidates.slice(Math.floor(b * per), Math.floor((b + 1) * per));
    if (group.length) picked.push(group.reduce((a, c) => (c.score > a.score ? c : a)));
  }
  const sorted = picked.map((c) => c.score).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 0;
  const minKeep = Math.min(picked.length, Math.max(12, Math.round(target * 0.6)));
  let kept = picked.filter((c) => c.score >= median * 0.25);
  if (kept.length < minKeep) kept = picked;
  const thumb = candidates.find((c) => c.thumb)?.thumb || null;
  return {
    frames: kept.map((c) => c.blob),
    scores: kept.map((c) => c.score),
    thumb,
    rejected: candidates.length - kept.length,
    width: kept[0]?.w || 0,
    height: kept[0]?.h || 0,
  };
}

/**
 * @param {File[]} files image files
 */
export async function extractFromImages(files, { maxDim = 1600, onProgress = () => {}, signal } = {}) {
  const proc = new FrameProcessor(maxDim);
  const items = [];
  let thumb = null;
  try {
    for (let i = 0; i < files.length; i++) {
      checkAbort(signal);
      let bmp;
      try {
        bmp = await createImageBitmap(files[i], { imageOrientation: 'from-image' });
      } catch {
        bmp = await createImageBitmap(files[i]);
      }
      const r = await proc.process(bmp, bmp.width, bmp.height);
      bmp.close?.();
      items.push({ score: r.score, blob: await r.encode(), w: r.width, h: r.height });
      if (i === Math.floor(files.length / 2) || !thumb) thumb = proc.thumbnail();
      onProgress((i + 1) / files.length, `Processing photo ${i + 1}/${files.length}`);
    }
  } finally {
    proc.release();
  }
  const sorted = items.map((c) => c.score).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 0;
  let kept = items.filter((c) => c.score >= median * 0.2);
  if (kept.length < Math.min(items.length, 3)) kept = items;
  return {
    frames: kept.map((c) => c.blob),
    scores: kept.map((c) => c.score),
    thumb,
    rejected: items.length - kept.length,
    width: kept[0]?.w || 0,
    height: kept[0]?.h || 0,
  };
}
