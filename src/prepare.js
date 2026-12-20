import { execFileSync } from 'node:child_process';
import { access, copyFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';

const clip = (n, max) => Math.min(max, Math.max(-max, n));

async function neural(executable, out, width, height) {
  const exe = resolve(executable);
  const model = join(dirname(exe), 'models-upconv_7_photo');
  await access(model);
  const enlarged = join(out, 'model-2x.png');
  execFileSync(exe, ['-i', join(out, 'input.png'), '-o', enlarged,
    '-m', model, '-s', '2', '-n', '2', '-t', '512', '-j', '1:1:1'],
    { windowsHide: true, timeout: 300000, stdio: ['ignore','ignore','inherit'] });
  const m = await sharp(enlarged).metadata();
  if (m.width !== width * 2 || m.height !== height * 2)
    throw Error('模型输出尺寸异常');
  return sharp(enlarged).resize(width, height, { fit: 'fill', kernel: 'lanczos3' })
    .removeAlpha().toColourspace('srgb').raw().toBuffer();
}

export async function checkTiff(file) {
  const m = await sharp(file).metadata();
  const { width, height } = m;
  const rgb = m.icc?.toString('latin1').replaceAll('\0', '');
  if (m.format !== 'tiff' || m.depth !== 'ushort' || m.channels !== 3 ||
      m.space !== 'rgb16' || !/sRGB/i.test(rgb ?? '') ||
      (m.orientation ?? 1) !== 1 || (m.pages ?? 1) !== 1)
    throw Error('请导出已旋正的单层 16 位 RGB TIFF，嵌入 sRGB 配置文件');
  if (width < 10 || height < 10) throw Error('图像太小');
  return { width, height };
}

export async function prepare(file, out, executable) {
  const { width, height } = await checkTiff(file);
  await copyFile(file, join(out, 'source.tif'));
  const input = join(out, 'input.png');
  await sharp(file).toColourspace('srgb').png().toFile(input);
  const estimate = executable ? await neural(executable, out, width, height) : null;
  const base = await sharp(input).raw().toBuffer();
  const soft = await sharp(input).blur(1.1).raw().toBuffer();
  const gray = await sharp(input).greyscale().blur(1.35).raw().toBuffer();
  const data = await sharp(file).toColourspace('rgb16').raw({depth:'ushort'}).toBuffer();
  const pixels = new Uint16Array(data.buffer, data.byteOffset, data.length / 2);
  const mask = Buffer.alloc(width * height);
  if (pixels.length !== mask.length * 3 || base.length !== pixels.length ||
      (estimate && estimate.length !== base.length)) throw Error('通道数异常');

  // Compute bounded 8-bit residuals, then add them to a 16-bit master.
  for (let y = 2; y < height - 2; y++) {
    for (let x = 2; x < width - 2; x++) {
      const i = y * width + x;
      const gradient = Math.hypot(gray[i+2] - gray[i-2], gray[i+2*width] - gray[i-2*width]);
      const t = Math.min(1, Math.max(0, (gradient - 5) / 17));
      const edge = t * t * (3 - 2*t);
      const haloGuard = Math.min(1, Math.max(0, (gradient - 45) / 63));
      mask[i] = Math.round(255 * edge * (1 - .76 * haloGuard));
      const highlights = Math.min(1, Math.max(0, (gray[i] - 120) / 55));
      const weight = (1 - .85 * edge) * (1 - .37 * highlights);
      for (let j = 3*i; j < 3*i+3; j++) {
        const ai = estimate ? .61 * clip(estimate[j] - base[j], 12) : 0;
        const delta = ai + .72 * clip(soft[j] - base[j], 10);
        pixels[j] = Math.min(65535, Math.max(0, Math.round(pixels[j] + 257*weight*delta)));
      }
    }
  }

  const save = (buf, channels, name) => sharp(buf, { raw: { width, height, channels } })
    .toColourspace('rgb16').withIccProfile('srgb').png({ compressionLevel: 2 }).toFile(join(out, name));
  await save(pixels, 3, 'smooth.png');
  const alpha = await sharp(mask, { raw: { width, height, channels: 1 } })
    .blur(.8).greyscale().raw().toBuffer();
  const matte = new Uint16Array(width * height * 4);
  for (let i = 0; i < alpha.length; i++) matte[4*i+3] = 257 * alpha[i];
  await save(matte, 4, 'edges.png');
  await writeFile(join(out, 'ready.json'), JSON.stringify({
    width, height, bits: 16, mode: estimate ? 'photo-model' : 'classical',
  }, null, 2));
}

// Cross-platform 16-bit composite matching the Photoshop layer stack (mix + masked high-pass).
export async function compose16(jobDir, outFile, { mix = 58, edges = 29 } = {}) {
  const srcPath = join(jobDir, 'source.tif');
  const { width, height } = await checkTiff(srcPath);
  const read16 = p => sharp(p).toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer();
  const [baseBuf, smoothBuf, lowBuf, edgeBuf] = await Promise.all([
    read16(srcPath),
    read16(join(jobDir, 'smooth.png')),
    sharp(srcPath).pipelineColourspace('rgb16').blur(1.6).toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer(),
    sharp(join(jobDir, 'edges.png')).toColourspace('rgb16').extractChannel(3).raw({ depth: 'ushort' }).toBuffer()
  ]);
  const base = new Uint16Array(baseBuf.buffer, baseBuf.byteOffset, baseBuf.byteLength / 2);
  const smooth = new Uint16Array(smoothBuf.buffer, smoothBuf.byteOffset, smoothBuf.byteLength / 2);
  const low = new Uint16Array(lowBuf.buffer, lowBuf.byteOffset, lowBuf.byteLength / 2);
  const alpha = new Uint16Array(edgeBuf.buffer, edgeBuf.byteOffset, edgeBuf.byteLength / 2);
  if (base.length !== width * height * 3 || smooth.length !== base.length ||
      low.length !== base.length || alpha.length !== width * height)
    throw Error('合成图层尺寸异常');
  const out = new Uint16Array(base.length);
  const m = Math.min(100, Math.max(0, mix)) / 100;
  const e = 2 * (Math.min(100, Math.max(0, edges)) / 100) / 65535;
  for (let i = 0; i < alpha.length; i++) {
    const gain = e * alpha[i];
    const k = 3 * i;
    for (let c = 0; c < 3; c++) {
      const idx = k + c;
      const v = base[idx] * (1 - m) + smooth[idx] * m + gain * (base[idx] - low[idx]);
      out[idx] = Math.min(65535, Math.max(0, Math.round(v)));
    }
  }
  await sharp(out, { raw: { width, height, channels: 3 } })
    .toColourspace('rgb16').withIccProfile('srgb').tiff({ compression: 'lzw' }).toFile(outFile);
  await checkTiff(outFile);
  return outFile;
}
