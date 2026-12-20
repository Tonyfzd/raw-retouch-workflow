import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { Book } from '../studio/book.js';

function createMockPsRunner(calls) {
  return async (dir, opts) => {
    calls.push({ dir, ...opts });
    assert.ok((await stat(join(dir, 'source.tif'))).isFile());
    assert.ok((await stat(join(dir, 'smooth.png'))).isFile());
    assert.ok((await stat(join(dir, 'edges.png'))).isFile());
    assert.ok((await stat(join(dir, 'ready.json'))).isFile());
    await writeFile(join(dir, 'natural.psd'), Buffer.from('PSD-MOCK'));
    await writeFile(join(dir, 'natural.jpg'), Buffer.from('JPG-MOCK'));
  };
}

async function sampleBook(t, opts = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'studio-ps-retry-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const book = new Book(root, undefined, opts);
  const p = book.create('PsRetryCheck');
  const src = join(root, 'frame1.tif');
  const w = 160, h = 120;
  const raw16 = new Uint16Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    raw16[i * 3] = 20000 + (i % 97) * 50;
    raw16[i * 3 + 1] = 24000 + (i % 89) * 50;
    raw16[i * 3 + 2] = 28000 + (i % 83) * 50;
  }
  await sharp(raw16, { raw: { width: w, height: h, channels: 3 } })
    .pipelineColourspace('rgb16').toColourspace('rgb16').withIccProfile('srgb')
    .tiff({ compression: 'lzw' }).toFile(src);
  book.add(p, [{ name: 'frame1.tif', file: src }]);
  await book.drain();
  return { root, book, p, src };
}

test('queued photoshop job is blocked after restart with PS disabled and succeeds on explicit retry once re-enabled', async (t) => {
  const calls = [];
  const mockRunner = createMockPsRunner(calls);

  const { root, book, p } = await sampleBook(t, { photoshop: true, psRunner: mockRunner });
  book.action(p, { op: 'trial', frame: 1, engines: ['local'] });
  await book.drain();

  book.action(p, { op: 'pause' });
  book.action(p, { op: 'photoshop', frame: 1, version: 'original' });
  const psJobId = p.jobs.at(-1).id;
  assert.equal(p.jobs.at(-1).type, 'photoshop');
  assert.equal(p.jobs.at(-1).status, 'queued');
  assert.equal(calls.length, 0);

  // Restart with Photoshop disabled: drain must fail the job without calling mockRunner
  const disabledBook = new Book(root, undefined, { photoshop: false, psRunner: mockRunner });
  const dp = disabledBook.project(p.id);
  disabledBook.action(dp, { op: 'resume' });
  await disabledBook.drain();

  const failedJob = dp.jobs.find((j) => j.id === psJobId);
  assert.equal(calls.length, 0);
  assert.equal(failedJob.status, 'failed');
  assert.match(failedJob.error, /RETOUCH_PHOTOSHOP=1/);
  assert.equal(dp.items[0].photoshop, undefined);

  // Neither explicit retry nor retryAll may allow the job through while PS is disabled
  assert.throws(() => disabledBook.action(dp, { op: 'retry', job: psJobId }), /RETOUCH_PHOTOSHOP=1/);
  assert.throws(() => disabledBook.action(dp, { op: 'retryAll' }), /没有可重试的失败任务/);
  await disabledBook.drain();
  assert.equal(calls.length, 0);
  assert.equal(failedJob.status, 'failed');

  // Re-enable Photoshop: drain stays idle until explicit retry, then succeeds
  const enabledBook = new Book(root, undefined, { photoshop: true, psRunner: mockRunner });
  const ep = enabledBook.project(p.id);
  await enabledBook.drain();
  assert.equal(calls.length, 0);

  enabledBook.action(ep, { op: 'retry', job: psJobId });
  await enabledBook.drain();

  const doneJob = ep.jobs.find((j) => j.id === psJobId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mix, 58);
  assert.equal(calls[0].edges, 29);
  assert.equal(doneJob.status, 'done');
  assert.equal(doneJob.error, undefined);
  assert.equal(ep.items[0].photoshop.version, 'original');
});

test('photoshop handoff uses mix=58 for pure graded original and mix=0 for graded denoised version', async (t) => {
  const calls = [];
  const mockRunner = createMockPsRunner(calls);

  const { book, p } = await sampleBook(t, { photoshop: true, psRunner: mockRunner });
  book.action(p, { op: 'trial', frame: 1, engines: ['local'] });
  await book.drain();

  book.action(p, { op: 'grade', frame: 1, base: 'original', params: { exposure: 5 } });
  await book.drain();
  const originalGrade = p.jobs.at(-1).engine;
  assert.match(originalGrade, /^grade-/);
  assert.equal(p.jobs.at(-1).status, 'done');

  book.action(p, { op: 'photoshop', frame: 1, version: originalGrade });
  await book.drain();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mix, 58);
  assert.equal(calls[0].edges, 29);

  book.action(p, { op: 'grade', frame: 1, base: 'local', params: { exposure: 5 } });
  await book.drain();
  const denoisedGrade = p.jobs.at(-1).engine;
  assert.match(denoisedGrade, /^grade-/);
  assert.notEqual(denoisedGrade, originalGrade);
  assert.equal(p.jobs.at(-1).status, 'done');

  book.action(p, { op: 'photoshop', frame: 1, version: denoisedGrade });
  await book.drain();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].mix, 0);
  assert.equal(book.view(p).items[0].photoshop.version, denoisedGrade);
});
