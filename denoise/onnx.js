// Full-resolution 16-bit tiled ONNX photographic denoiser runtime.
// Supports native GPU/CPU acceleration via onnxruntime-node (DirectML on Windows,
// CoreML on macOS, multi-threaded CPU on Linux) with seamless fallback to
// subject/node_modules/onnxruntime-web (WASM CPU).
import { readFile } from 'node:fs/promises';
import { DENOISE_MODELS, hasNativeOrt, hasWebOrt, isModelInstalled, verifyModelBytes } from './models.js';
import { emitOnnxPhase, isCpuRetry, shouldForceOnnxCpu } from './onnx-phases.js';
import { readSrgb16Raw, writeSrgb16Tiff } from '../src/icc16.js';

// Smooth 1D raised-cosine taper weight for overlap-add tile blending (eliminates seams).
export function tileWeights1D(length, overlap, touchStart, touchEnd) {
  const w = new Float32Array(length);
  w.fill(1);
  if (overlap <= 0) return w;
  const ramp = Math.min(overlap, Math.floor(length / 2));
  for (let i = 0; i < ramp; i++) {
    const t = 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / ramp);
    if (!touchStart) w[i] *= t;
    if (!touchEnd) w[length - 1 - i] *= t;
  }
  return w;
}

// Plan overlapping tile boxes covering [0, total) cleanly.
export function planTiles(total, tileSize, overlap) {
  if (total <= tileSize) return [{ start: 0, size: total }];
  const stride = Math.max(16, tileSize - overlap);
  const tiles = [];
  for (let pos = 0; pos < total; pos += stride) {
    const end = Math.min(total, pos + tileSize);
    const start = Math.max(0, end - tileSize);
    tiles.push({ start, size: end - start });
    if (end >= total) break;
  }
  return tiles;
}

// Conservative noise sigma estimation (0..255 scale) from high-frequency luminance residuals.
export function estimateSigma(pixels16, width, height) {
  const stepX = Math.max(1, Math.floor(width / 160));
  const stepY = Math.max(1, Math.floor(height / 160));
  const diffs = [];
  const luma = (x, y) => {
    const o = (y * width + x) * 3;
    return (0.2126 * pixels16[o] + 0.7152 * pixels16[o + 1] + 0.0722 * pixels16[o + 2]) / 257;
  };
  for (let y = 1; y < height - 1; y += stepY) {
    for (let x = 1; x < width - 1; x += stepX) {
      // 2D Laplacian response normalized by sqrt(20) for Gaussian sigma estimation (Immerkaer 1996).
      const lap = Math.abs(4 * luma(x, y) - luma(x - 1, y) - luma(x + 1, y) - luma(x, y - 1) - luma(x, y + 1));
      diffs.push(lap);
    }
  }
  if (!diffs.length) return 12;
  diffs.sort((a, b) => a - b);
  const mad = diffs[Math.floor(diffs.length * 0.5)];
  // Convert Laplacian median absolute deviation to photographic sigma, clamped conservatively.
  const est = (mad / 4.472) * 1.4826 * 2.2;
  return Math.max(6, Math.min(22, Math.round(est)));
}

function reflectIndex(i, max) {
  if (i < 0) return Math.min(max - 1, -i);
  if (i >= max) return Math.max(0, 2 * max - i - 2);
  return i;
}

export const MAX_WASM_PIXELS = 2_000_000;

export async function createSession(spec, bytes, pixelCount = 0, emitPhase = () => {}) {
  if (hasNativeOrt()) {
    const ort = await import('onnxruntime-node');
    const providers = shouldForceOnnxCpu() ? ['cpu'] : process.platform === 'win32'
      ? ['dml', 'cpu']
      : process.platform === 'darwin'
        ? ['coreml', 'cpu']
        : ['cpu'];
    for (const ep of providers) {
      try {
        emitPhase('onnx_session_create_' + ep);
        // DirectML requires sequential execution without memory-pattern reuse.
        // Limit the CPU pools to a single thread in this per-image GPU session.
        const session = await ort.InferenceSession.create(bytes, {
          executionProviders: [ep],
          ...(ep === 'dml' && {
            enableMemPattern: false, executionMode: 'sequential',
            intraOpNumThreads: 1, interOpNumThreads: 1,
          }),
        });
        emitPhase('onnx_session_ready');
        return { ort, session, backend: ep, native: true };
      } catch { /* Fall through to next execution provider. */ }
    }
  }
  if (isCpuRetry()) throw Error('本机 CPU 重试不可用 / Native CPU retry unavailable');
  if (shouldForceOnnxCpu()) throw Error('本机 CPU 模式不可用 / Native CPU mode unavailable');
  if (hasWebOrt()) {
    if (pixelCount > MAX_WASM_PIXELS && process.env.RETOUCH_ONNX_ALLOW_SLOW !== '1') {
      throw Error('单线程 WASM 处理高像素照片极慢，已自动拦截。请运行 npm run setup:denoise:gpu 启用 DirectML/CoreML 硬件加速，或改用内置零依赖的「色度引导（YCbCr）」/ Z Process 引擎（强制尝试可设 RETOUCH_ONNX_ALLOW_SLOW=1）。');
    }
    const ort = await import('../subject/node_modules/onnxruntime-web/dist/ort.node.min.mjs')
      .catch(() => import('onnxruntime-web'));
    ort.env.wasm.numThreads = 1;
    emitPhase('onnx_session_create_wasm');
    const session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
    emitPhase('onnx_session_ready');
    return { ort, session, backend: 'wasm', native: false };
  }
  throw Error('未安装 ONNX Runtime，请先运行 npm run setup:denoise:gpu / Run npm run setup:denoise:gpu first');
}

// Generic tiled 16-bit runner accepting any compatible session (also unit-testable with mock runner).
export async function runTiled16(pixels16, width, height, spec, runTileFn, opts = {}) {
  const tileSize = opts.tileSize ?? spec.tileSizeCpu;
  const overlap = opts.overlap ?? spec.overlap;
  const padMult = spec.padMultiple ?? 8;
  const sigma = opts.sigma ?? spec.defaultSigma ?? 12;
  const channels = spec.inputChannels ?? 3;

  const xs = planTiles(width, tileSize, overlap);
  const ys = planTiles(height, tileSize, overlap);
  const accR = new Float32Array(width * height);
  const accG = new Float32Array(width * height);
  const accB = new Float32Array(width * height);
  const accW = new Float32Array(width * height);
  const inv65535 = 1 / 65535;
  const sigmaNorm = sigma / 255;

  for (let ty = 0; ty < ys.length; ty++) {
    const { start: y0, size: th } = ys[ty];
    const padH = Math.ceil(th / padMult) * padMult;
    const wy = tileWeights1D(th, overlap, ty === 0, ty === ys.length - 1);
    for (let tx = 0; tx < xs.length; tx++) {
      const { start: x0, size: tw } = xs[tx];
      const padW = Math.ceil(tw / padMult) * padMult;
      const wx = tileWeights1D(tw, overlap, tx === 0, tx === xs.length - 1);
      const plane = padW * padH;
      const input = new Float32Array(channels * plane);

      for (let py = 0; py < padH; py++) {
        const sy = y0 + reflectIndex(py, th);
        const dstRow = py * padW;
        for (let px = 0; px < padW; px++) {
          const sx = x0 + reflectIndex(px, tw);
          const srcIdx = (sy * width + sx) * 3;
          const idx = dstRow + px;
          input[idx] = pixels16[srcIdx] * inv65535;
          input[plane + idx] = pixels16[srcIdx + 1] * inv65535;
          input[2 * plane + idx] = pixels16[srcIdx + 2] * inv65535;
          if (channels === 4) input[3 * plane + idx] = sigmaNorm;
        }
      }

      const outData = await runTileFn(input, channels, padH, padW);
      if (!outData || outData.length < 3 * plane) throw Error('ONNX denoise returned invalid tensor shape');

      for (let py = 0; py < th; py++) {
        const wRow = wy[py];
        const srcRow = py * padW;
        const dstRow = (y0 + py) * width + x0;
        for (let px = 0; px < tw; px++) {
          const w = wRow * wx[px];
          const si = srcRow + px;
          const di = dstRow + px;
          accR[di] += outData[si] * w;
          accG[di] += outData[plane + si] * w;
          accB[di] += outData[2 * plane + si] * w;
          accW[di] += w;
        }
      }
    }
  }

  const out16 = new Uint16Array(width * height * 3);
  for (let i = 0, o = 0; i < width * height; i++, o += 3) {
    const inv = accW[i] > 0 ? 1 / accW[i] : 1;
    const r = accR[i] * inv;
    const g = accG[i] * inv;
    const b = accB[i] * inv;
    out16[o] = r <= 0 ? 0 : r >= 1 ? 65535 : Math.round(r * 65535);
    out16[o + 1] = g <= 0 ? 0 : g >= 1 ? 65535 : Math.round(g * 65535);
    out16[o + 2] = b <= 0 ? 0 : b >= 1 ? 65535 : Math.round(b * 65535);
  }
  return out16;
}

export async function runOnnxDenoise(id, inputFile, outputFile, opts = {}) {
  const spec = DENOISE_MODELS[id];
  if (!spec) throw Error('Unknown ONNX denoise model: ' + id);
  if (!isModelInstalled(id)) {
    throw Error(`请先运行 npm run setup:denoise${id === 'scunet_onnx' ? ' -- scunet' : ''} 安装 ${spec.name}`);
  }
  const emitPhase = phase => emitOnnxPhase(phase, opts.onPhase);
  emitPhase('onnx_load_model');
  let bytes = await readFile(spec.file);
  verifyModelBytes(id, bytes);

  emitPhase('onnx_read_input');
  const { pixels, width, height, channels } = await readSrgb16Raw(inputFile);
  if (channels !== 3) throw Error('ONNX denoise requires 3-channel 16-bit RGB');

  const envSigma = Number(process.env.RETOUCH_DRUNET_SIGMA);
  const sigma = Number.isFinite(opts.sigma) ? opts.sigma
    : (Number.isFinite(envSigma) && envSigma > 0 && envSigma <= 50 ? envSigma : estimateSigma(pixels, width, height));

  const runtime = await createSession(spec, bytes, width * height, emitPhase);
  bytes = null;
  try {
    const inName = runtime.session.inputNames[0];
    const outName = runtime.session.outputNames[0];
    const tileSize = opts.tileSize ?? (runtime.native ? spec.tileSizeNative : spec.tileSizeCpu);
    let firstTile = true;
    const firstRunPhase = 'onnx_first_run_' + runtime.backend;
    const out16 = await runTiled16(pixels, width, height, spec, async (tensorData, c, h, w) => {
      const feed = new runtime.ort.Tensor('float32', tensorData, [1, c, h, w]);
      let outputs;
      const isFirst = firstTile;
      if (isFirst) {
        firstTile = false;
        emitPhase(firstRunPhase);
      }
      try {
        outputs = await runtime.session.run({ [inName]: feed }, [outName]);
        if (isFirst) emitPhase('onnx_first_run_done');
        const outTensor = outputs[outName];
        return outTensor?.data ? new Float32Array(outTensor.data) : null;
      } finally {
        feed.dispose?.();
        if (outputs) {
          for (const t of Object.values(outputs)) t?.dispose?.();
        }
      }
    }, { tileSize, sigma });

    emitPhase('onnx_write_output');
    await writeSrgb16Tiff(out16, width, height, outputFile);

    return {
      file: outputFile,
      warnings: [],
      denoise: { method: `${id}(${runtime.backend}${id === 'drunet' ? ',σ=' + sigma : ''})`, region: 'image', subjectConfirmed: false }
    };
  } finally {
    emitPhase('onnx_session_release');
    await runtime.session.release();
    emitPhase('onnx_session_released');
  }
}
