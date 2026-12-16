import { resolve, relative, isAbsolute, sep } from 'node:path';
import { mkdir, realpath, stat } from 'node:fs/promises';
import { prepare } from './src/prepare.js';
import { develop, rawSheet } from './src/raw.js';
import { compare, cull } from './src/review.js';

import { grade, formatGrade } from './src/grade.js';

import { checkZProcess, zProcess } from './src/zprocess.js';

const usage = [
  'node cli.js zprocess-check <guided|scunet|overcast>',
  'node cli.js zprocess <sRGB-16.tif> <new-dir> <guided|scunet|overcast>',
  'node cli.js raw-sheet <raw-dir> <new-dir>',
  'node cli.js develop <raw-file> <new-dir>',
  'node cli.js grade [look] [issue ...]',
  'node cli.js cull <preview-dir> <new-dir>',
  'node cli.js prepare <sRGB-16.tif> <new-dir> [waifu2x-ncnn-vulkan.exe]',
  'node cli.js compare <before> <after> <new-dir> <x> <y>',
].join('\n');

export async function run([command, ...args]) {
  if (command === 'grade') return formatGrade(grade(args[0], args.slice(1)));
  if (command === 'zprocess-check' && args.length === 1) return checkZProcess(args[0]);
  const sizes = { zprocess:[3], 'raw-sheet':[2], develop:[2], cull: [2], prepare: [2, 3], compare: [5] };
  if (!Object.hasOwn(sizes, command) || !sizes[command].includes(args.length))
    throw Error(usage);

  const source = await realpath(args[0]);
  const out = resolve(args[command === 'compare' ? 2 : 1]);
  const directory = command === 'cull' || command === 'raw-sheet';
  if (directory) {
    const rel = relative(source, out);
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
      throw Error('请把输出目录放在预览目录之外');
  }
  if ((await stat(source)).isDirectory() !== directory)
    throw Error('输入类型有误，请检查文件和目录参数');
  // Atomic reservation. Even an empty existing folder is left untouched.
  await mkdir(resolve(out, '..'), { recursive: true });
  await mkdir(out);
  if (command === 'zprocess') return zProcess(source, out, args[2]);
  if (command === 'raw-sheet') await rawSheet(source,out);
  if (command === 'develop') await develop(source,out);
  if (command === 'cull') await cull(source, out);
  if (command === 'prepare') await prepare(source, out, args[2]);
  if (command === 'compare')
    await compare(source, resolve(args[1]), out, Number(args[3]), Number(args[4]));
  return out;
}

if (import.meta.filename === process.argv[1]) {
  run(process.argv.slice(2)).then(console.log).catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
