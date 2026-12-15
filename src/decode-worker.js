// The package's high-level browser API assumes a Web Worker. In Node we run
// the pinned Emscripten module in a dedicated worker and supply the WASM locally.
import { parentPort, workerData } from 'node:worker_threads';
import { readFile, stat } from 'node:fs/promises';
import init from 'libraw-wasm/dist/libraw.js';

async function decode({file,preview}) {
  if ((await stat(file)).size > 512*1024*1024) throw Error('RAW 超过 512 MiB，请改用 Lightroom');
  const wasmBinary = await readFile(new URL(import.meta.resolve('libraw-wasm/dist/libraw.wasm')));
  const lib = await init({wasmBinary});
  const raw = new lib.LibRaw();
  try {
    raw.open(new Uint8Array(await readFile(file)),{
      useCameraWb:true, outputColor:1, halfSize:preview, outputBps:preview?8:16,
      gamm:[2.4,12.92]
    });
    const m = raw.metadata(false);
    const camera = [m.camera_make,m.camera_model].filter(Boolean).join(' ');
    if (preview) {
      let thumb;
      try { thumb = raw.thumbnailData(); } catch { /* Try sensor data instead. */ }
      if (thumb?.format==='jpeg' && thumb.data?.length && Math.max(thumb.width,thumb.height)>=640)
        return {camera,kind:'embedded',data:thumb.data.slice(),flip:m.flip};
    }
    const pixels = raw.imageData();
    if (!pixels || pixels.colors !== 3 || pixels.bits !== (preview ? 8 : 16) ||
        pixels.data.length !== pixels.width*pixels.height*3 ||
        !(pixels.data instanceof (preview ? Uint8Array : Uint16Array)))
      throw Error('解码未返回预期 RGB 数据');
    return {camera,kind:'sensor',width:pixels.width,height:pixels.height,data:pixels.data.slice()};
  } finally { raw.delete(); }
}

try {
  const result = await decode(workerData);
  parentPort.postMessage(result,[result.data.buffer]);
} catch (error) {
  parentPort.postMessage({error:error instanceof Error ? error.message : 'LibRaw 无法解码该文件或压缩模式'});
}
