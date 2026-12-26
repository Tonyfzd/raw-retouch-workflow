import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const jobId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function fileSize(file) {
  try {
    const st = lstatSync(file);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function dirSize(dir) {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) total += dirSize(full);
      else if (entry.isFile()) total += fileSize(full);
    }
  } catch {}
  return total;
}

function inside(parent, target) {
  const p = resolve(parent);
  const t = resolve(target);
  const rel = relative(p, t);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function protectedVersions(p, f) {
  const keep = new Set();
  const add = key => {
    if (typeof key === 'string' && key) keep.add(key);
  };
  add('original');
  add(f.choice || 'original');
  for (const j of p.jobs || []) {
    if (j.frame !== f.id || !['running', 'queued', 'blocked'].includes(j.status)) continue;
    add(j.engine);
    add(j.grade?.base);
    add(j.grade?.mask?.version);
    add(j.protection?.base);
  }
  // Recursively keep every version referenced by the choice, pending jobs, or psReturn
  // (grade base/mask, protection base, and Photoshop return base).
  const versions = f.versions || {};
  for (const [key, version] of Object.entries(versions)) {
    if (version?.qa?.psReturn) add(key);
  }
  for (const key of keep) {
    const qa = Object.hasOwn(versions, key) ? versions[key]?.qa : null;
    if (!qa) continue;
    add(qa.protection?.base);
    add(qa.grade?.base);
    add(qa.grade?.mask?.version);
    add(qa.psReturn?.base);
  }
  return keep;
}

// Only a dedicated job folder can be removed. Ignore older/shared layouts and links.
function reclaimableFolders(projDir, p) {
  const folders = new Set(), reserved = new Set();
  const reserve = file => {
    if (!file || !inside(projDir, file)) return;
    reserved.add(join(projDir, relative(projDir, file).split(sep)[0]));
  };
  if (!jobId.test(p.id) || !existsSync(projDir) || !lstatSync(projDir).isDirectory()) return folders;
  for (const f of p.items || []) {
    for (const file of [f.source, f.preview, f.thumb, f.delivery?.file, f.candidate?.file, f.photoshop?.dir]) reserve(file);
    const keep = protectedVersions(p, f);
    for (const [key, version] of Object.entries(f.versions || {})) {
      if (!version?.file) continue;
      const folder = dirname(resolve(version.file));
      if (version.qa?.psReturn || keep.has(key) || dirname(folder) !== projDir || !jobId.test(basename(folder)) || folders.has(folder)) {
        reserve(version.file);
      } else {
        folders.add(folder);
      }
    }
  }
  for (const batch of p.batches || []) reserve(batch.dir);
  for (const sc of p.sidecars || []) reserve(sc.dir);
  for (const ar of p.archives || []) reserve(ar.dir);
  for (const folder of folders) {
    if (reserved.has(folder) || !existsSync(folder) || !lstatSync(folder).isDirectory()) folders.delete(folder);
  }
  return folders;
}

export function findReclaimableVersions(root, p) {
  const projDir = resolve(join(root, p.id));
  const folders = reclaimableFolders(projDir, p);
  const out = [];
  for (const f of p.items || []) {
    for (const [key, ver] of Object.entries(f.versions || {})) {
      if (!ver?.file) continue;
      const folder = dirname(resolve(ver.file));
      if (folders.has(folder)) out.push({ frame: f, key, file: ver.file, folder, bytes: dirSize(folder) });
    }
  }
  return out;
}

export function projectCacheStats(root, p) {
  const projDir = resolve(join(root, p.id));
  if (!existsSync(projDir)) {
    return {
      totalBytes: 0,
      previewsBytes: 0,
      activeVersionsBytes: 0,
      reclaimableBytes: 0,
      reclaimableCount: 0,
      deliveriesBytes: 0,
      recoveryBytes: 0,
      otherBytes: 0,
    };
  }
  const totalBytes = dirSize(projDir);
  const reclaimable = reclaimableFolders(projDir, p);
  const seenDirs = new Set();
  const countOnce = (file) => {
    if (!file || !inside(projDir, file)) return 0;
    const d = dirname(file);
    if (inside(projDir, d)) {
      if (seenDirs.has(d)) return 0;
      seenDirs.add(d);
      return dirSize(d);
    }
    return fileSize(file);
  };

  let previewsBytes = 0;
  let activeVersionsBytes = 0;
  let reclaimableBytes = 0;
  let reclaimableCount = 0;
  let deliveriesBytes = 0;
  let recoveryBytes = 0;

  for (const f of p.items || []) {
    previewsBytes += countOnce(f.thumb);
    previewsBytes += countOnce(f.preview);
    for (const ver of Object.values(f.versions || {})) {
      const sz = countOnce(ver?.file);
      if (!ver?.file || !reclaimable.has(dirname(resolve(ver.file)))) activeVersionsBytes += sz;
      else {
        reclaimableBytes += sz;
        reclaimableCount++;
      }
    }
    deliveriesBytes += countOnce(f.delivery?.file);
    if (f.candidate?.file) recoveryBytes += countOnce(f.candidate.file);
    if (f.photoshop?.dir && inside(projDir, f.photoshop.dir) && !seenDirs.has(resolve(f.photoshop.dir))) {
      seenDirs.add(resolve(f.photoshop.dir));
      deliveriesBytes += dirSize(f.photoshop.dir);
    }
  }
  for (const b of [...(p.batches || []), ...(p.sidecars || []), ...(p.archives || [])]) {
    if (b?.dir && inside(projDir, b.dir) && !seenDirs.has(resolve(b.dir))) {
      seenDirs.add(resolve(b.dir));
      deliveriesBytes += dirSize(b.dir);
    }
  }
  const accounted = previewsBytes + activeVersionsBytes + reclaimableBytes + deliveriesBytes + recoveryBytes;
  const otherBytes = Math.max(0, totalBytes - accounted);
  return {
    totalBytes,
    previewsBytes,
    activeVersionsBytes,
    reclaimableBytes,
    reclaimableCount,
    deliveriesBytes,
    recoveryBytes,
    otherBytes,
  };
}

export async function clearUnusedCache(root, p, isRecovering = false) {
  if (isRecovering || (p.jobs || []).some((j) => j.status === 'running' || j.status === 'queued')) {
    throw Error('请等本项目排队、运行或恢复中的任务全部结束后再清理缓存');
  }
  const projDir = resolve(join(root, p.id));
  const targets = findReclaimableVersions(root, p);
  let freedBytes = 0;
  let removedVersions = 0;
  for (const item of targets) {
    try {
      if (dirname(item.folder) !== projDir) throw Error('项目目录异常');
      await rm(item.folder, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      // A busy sibling may have prevented removal after the TIFF was deleted.
      if (!existsSync(item.file)) delete item.frame.versions[item.key];
      throw err;
    }
    delete item.frame.versions[item.key];
    freedBytes += item.bytes;
    removedVersions++;
  }
  return { removedVersions, freedBytes };
}
