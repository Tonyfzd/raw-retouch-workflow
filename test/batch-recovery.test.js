import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { Book } from '../studio/book.js';
import { hash } from '../studio/process.js';
import { renderJpeg } from '../studio/frame.js';
import { deliveryPanel, reconcileWatermark } from '../studio/ui/delivery.js';

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'studio-recheck-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const book = new Book(root), p = book.create('Recheck');
  for (const name of ['a.png', 'b.png']) {
    const file = join(root, name);
    await sharp({ create: { width: 240, height: 160, channels: 3, background: 'red' } }).png().toFile(file);
    book.add(p, [{ file, name }]);
  }
  await book.drain();
  for (const f of p.items) book.action(p, { op: 'mark', frame: f.id, mark: 'edit' });
  book.action(p, { op: 'export' });
  await book.drain();
  return { book, p, root };
}

test('a stale second pick after restart never replaces a completed batch or forces a valid pick to re-export', async t => {
  const { book, p, root } = await project(t);
  const batch = { op: 'delivery', options: { sizes: [1080], border: false, info: false } };
  book.action(p, batch);
  await book.drain();
  const firstFile = p.items[0].delivery.file;
  const previous = join(p.batches[0].dir, '1080', '0002.jpg');
  const digest = await hash(previous);
  book.action(p, { op: 'pause' });
  book.action(p, batch);
  await sharp({ create: { width: 240, height: 160, channels: 3, background: 'blue' } })
    .toColourspace('rgb16').withIccProfile('srgb').tiff().toFile(p.items[1].versions.original.file);
  const restored = new Book(root), q = restored.project(p.id);
  restored.action(q, { op: 'resume' });
  await restored.drain();
  assert.equal(q.jobs.at(-1).status, 'failed');
  assert.equal(q.batches.length, 1);
  restored.action(q, { op: 'export' });
  await restored.drain();
  assert.equal(q.items[0].delivery.file, firstFile);
  restored.action(q, batch);
  await restored.drain();
  assert.equal(q.batches.length, 2, q.jobs.at(-1).error);
  assert.equal(await hash(previous), digest);
  const current = join(q.batches[0].dir, '1080', '0002.jpg');
  const pixel = await sharp(current).resize(1, 1).raw().toBuffer();
  assert.ok(pixel[2] > 240 && pixel[0] < 10);
});

test('cleanup blocks edits only in its own project and keeps the selected version readable', async t => {
  const { book, p, root } = await project(t);
  const second = book.create('Other');
  book.action(p, { op: 'trial', frame: 1, engines: ['median'] });
  await book.drain();
  const cleaning = book.clearCache(p);
  try {
    book.action(second, { op: 'rename', name: 'Still editable' });
    assert.throws(() => book.action(p, { op: 'mark', frame: 1, choice: 'median' }));
  } finally {
    await cleaning;
  }
  book.action(p, { op: 'mark', frame: 1, stars: 4 });
  const restored = new Book(root);
  assert.equal(restored.project(second.id).name, 'Still editable');
  const f = restored.project(p.id).items[0];
  assert.equal(f.stars, 4);
  assert.ok((await stat(f.versions[f.choice].file)).isFile());
});

test('cache cleanup excludes folders shared with another frame or a source file', async t => {
  const { book, p } = await project(t);
  const [first, second] = p.items;
  first.versions.unused = second.versions.original;
  first.versions.loose = { file: first.source };
  assert.equal(book.cacheStats(p).reclaimableCount, 0);
  assert.equal((await book.clearCache(p)).removedVersions, 0);
  assert.ok((await stat(second.versions.original.file)).isFile());
  assert.ok((await stat(first.source)).isFile());
});

test('deleting a queued watermark blocks the batch instead of publishing without it', async t => {
  const { book, p } = await project(t);
  const png = await sharp({ create: { width: 40, height: 20, channels: 4, background: 'red' } }).png().toBuffer();
  const { id } = await book.watermarks.save('mark.png', png);
  book.action(p, { op: 'delivery', options: { sizes: [1080], border: false, info: false, watermark: { id } } });
  book.watermarks.remove(id);
  await book.drain();
  assert.equal(p.jobs.at(-1).status, 'failed');
  assert.equal(p.batches.length, 0);
});

test('legacy exports need a fresh preview, and mid-render changes cancel publication', async t => {
  const { book, p } = await project(t);
  const batch = { op: 'delivery', options: { sizes: [1080], border: false, info: false } };
  const f = p.items[0];
  delete f.delivery.sourceSha256;
  assert.throws(() => book.action(p, batch));
  book.action(p, { op: 'export' });
  await book.drain();
  assert.equal(f.delivery.sourceSha256, await hash(f.versions.original.file));
  book.renderDelivery = async (input, ...args) => {
    await renderJpeg(input, ...args);
    if (input === f.versions.original.file) {
      await sharp({ create: { width: 240, height: 160, channels: 3, background: 'green' } })
        .toColourspace('rgb16').withIccProfile('srgb').tiff().toFile(input);
    }
  };
  book.action(p, batch);
  await book.drain();
  assert.equal(p.jobs.at(-1).status, 'failed');
  assert.equal(p.batches.length, 0);
  assert.deepEqual(book.inventory(p).map(row => row.ready), [false, true]);
});

test('watermark upload preserves a choice and deletion never selects a different identity', () => {
  const prefs = { wmId: 'a', wmEnabled: true, border: true, sizes: [1080] };
  const list = ['b', 'a'].map(id => ({ id, name: id, ext: '.png' }));
  assert.deepEqual(reconcileWatermark(prefs, list), prefs);
  const remaining = list.slice(0, 1);
  const next = reconcileWatermark(prefs, remaining);
  assert.deepEqual(next, { ...prefs, wmId: '', wmEnabled: false });
  const panel = deliveryPanel({
    rows: [{ ready: true }], prefs: { ...next, wmEnabled: true }, watermarks: remaining,
    btn: (id, label, style, attrs) => id + '-' + attrs, esc: String, lang: 'en',
  });
  assert.doesNotMatch(panel, /value="b" selected/);
  assert.match(panel, /delivery-disabled/);
});

test('camera caption contrasts with both bright and dark backgrounds', async () => {
  for (const background of ['white', 'black']) {
    const input = await sharp({ create: { width: 960, height: 640, channels: 3, background } }).png().toBuffer();
    const jpg = await renderJpeg(input, null, { camera: 'NIKON Z f', exif: { iso: 500 } }, { border: true, info: true });
    const band = await sharp(jpg).extract({ left: 380, top: 582, width: 200, height: 50 }).greyscale().raw().toBuffer();
    assert.ok(band.filter(x => background === 'white' ? x < 95 : x > 160).length > 40, background);
  }
});
