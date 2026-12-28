// Pinned open-source photographic ONNX denoising models with exact byte sizes and SHA-256 checksums.
// Only `scripts/setup-denoise.js` downloads weights. Inference never reads user-supplied URLs or paths.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function modelsDir(env = process.env) {
  const override = typeof env?.SHIBA_MODELS_DIR === 'string' ? env.SHIBA_MODELS_DIR.trim() : '';
  return override ? resolve(override) : fileURLToPath(new URL('../work/models', import.meta.url));
}

export function modelFile(name, env = process.env) {
  return pathToFileURL(join(modelsDir(env), name));
}

export const DENOISE_MODELS = Object.freeze({
  drunet: Object.freeze({
    id: 'drunet',
    name: 'DRUNet Color (MIT · cszn/KAIR)',
    get file() { return modelFile('drunet_color.onnx'); },
    url: 'https://huggingface.co/synthscript/drunet-color-onnx/resolve/main/drunet_color.onnx',
    size: 130589232,
    digest: '2ae3ab5eb15daac2ee79be984d584b908ce7f0f60b27be87d005f728c2aa0087',
    inputChannels: 4, // [R, G, B, sigma/255] in display sRGB 0..1
    padMultiple: 8,
    defaultSigma: 12,
    tileSizeCpu: 256,
    tileSizeNative: 512,
    overlap: 32
  }),
  scunet_onnx: Object.freeze({
    id: 'scunet_onnx',
    name: 'SCUNet-PSNR (MIT/Apache-2.0 · cszn/SCUNet)',
    get file() { return modelFile('SCUNet-PSNR.onnx'); },
    url: 'https://huggingface.co/deepghs/image_restoration/resolve/main/SCUNet-PSNR.onnx',
    size: 91264256,
    digest: 'b0f8c12f1575bb49e39a85924152f1c6d4b527a4aae0432c9e5c7397123465e3',
    inputChannels: 3, // [R, G, B] in display sRGB 0..1
    padMultiple: 64,
    tileSizeCpu: 256,
    tileSizeNative: 384,
    overlap: 32
  })
});

export function hasNativeOrt() {
  return existsSync(new URL('node_modules/onnxruntime-node/package.json', import.meta.url)) ||
    existsSync(new URL('../node_modules/onnxruntime-node/package.json', import.meta.url));
}

export function hasWebOrt() {
  return existsSync(new URL('../subject/node_modules/onnxruntime-web/package.json', import.meta.url)) ||
    existsSync(new URL('../node_modules/onnxruntime-web/package.json', import.meta.url)) ||
    existsSync(new URL('node_modules/onnxruntime-web/package.json', import.meta.url));
}

export function hasOrtRuntime() {
  return hasNativeOrt() || hasWebOrt();
}

export function isModelInstalled(id) {
  if (typeof id !== 'string' || !Object.hasOwn(DENOISE_MODELS, id)) return false;
  const spec = DENOISE_MODELS[id];
  if (!hasOrtRuntime()) return false;
  const st = lstatSync(spec.file, { throwIfNoEntry: false });
  return !!st?.isFile() && st.size === spec.size;
}

export function verifyModelBytes(id, bytes) {
  if (typeof id !== 'string' || !Object.hasOwn(DENOISE_MODELS, id)) {
    throw Error('Unknown ONNX denoise model: ' + id);
  }
  const spec = DENOISE_MODELS[id];
  if (bytes.length !== spec.size || createHash('sha256').update(bytes).digest('hex') !== spec.digest) {
    throw Error(`开源降噪模型 ${spec.id} 校验失败 / Checksum mismatch for ${spec.id}`);
  }
}
