// Trusted in-process adapters. Never load code, paths or commands from a recipe.
import { lstatSync } from 'node:fs';
import { join, isAbsolute, resolve } from 'node:path';
import sharp from 'sharp';
import { prepare, compose16 } from '../src/prepare.js';
import { runChromaGuided } from '../src/chroma-guided.js';
import { zProcess } from '../src/zprocess.js';
import { isModelInstalled } from '../denoise/models.js';
import { runOnnxDenoise } from '../denoise/onnx.js';

function smooth(id) {
  return {
    id, provider: id === 'waifu2x' ? 'waifu2x' : 'local',
    available: ({ model }) => id !== 'waifu2x' || !!model && isAbsolute(model),
    async run({ input, dir, model }) {
      await prepare(input, dir, id === 'waifu2x' ? model : undefined);
      const file = id === 'refine' ? await compose16(dir, join(dir, 'refined.tif')) : join(dir, 'smooth.png');
      return { file, warnings: [] };
    }
  };
}
function external(id) {
  return {
    id, provider: 'zprocess',
    available: ({ active }) => Array.isArray(active) && (id !== 'scunet' || active.some(x => x.includes('denoise_models'))),
    async run({ input, dir }) {
      const report = await zProcess(input, dir, id);
      return {
        file: join(dir, report.tiff), warnings: report.warnings,
        denoise: { method: report.method, region: report.region, subjectConfirmed: report.region === 'protect_subject' }
      };
    }
  };
}
const median = {
  id: 'median', provider: 'local', available: () => true,
  async run({ input, dir }) {
    const file = join(dir, 'median.tif');
    await sharp(input).pipelineColourspace('rgb16').median(3).toColourspace('rgb16')
      .withIccProfile('srgb').tiff({ compression: 'lzw' }).toFile(file);
    return { file, warnings: [] };
  }
};
const chroma = {
  id: 'chroma', provider: 'local', available: () => true,
  async run({ input, dir }) {
    return runChromaGuided(input, join(dir, 'chroma-guided.tif'));
  }
};
function onnxDenoiser(id) {
  return {
    id, provider: 'onnx',
    available: () => isModelInstalled(id),
    async run({ input, dir }) {
      return runOnnxDenoise(id, input, join(dir, id + '.tif'));
    }
  };
}
const registry = [
  smooth('local'), smooth('refine'), chroma, median,
  onnxDenoiser('drunet'), onnxDenoiser('scunet_onnx'),
  external('guided'), external('scunet'), smooth('waifu2x')
];
export const engines = ['original', ...registry.map(a => a.id)];
export const localTrials = registry.filter(a => a.provider === 'local').map(a => a.id);
export const TOGGLEABLE_ENGINES = ['scunet_onnx', 'waifu2x'];
export function resolveDefaultWaifu2x(rootDir = resolve(import.meta.dirname, '..')) {
  const dir = join(rootDir, 'work', 'models', 'waifu2x-ncnn-vulkan');
  const exe = join(dir, process.platform === 'win32' ? 'waifu2x-ncnn-vulkan.exe' : 'waifu2x-ncnn-vulkan');
  const models = join(dir, 'models-upconv_7_photo');
  const exeStat = lstatSync(exe, { throwIfNoEntry: false });
  const modStat = lstatSync(models, { throwIfNoEntry: false });
  return exeStat?.isFile() && modStat?.isDirectory() ? exe : '';
}
export function capabilities(active, model = process.env.RETOUCH_MODEL, toggles = null) {
  return registry.map(({ id, provider, available }) => {
    const installed = available({ model, active });
    const enabled = !toggles || toggles[id] !== false;
    return { id, provider, available: installed && enabled, ...(TOGGLEABLE_ENGINES.includes(id) && { installed, enabled }) };
  });
}
export async function runEngine(id, input, dir, toggles = null) {
  const adapter = registry.find(a => a.id === id);
  if (!adapter) throw Error('Unknown engine');
  const model = process.env.RETOUCH_MODEL;
  if (TOGGLEABLE_ENGINES.includes(id) && toggles?.[id] === false) {
    throw Error(`${id === 'waifu2x' ? 'waifu2x' : 'SCUNet ONNX'} 连接开关已关闭，请先在左侧栏开启`);
  }
  if (adapter.provider === 'waifu2x' && !adapter.available({ model })) throw Error('请先配置 RETOUCH_MODEL');
  if (adapter.provider === 'onnx' && !adapter.available({ model })) {
    throw Error(`请先运行 npm run setup:denoise${id === 'scunet_onnx' ? ' -- scunet' : ''}`);
  }
  // Z Process rechecks recipe and model availability immediately before rendering.
  const result = await adapter.run({ input, dir, model });
  const [source, output] = await Promise.all([sharp(input).metadata(), sharp(result.file).metadata()]);
  if (output.width !== source.width || output.height !== source.height || output.depth !== 'ushort' ||
    output.channels !== 3 || output.space !== 'rgb16' || (output.pages ?? 1) !== 1) {
    throw Error('Expected a full-resolution 16-bit RGB image');
  }
  return result;
}
