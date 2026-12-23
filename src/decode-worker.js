// The package's high-level browser API assumes a Web Worker. In Node we run
// the pinned Emscripten module in a dedicated worker and supply the WASM locally.
import { parentPort, workerData } from 'node:worker_threads';
import { readFile, stat } from 'node:fs/promises';
import init from 'libraw-wasm/dist/libraw.js';
import { describeNikonCompression } from './raw-bridge.js';

let phase = 'RAW_IO';
// LibRaw normally returns an owned typed array. Transfer it without duplicating
// a full 16-bit image. Copy only views into a larger or shared allocation.
function owned(data) {
  if (data.buffer instanceof ArrayBuffer && data.byteOffset === 0 &&
      data.byteLength === data.buffer.byteLength) return data;
  return data instanceof Uint16Array ? new Uint16Array(data) : new Uint8Array(data);
}

function readThumbnail(raw) {
  try {
    const thumb = raw.thumbnailData();
    if (thumb?.format === 'jpeg' && thumb.data?.length && Math.max(thumb.width, thumb.height) >= 640) {
      return { data: owned(thumb.data), width: thumb.width, height: thumb.height };
    }
  } catch { /* No usable embedded JPEG preview. */ }
  return null;
}

async function decode({ file, preview, noAutoBright = false, wantPreview = false, hasExternalRef = false }) {
  if ((await stat(file)).size > 512 * 1024 * 1024) {
    throw Object.assign(Error('RAW 超过 512 MiB，请改用 Lightroom'), { code: 'RAW_LIMIT' });
  }
  const wasmBinary = await readFile(new URL(import.meta.resolve('libraw-wasm/dist/libraw.wasm')));
  const lib = await init({ wasmBinary });
  const bytes = await readFile(file);

  const openWith = (opts) => {
    const inst = new lib.LibRaw();
    inst.open(bytes, opts);
    return inst;
  };

  phase = 'RAW_OPEN';
  const baseOpts = {
    useCameraWb: true,
    outputColor: 1,
    halfSize: preview,
    outputBps: preview ? 8 : 16,
    gamm: [1 / 2.4, 12.92],
    noAutoBright: !preview && Boolean(noAutoBright)
  };
  let raw = openWith(baseOpts);
  try {
    const m = raw.metadata(true);
    const camera = [m.camera_make, m.camera_model].filter(Boolean).join(' ');
    const sensor = { width: m.width, height: m.height };
    const pos = n => (Number.isFinite(n) && n > 0 ? n : null);
    const timestamp = m.timestamp instanceof Date ? m.timestamp.getTime() / 1000 : m.timestamp;
    const rawExif = {
      iso: pos(m.iso_speed) ? Math.round(m.iso_speed) : null,
      shutter: pos(m.shutter),
      aperture: pos(m.aperture) ? Math.round(m.aperture * 10) / 10 : null,
      focal: pos(m.focal_len) ? Math.round(m.focal_len * 10) / 10 : null,
      time: pos(timestamp) ? Math.round(timestamp) : null
    };
    const exif = Object.values(rawExif).some(v => v !== null) ? rawExif : null;
    const rawCompression = /^nikon\b/i.test(m.camera_make || '')
      ? describeNikonCompression(m.nikon?.NEFCompression)
      : null;

    if (preview) {
      const thumb = readThumbnail(raw);
      if (thumb) {
        return {
          camera, exif, sensor, rawCompression,
          kind: 'embedded', data: thumb.data, flip: m.flip
        };
      }
    }

    let embeddedPreview = null;
    if (!preview && wantPreview) {
      const thumb = readThumbnail(raw);
      if (thumb) embeddedPreview = thumb.data;
      // Preserve legacy auto-bright baseline when no camera preview is available to calibrate against.
      if (baseOpts.noAutoBright && !embeddedPreview && !hasExternalRef) {
        raw.delete();
        raw = openWith({ ...baseOpts, noAutoBright: false });
      }
    }

    phase = 'RAW_DECODE';
    let pixels;
    try {
      pixels = raw.imageData();
    } catch (err) {
      if (rawCompression?.highEfficiency) {
        throw Object.assign(
          Error(`Nikon 高效率压缩 ${rawCompression.label} 暂不被内置 LibRaw 解码器支持，需通过本地 DNG 桥接或原生 LibRaw 0.22+ 解码`),
          { code: 'RAW_DECODE', detail: 'nikon-he', compression: m.nikon?.NEFCompression }
        );
      }
      throw err;
    }
    if (!pixels || pixels.colors !== 3 || pixels.bits !== (preview ? 8 : 16) ||
        pixels.data.length !== pixels.width * pixels.height * 3 ||
        !(pixels.data instanceof (preview ? Uint8Array : Uint16Array))) {
      throw Error('解码未返回预期 RGB 数据');
    }
    return {
      camera, exif, sensor, rawCompression, flip: m.flip,
      kind: 'sensor', width: pixels.width, height: pixels.height,
      data: owned(pixels.data),
      ...(embeddedPreview && { embeddedPreview })
    };
  } finally {
    raw.delete();
  }
}

try {
  const result = await decode(workerData);
  const transfers = [result.data.buffer];
  if (result.embeddedPreview && result.embeddedPreview.buffer !== result.data.buffer) {
    transfers.push(result.embeddedPreview.buffer);
  }
  parentPort.postMessage(result, transfers);
} catch (error) {
  parentPort.postMessage({
    code: typeof error?.code === 'string' ? error.code : phase,
    ...(error?.detail && { detail: error.detail }),
    ...(error?.compression != null && { compression: error.compression }),
    error: error instanceof Error && error.message ? error.message : 'LibRaw 无法解码该文件或压缩模式'
  });
}
