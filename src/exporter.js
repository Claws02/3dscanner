import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { USDZExporter } from 'three/addons/exporters/USDZExporter.js';

/** three.js object -> GLB Blob */
export async function objectToGlb(object) {
  const exporter = new GLTFExporter();
  const buf = await exporter.parseAsync(object, { binary: true, onlyVisible: true, maxTextureSize: 4096 });
  return new Blob([buf], { type: 'model/gltf-binary' });
}

/** three.js object -> USDZ Blob (AR Quick Look compatible) */
export async function objectToUsdz(object) {
  const exporter = new USDZExporter();
  const bytes = await exporter.parseAsync(object, {
    quickLookCompatible: true,
    maxTextureSize: 2048,
    ar: { anchoring: { type: 'plane' }, planeAnchoring: { alignment: 'horizontal' } },
  });
  return new Blob([bytes], { type: 'model/vnd.usdz+zip' });
}

/**
 * Save a file: iOS share sheet (Save to Files / AirDrop) when available, otherwise a download.
 * Must be called from a user gesture on iOS.
 */
export async function saveFile(blob, filename) {
  const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: filename });
      return 'shared';
    } catch (e) {
      if (e.name === 'AbortError') return 'cancelled';
      // fall through to download (e.g. NotAllowedError when gesture expired)
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return 'downloaded';
}

export function supportsArQuickLook() {
  const a = document.createElement('a');
  return !!a.relList?.supports?.('ar');
}

export function fileStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`;
}
