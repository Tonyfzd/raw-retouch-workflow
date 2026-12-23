import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { clearUnusedCache, findReclaimableVersions, projectCacheStats } from '../studio/cache.js';

async function setupProject(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'shiba-cache-mask-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const projectId = randomUUID();
  const projDir = join(root, projectId);
  await mkdir(projDir, { recursive: true });
  return { root, projDir, projectId };
}

async function addVersion(projDir, frame, key, { fileName = 'output.tif', qa = {}, extraFiles = [] } = {}) {
  const dir = join(projDir, randomUUID());
  await mkdir(dir, { recursive: true });
  const file = join(dir, fileName);
  await writeFile(file, Buffer.alloc(1024, 1));
  for (const name of extraFiles) {
    await writeFile(join(dir, name), Buffer.alloc(512, 2));
  }
  frame.versions[key] = { file, qa };
  return { dir, file };
}

test('Cache preserves mask version and its base when chosen grade uses a different base and mask', async t => {
  const { root, projDir, projectId } = await setupProject(t);
  const frame = { id: 1, name: 'bird.dng', versions: {}, choice: 'grade-0123456789abcdef' };
  const p = { id: projectId, items: [frame], jobs: [], batches: [] };

  const orig = await addVersion(projDir, frame, 'original', { fileName: 'frame.tif' });
  const local = await addVersion(projDir, frame, 'local');
  const median = await addVersion(projDir, frame, 'median');
  const maskProtect = await addVersion(projDir, frame, 'protect-aaaaaaaaaaaaaaaa', {
    fileName: 'protected.tif',
    qa: { protection: { base: 'median', mode: 'subject' }, subject: { model: 'u2netp', coverage: 24 } },
    extraFiles: ['subject.png']
  });
  const chosenGrade = await addVersion(projDir, frame, 'grade-0123456789abcdef', {
    fileName: 'graded.tif',
    qa: {
      grade: {
        base: 'local',
        params: { exposure: 20 },
        mask: { version: 'protect-aaaaaaaaaaaaaaaa', scope: 'subject' }
      }
    }
  });
  const unusedDenoise = await addVersion(projDir, frame, 'drunet');
  const unusedMask = await addVersion(projDir, frame, 'protect-bbbbbbbbbbbbbbbb', {
    fileName: 'protected.tif',
    qa: { protection: { base: 'drunet', mode: 'subject' }, subject: { model: 'u2netp', coverage: 18 } },
    extraFiles: ['subject.png']
  });

  const reclaimable = findReclaimableVersions(root, p).map(x => x.key).sort();
  assert.deepEqual(reclaimable, ['drunet', 'protect-bbbbbbbbbbbbbbbb']);

  const stats = projectCacheStats(root, p);
  assert.equal(stats.reclaimableCount, 2);
  assert.equal(stats.reclaimableBytes, 1024 + (1024 + 512));

  const cleaned = await clearUnusedCache(root, p);
  assert.equal(cleaned.removedVersions, 2);
  assert.equal(cleaned.freedBytes, 1024 + (1024 + 512));

  for (const kept of [orig.file, local.file, median.file, maskProtect.file, join(maskProtect.dir, 'subject.png'), chosenGrade.file]) {
    assert.equal(existsSync(kept), true, `expected kept file ${kept}`);
  }
  assert.deepEqual(Object.keys(frame.versions).sort(), [
    'grade-0123456789abcdef',
    'local',
    'median',
    'original',
    'protect-aaaaaaaaaaaaaaaa'
  ]);
  assert.equal(existsSync(unusedDenoise.dir), false);
  assert.equal(existsSync(unusedMask.dir), false);
});

test('Cache preserves grade.mask.version dependencies for queued, running and blocked jobs', async t => {
  const { root, projDir, projectId } = await setupProject(t);
  const frame = { id: 1, name: 'street.dng', versions: {}, choice: 'original' };
  const p = { id: projectId, items: [frame], jobs: [], batches: [] };

  await addVersion(projDir, frame, 'original', { fileName: 'frame.tif' });
  const local = await addVersion(projDir, frame, 'local');
  const chroma = await addVersion(projDir, frame, 'chroma');
  const maskProtect = await addVersion(projDir, frame, 'protect-1111111111111111', {
    fileName: 'protected.tif',
    qa: { protection: { base: 'chroma', mode: 'subject' }, subject: { model: 'u2netp', coverage: 30 } },
    extraFiles: ['subject.png']
  });
  const unused = await addVersion(projDir, frame, 'refine');

  const job = {
    id: randomUUID(),
    type: 'version',
    frame: frame.id,
    engine: 'grade-2222222222222222',
    status: 'queued',
    grade: {
      base: 'local',
      params: { contrast: 15 },
      mask: { version: 'protect-1111111111111111', scope: 'background' }
    }
  };
  p.jobs.push(job);

  for (const status of ['queued', 'running']) {
    job.status = status;
    assert.deepEqual(findReclaimableVersions(root, p).map(x => x.key), ['refine']);
    assert.equal(projectCacheStats(root, p).reclaimableCount, 1);
  }

  // Blocked jobs allow cache cleanup, but must still retain their base, mask and mask base.
  job.status = 'blocked';
  assert.deepEqual(findReclaimableVersions(root, p).map(x => x.key), ['refine']);
  const cleanedBlocked = await clearUnusedCache(root, p);
  assert.equal(cleanedBlocked.removedVersions, 1);
  assert.equal(existsSync(unused.dir), false);
  assert.equal(existsSync(local.file), true);
  assert.equal(existsSync(chroma.file), true);
  assert.equal(existsSync(join(maskProtect.dir, 'subject.png')), true);

  // Once the job is finished and not chosen, those versions become reclaimable.
  job.status = 'done';
  assert.deepEqual(findReclaimableVersions(root, p).map(x => x.key).sort(), [
    'chroma',
    'local',
    'protect-1111111111111111'
  ]);
  const cleanedDone = await clearUnusedCache(root, p);
  assert.equal(cleanedDone.removedVersions, 3);
  assert.deepEqual(Object.keys(frame.versions), ['original']);
});

test('Cache recursively traces psReturn.base, grade.base, grade.mask.version and protection.base without hanging on cycles', async t => {
  const { root, projDir, projectId } = await setupProject(t);
  const psKey = 'ps-' + randomUUID();
  const frame = { id: 1, name: 'airshow.dng', versions: {}, choice: 'grade-9999999999999999' };
  const p = { id: projectId, items: [frame], jobs: [], batches: [] };

  await addVersion(projDir, frame, 'original', { fileName: 'frame.tif' });
  const local = await addVersion(projDir, frame, 'local');
  const median = await addVersion(projDir, frame, 'median');
  const chroma = await addVersion(projDir, frame, 'chroma');
  const preBaseProtect = await addVersion(projDir, frame, 'protect-aaaa000000000001', {
    fileName: 'protected.tif',
    qa: { protection: { base: 'local', center: [0.5, 0.5], radius: 0.2 } }
  });
  const preMaskProtect = await addVersion(projDir, frame, 'protect-aaaa000000000002', {
    fileName: 'protected.tif',
    qa: { protection: { base: 'median', mode: 'subject' }, subject: { model: 'u2netp', coverage: 15 } },
    extraFiles: ['subject.png']
  });
  const preGrade = await addVersion(projDir, frame, 'grade-8888888888888888', {
    fileName: 'graded.tif',
    qa: {
      grade: {
        base: 'protect-aaaa000000000001',
        params: { vibrance: 10 },
        mask: { version: 'protect-aaaa000000000002', scope: 'subject' }
      }
    }
  });
  const psReturn = await addVersion(projDir, frame, psKey, {
    fileName: 'natural.tif',
    qa: { psReturn: { base: 'grade-8888888888888888' } }
  });
  const topMaskProtect = await addVersion(projDir, frame, 'protect-aaaa000000000003', {
    fileName: 'protected.tif',
    qa: { protection: { base: 'chroma', mode: 'subject' }, subject: { model: 'u2netp', coverage: 22 } },
    extraFiles: ['subject.png']
  });
  const finalGrade = await addVersion(projDir, frame, 'grade-9999999999999999', {
    fileName: 'graded.tif',
    qa: {
      grade: {
        base: psKey,
        params: { highlights: -25 },
        mask: { version: 'protect-aaaa000000000003', scope: 'background' }
      }
    }
  });

  // Unrelated unused chain should still be reclaimed.
  const unusedBase = await addVersion(projDir, frame, 'drunet');
  const unusedProtect = await addVersion(projDir, frame, 'protect-ffffffffffffffff', {
    fileName: 'protected.tif',
    qa: { protection: { base: 'drunet', mode: 'subject' }, subject: { model: 'u2netp', coverage: 10 } },
    extraFiles: ['subject.png']
  });

  assert.deepEqual(
    findReclaimableVersions(root, p).map(x => x.key).sort(),
    ['drunet', 'protect-ffffffffffffffff']
  );

  const cleaned = await clearUnusedCache(root, p);
  assert.equal(cleaned.removedVersions, 2);
  assert.equal(existsSync(unusedBase.dir), false);
  assert.equal(existsSync(unusedProtect.dir), false);

  for (const keptFile of [
    local.file,
    median.file,
    chroma.file,
    preBaseProtect.file,
    preMaskProtect.file,
    join(dirname(preMaskProtect.file), 'subject.png'),
    preGrade.file,
    psReturn.file,
    topMaskProtect.file,
    join(dirname(topMaskProtect.file), 'subject.png'),
    finalGrade.file
  ]) {
    assert.equal(existsSync(keptFile), true, `expected kept file ${keptFile}`);
  }

  // Verify cyclic metadata terminates cleanly.
  const cyclicFrame = { id: 2, name: 'cycle.dng', versions: {}, choice: 'grade-cccccccccccccccc' };
  p.items.push(cyclicFrame);
  await addVersion(projDir, cyclicFrame, 'original', { fileName: 'frame.tif' });
  await addVersion(projDir, cyclicFrame, 'grade-cccccccccccccccc', {
    qa: { grade: { base: 'grade-dddddddddddddddd', params: { exposure: 5 } } }
  });
  await addVersion(projDir, cyclicFrame, 'grade-dddddddddddddddd', {
    qa: { grade: { base: 'grade-cccccccccccccccc', params: { exposure: -5 } } }
  });
  await addVersion(projDir, cyclicFrame, 'refine');
  assert.deepEqual(findReclaimableVersions(root, p).map(x => x.key), ['refine']);
});
