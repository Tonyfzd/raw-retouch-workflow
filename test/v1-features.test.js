import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { Book } from '../studio/book.js';
import { hash } from '../studio/process.js';

async function sampleBook(t, opts = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'studio-v1-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const book = new Book(root, undefined, opts);
  const p = book.create('V1Check');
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

test('restoreMarks atomically restores culling marks and stars and rejects invalid input', async (t) => {
  const { book, p } = await sampleBook(t);
  book.action(p, { op: 'mark', frame: 1, mark: 'edit', stars: 5 });
  assert.equal(p.items[0].mark, 'edit');
  assert.equal(p.items[0].stars, 5);

  book.action(p, { op: 'restoreMarks', rows: [{ frame: 1, mark: 'hold', stars: 2 }] });
  assert.equal(p.items[0].mark, 'hold');
  assert.equal(p.items[0].stars, 2);

  assert.throws(() => book.action(p, { op: 'restoreMarks', rows: [] }));
  assert.throws(() => book.action(p, { op: 'restoreMarks', rows: [{ frame: 1, mark: 'invalid', stars: 1 }] }));
  assert.throws(() => book.action(p, { op: 'restoreMarks', rows: [{ frame: 1, mark: 'edit', stars: 9 }] }));
});

test('cacheStats and clearCache remove only unused intermediate versions and preserve active/source files', async (t) => {
  const { book, p, src } = await sampleBook(t);
  const srcHash = await hash(src);
  book.action(p, { op: 'trial', frame: 1, engines: ['local', 'median'] });
  await book.drain();

  // Select 'local' as choice; 'median' becomes reclaimable unused cache
  book.action(p, { op: 'mark', frame: 1, mark: 'edit', choice: 'local' });
  const before = book.cacheStats(p);
  assert.equal(before.reclaimableCount, 1);
  assert.ok(before.reclaimableBytes > 0);
  assert.ok(before.activeVersionsBytes > 0);

  // Also verify smooth.png from 'local' carries sRGB ICC profile
  const localMeta = await sharp(p.items[0].versions.local.file).metadata();
  assert.match(localMeta.icc?.toString('latin1').replaceAll('\0', '') || '', /sRGB|IEC61966/i);

  // Refuse cleanup while a job is queued
  book.action(p, { op: 'pause' });
  book.action(p, { op: 'export' });
  await assert.rejects(() => book.clearCache(p));
  book.action(p, { op: 'resume' });
  await book.drain();

  const cleaned = await book.clearCache(p);
  assert.equal(cleaned.removedVersions, 1);
  assert.ok(cleaned.freedBytes > 0);
  assert.equal(p.items[0].versions.median, undefined);
  assert.ok(p.items[0].versions.original);
  assert.ok(p.items[0].versions.local);
  assert.ok((await stat(p.items[0].versions.local.file)).isFile());
  assert.ok((await stat(p.items[0].delivery.file)).isFile());
  assert.equal(await hash(src), srcHash);
  assert.equal(book.cacheStats(p).reclaimableCount, 0);
});

test('photoshop handoff requires opt-in, prepares 16-bit layers with correct mix and hides raw paths from view', async (t) => {
  const { book: disabledBook, p: dp } = await sampleBook(t, { photoshop: false });
  assert.throws(() => disabledBook.action(dp, { op: 'photoshop', frame: 1, version: 'original' }));

  const calls = [];
  const mockRunner = async (dir, opts) => {
    calls.push({ dir, ...opts });
    assert.ok((await stat(join(dir, 'source.tif'))).isFile());
    assert.ok((await stat(join(dir, 'smooth.png'))).isFile());
    assert.ok((await stat(join(dir, 'edges.png'))).isFile());
    assert.ok((await stat(join(dir, 'ready.json'))).isFile());
    await writeFile(join(dir, 'natural.psd'), Buffer.from('PSD-MOCK'));
    await writeFile(join(dir, 'natural.jpg'), Buffer.from('JPG-MOCK'));
  };

  const { book, p } = await sampleBook(t, { photoshop: true, psRunner: mockRunner });
  book.action(p, { op: 'trial', frame: 1, engines: ['local'] });
  await book.drain();

  // Original version should default to mix=58; denoised version ('local') should default to mix=0
  book.action(p, { op: 'photoshop', frame: 1, version: 'original' });
  await book.drain();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mix, 58);
  assert.equal(calls[0].edges, 29);

  book.action(p, { op: 'photoshop', frame: 1, version: 'local' });
  await book.drain();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].mix, 0);

  const v = book.view(p);
  assert.equal(v.items[0].photoshop.version, 'local');
  assert.equal(v.items[0].photoshop.dir, undefined);
  assert.equal(v.items[0].photoshop.psd, undefined);
});
