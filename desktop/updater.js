// Offline-first verifiable update and rollback manifest engine for ShibaRAW Desktop (v2.0).
// Strictly enforces HTTPS-only remote URLs (when user explicitly opts in), exact SHA-256
// verification for every package, downgrade protection, and zero local path leaks in manifests.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

export const UPDATE_SCHEMA = 'ShibaRAW-update-manifest';
export const UPDATE_SCHEMA_VERSION = 1;
export const ROLLBACK_SCHEMA = 'ShibaRAW-rollback-snapshot';
export const MAX_MANIFEST_BYTES = 256 * 1024;
export const RELEASE_CHANNELS = Object.freeze(['stable', 'rc', 'beta', 'alpha']);

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PRERELEASE_CHANNEL_RE = /^(alpha|beta|rc)(?:-\d+|\d+)?$/i;
const RELEASE_CHANNEL_SET = new Set(RELEASE_CHANNELS);
const PLATFORMS = new Set(['win32', 'darwin', 'linux']);
const ARCHES = new Set(['x64', 'arm64', 'universal']);
const FORMATS = new Set(['nsis-exe', 'portable', 'msi', 'dmg', 'zip', 'tar.gz', 'appimage']);

export function parseSemver(input) {
  if (typeof input !== 'string') throw Error('版本号必须是字符串 / Version must be a string');
  const m = SEMVER_RE.exec(input.trim());
  if (!m) throw Error(`无效的版本号 / Invalid semver: ${input}`);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : []
  };
}

export function inferReleaseChannel(version) {
  const parsed = parseSemver(version);
  if (!parsed.pre.length) return 'stable';
  const match = PRERELEASE_CHANNEL_RE.exec(parsed.pre[0]);
  if (!match) return null;
  const channel = match[1].toLowerCase();
  for (let i = 1; i < parsed.pre.length; i++) {
    const extra = PRERELEASE_CHANNEL_RE.exec(parsed.pre[i]);
    if (extra && extra[1].toLowerCase() !== channel) return null;
  }
  return channel;
}

export function resolveReleaseChannel(version) {
  const channel = inferReleaseChannel(version);
  if (!channel) {
    throw Error(`不支持的预发布通道 / Unsupported prerelease channel: ${version}`);
  }
  return channel;
}

export function compareSemver(a, b) {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  for (const k of ['major', 'minor', 'patch']) {
    if (va[k] !== vb[k]) return va[k] > vb[k] ? 1 : -1;
  }
  if (!va.pre.length && !vb.pre.length) return 0;
  if (!va.pre.length) return 1;
  if (!vb.pre.length) return -1;
  const len = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < len; i++) {
    const x = va.pre[i];
    const y = vb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) > Number(y) ? 1 : -1;
    if (xn !== yn) return xn ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export async function sha256File(filePath, { maxBytes } = {}) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    bytes += chunk.length;
    if (maxBytes !== undefined && bytes > maxBytes) {
      throw Error(`文件大小超出预期 (${maxBytes} B) / File size exceeded expected limit`);
    }
    hash.update(chunk);
  }
  return { sha256: hash.digest('hex'), size: bytes };
}

export function verifyUpdateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw Error('更新清单无效 / Invalid update manifest');
  if (manifest.schema !== UPDATE_SCHEMA || manifest.schemaVersion !== UPDATE_SCHEMA_VERSION) {
    throw Error('不支持的更新清单格式 / Unsupported update manifest schema');
  }
  const parsedVersion = parseSemver(manifest.version);
  if (manifest.previousVersion !== undefined && manifest.previousVersion !== '') {
    parseSemver(manifest.previousVersion);
  }
  const channel = manifest.channel === undefined ? 'stable' : manifest.channel;
  if (typeof channel !== 'string' || !RELEASE_CHANNEL_SET.has(channel)) {
    throw Error('无效的发布通道 / Invalid release channel');
  }
  if (parsedVersion.pre.length > 0) {
    if (channel === 'stable') {
      throw Error(`预发布版本不能使用 stable 通道 / Prerelease version cannot use stable channel: ${manifest.version}`);
    }
    const inferredChannel = inferReleaseChannel(manifest.version);
    if (inferredChannel && inferredChannel !== channel) {
      throw Error(`版本号与发布通道不匹配 / Version channel mismatch: ${manifest.version} requires ${inferredChannel}, got ${channel}`);
    }
  }
  if (manifest.notes !== undefined && (typeof manifest.notes !== 'string' || manifest.notes.length > 4000)) {
    throw Error('更新说明超长或格式错误 / Invalid release notes');
  }
  if (!Array.isArray(manifest.artifacts) || !manifest.artifacts.length || manifest.artifacts.length > 32) {
    throw Error('更新清单缺少有效安装包记录 / Update manifest must contain 1-32 artifacts');
  }
  const seenKeys = new Set();
  for (const art of manifest.artifacts) {
    if (!art || typeof art !== 'object') throw Error('安装包条目无效 / Invalid artifact entry');
    if (!PLATFORMS.has(art.platform)) throw Error(`不支持的平台 / Unsupported platform: ${art.platform}`);
    if (!ARCHES.has(art.arch)) throw Error(`不支持的架构 / Unsupported arch: ${art.arch}`);
    if (!FORMATS.has(art.format)) throw Error(`不支持的安装包格式 / Unsupported format: ${art.format}`);
    if (typeof art.filename !== 'string' || !SAFE_FILENAME_RE.test(art.filename) || art.filename.includes('..')) {
      throw Error(`非法安装包文件名 / Unsafe artifact filename: ${art.filename}`);
    }
    const key = `${art.platform}:${art.arch}:${art.filename}`;
    if (seenKeys.has(key)) {
      throw Error(`重复的安装包条目 / Duplicate artifact filename: ${art.filename}`);
    }
    seenKeys.add(key);
    if (!Number.isSafeInteger(art.size) || art.size <= 0) {
      throw Error(`无效的安装包大小 / Invalid artifact size for ${art.filename}`);
    }
    if (typeof art.sha256 !== 'string' || !SHA256_RE.test(art.sha256)) {
      throw Error(`无效的 SHA-256 摘要 / Invalid SHA-256 digest for ${art.filename}`);
    }
    if (art.url !== undefined && art.url !== null && art.url !== '') {
      if (typeof art.url !== 'string' || !art.url.startsWith('https://')) {
        throw Error(`仅允许 HTTPS 下载地址 / Only HTTPS artifact URLs are permitted: ${art.filename}`);
      }
      let parsed;
      try { parsed = new URL(art.url); } catch { throw Error(`无效的下载地址 / Invalid URL: ${art.filename}`); }
      if (parsed.protocol !== 'https:') throw Error('仅允许 HTTPS 下载地址 / HTTPS required');
    }
  }
  return true;
}

export function buildUpdateManifest({
  version,
  releaseDate = new Date().toISOString().slice(0, 10),
  channel,
  notes = '',
  previousVersion = '',
  rollbackSupported = true,
  artifacts = []
}) {
  const normalizedVersion = String(version).trim().replace(/^v/, '');
  const resolvedChannel = channel === undefined
    ? (inferReleaseChannel(normalizedVersion) ?? 'stable')
    : channel;
  const manifest = {
    schema: UPDATE_SCHEMA,
    schemaVersion: UPDATE_SCHEMA_VERSION,
    app: 'ShibaRAW',
    version: normalizedVersion,
    channel: resolvedChannel,
    releaseDate: String(releaseDate),
    offlineFirst: true,
    rollbackSupported: Boolean(rollbackSupported),
    ...(previousVersion ? { previousVersion: String(previousVersion).replace(/^v/, '') } : {}),
    notes: String(notes || '').slice(0, 4000),
    artifacts: artifacts.map(a => ({
      platform: a.platform,
      arch: a.arch,
      format: a.format,
      filename: a.filename,
      size: Number(a.size),
      sha256: String(a.sha256).toLowerCase(),
      ...(a.url ? { url: a.url } : {})
    }))
  };
  verifyUpdateManifest(manifest);
  return manifest;
}

export function matchArtifact(manifest, {
  platform = process.platform,
  arch = process.arch,
  filename,
  format
} = {}) {
  verifyUpdateManifest(manifest);
  const exact = manifest.artifacts.filter(a => a.platform === platform && a.arch === arch);
  const pool = exact.length
    ? exact
    : manifest.artifacts.filter(a => a.platform === platform && a.arch === 'universal');
  if (!pool.length) return null;
  const byFormat = format ? pool.filter(a => a.format === format) : pool;
  if (!byFormat.length) return null;
  if (filename) {
    const base = basename(filename);
    const byName = byFormat.find(a => a.filename === base);
    if (byName) return byName;
    if (byFormat.length > 1) return null;
  }
  return byFormat[0];
}

export function planUpdate({
  currentVersion,
  manifest,
  platform = process.platform,
  arch = process.arch,
  format,
  filename,
  allowRollback = false
}) {
  verifyUpdateManifest(manifest);
  const cmp = compareSemver(manifest.version, currentVersion);
  const artifact = matchArtifact(manifest, { platform, arch, format, filename });
  if (!artifact) {
    return {
      status: 'unsupported-platform',
      currentVersion,
      targetVersion: manifest.version,
      artifact: null,
      reason: `未找到适用于 ${platform}/${arch} 的安装包 / No artifact for ${platform}/${arch}`
    };
  }
  if (cmp === 0) {
    return {
      status: 'up-to-date',
      currentVersion,
      targetVersion: manifest.version,
      artifact,
      reason: '当前已是最新验证版本 / Already on this verified version'
    };
  }
  if (cmp < 0) {
    if (!allowRollback || !manifest.rollbackSupported) {
      return {
        status: 'downgrade-blocked',
        currentVersion,
        targetVersion: manifest.version,
        artifact,
        reason: '默认阻止版本降级，请显式启用离线回滚 / Downgrade blocked unless rollback is explicitly enabled'
      };
    }
    return {
      status: 'rollback-available',
      currentVersion,
      targetVersion: manifest.version,
      artifact,
      reason: '已允许离线回滚到该校验版本 / Verified offline rollback allowed'
    };
  }
  return {
    status: 'update-available',
    currentVersion,
    targetVersion: manifest.version,
    artifact,
    reason: `可升级至 v${manifest.version}（需先通过 SHA-256 校验）/ Upgrade to v${manifest.version} available after SHA-256 verification`
  };
}

// Verification never executes the installer or changes the catalog.
export async function checkLocalInstaller(file, currentVersion, {
  platform = process.platform, arch = process.arch, allowRollback = false
} = {}) {
  const manifestPath = join(dirname(file), 'update-manifest.json');
  const st = await lstat(manifestPath);
  if (!st.isFile() || st.size > MAX_MANIFEST_BYTES) throw Error('Invalid update-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath,'utf8'));
  if (manifest.app !== 'ShibaRAW') throw Error('Not a ShibaRAW manifest');
  const plan = planUpdate({currentVersion,manifest,platform,arch,filename:file,allowRollback});
  if (!plan.artifact || plan.artifact.filename !== basename(file)) throw Error('No matching installer');
  if (plan.status === 'downgrade-blocked') return {verified:false,status:plan.status};
  const verified = await verifyOfflinePackage(file,manifest,{platform,arch});
  return {...verified,status:plan.status};
}

export async function verifyOfflinePackage(packagePath, manifest, {
  platform = process.platform,
  arch = process.arch,
  format
} = {}) {
  verifyUpdateManifest(manifest);
  const fileBase = basename(packagePath);
  const artifact = matchArtifact(manifest, { platform, arch, filename: fileBase, format });
  if (!artifact) {
    throw Error(`清单中不包含匹配的 ${platform}/${arch} 安装包 / No matching artifact in manifest for ${fileBase}`);
  }
  const st = await lstat(packagePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw Error('离线包路径必须是常规文件且不能为符号链接 / Offline package must be a regular file (no symlinks)');
  }
  if (st.size !== artifact.size) {
    throw Error(`离线更新包校验失败：期望大小 ${artifact.size} B，实际 ${st.size} B / Offline package size mismatch`);
  }
  const actual = await sha256File(packagePath, { maxBytes: artifact.size });
  const ok = actual.size === artifact.size && actual.sha256 === artifact.sha256;
  if (!ok) {
    throw Error(`离线更新包校验失败：期望 ${artifact.sha256.slice(0, 12)} (${artifact.size} B)，实际 ${actual.sha256.slice(0, 12)} (${actual.size} B)`);
  }
  return {
    verified: true,
    version: manifest.version,
    platform: artifact.platform,
    arch: artifact.arch,
    format: artifact.format,
    filename: fileBase,
    expectedFilename: artifact.filename,
    size: actual.size,
    sha256: actual.sha256
  };
}

export async function createRollbackSnapshot({ targetDir, version, files = [] }) {
  parseSemver(version);
  if (!Array.isArray(files) || !files.length) {
    throw Error('回滚快照至少需要包含一个文件 / Rollback snapshot requires at least one file');
  }
  const absDir = resolve(targetDir);
  await mkdir(absDir, { recursive: true });
  const entries = [];
  const seenNames = new Set();
  for (const item of files) {
    const filePath = typeof item === 'string' ? item : item?.path;
    const role = typeof item === 'string' ? 'bundle' : (item?.role || 'bundle');
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw Error('无效的快照文件路径 / Invalid snapshot file path');
    }
    const name = basename(filePath);
    if (!SAFE_FILENAME_RE.test(name) || name.includes('..') || name === 'rollback-manifest.json') {
      throw Error(`非法快照文件名 / Unsafe snapshot filename: ${name}`);
    }
    if (seenNames.has(name)) {
      throw Error(`快照包含重复文件名 / Duplicate snapshot filename: ${name}`);
    }
    seenNames.add(name);
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile() || !Number.isSafeInteger(st.size) || st.size <= 0) {
      throw Error(`快照文件必须是有效的非空常规文件 / Snapshot file must be a non-empty regular file: ${name}`);
    }
    const digest = await sha256File(filePath, { maxBytes: st.size });
    entries.push({ filename: name, role, size: digest.size, sha256: digest.sha256 });
  }
  const snapshot = {
    schema: ROLLBACK_SCHEMA,
    schemaVersion: 1,
    app: 'ShibaRAW',
    version: String(version).replace(/^v/, ''),
    createdAt: new Date().toISOString(),
    files: entries
  };
  const manifestPath = join(absDir, 'rollback-manifest.json');
  await writeFile(manifestPath, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  const manifestHash = await sha256File(manifestPath);
  return { dir: absDir, manifestPath, manifestSha256: manifestHash.sha256, snapshot };
}

export async function verifyRollbackSnapshot(snapshotDir, filesDir = snapshotDir) {
  const manifestPath = join(resolve(snapshotDir), 'rollback-manifest.json');
  const mStat = await lstat(manifestPath);
  if (mStat.isSymbolicLink() || !mStat.isFile() || mStat.size > MAX_MANIFEST_BYTES) {
    throw Error('无效的离线回滚清单 / Invalid rollback snapshot manifest');
  }
  const raw = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!raw || typeof raw !== 'object' || raw.schema !== ROLLBACK_SCHEMA || raw.schemaVersion !== 1 || !Array.isArray(raw.files) || !raw.files.length) {
    throw Error('无效的离线回滚清单 / Invalid rollback snapshot manifest');
  }
  parseSemver(raw.version);
  const checked = [];
  const seenNames = new Set();
  for (const entry of raw.files) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.filename !== 'string' ||
      !SAFE_FILENAME_RE.test(entry.filename) ||
      entry.filename.includes('..') ||
      entry.filename === 'rollback-manifest.json' ||
      seenNames.has(entry.filename) ||
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 ||
      typeof entry.sha256 !== 'string' ||
      !SHA256_RE.test(entry.sha256)
    ) {
      throw Error(`回滚清单条目异常 / Corrupted rollback entry: ${entry?.filename}`);
    }
    seenNames.add(entry.filename);
    const target = join(resolve(filesDir), entry.filename);
    const st = await lstat(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw Error(`回滚文件不能为符号链接或非常规文件 / Rollback file must be a regular file (no symlinks): ${entry.filename}`);
    }
    if (st.size !== entry.size) {
      throw Error(`回滚文件大小校验失败 / Rollback file size mismatch: ${entry.filename}`);
    }
    const actual = await sha256File(target, { maxBytes: entry.size });
    if (actual.size !== entry.size || actual.sha256 !== entry.sha256) {
      throw Error(`回滚文件校验失败 / Rollback file checksum mismatch: ${entry.filename}`);
    }
    checked.push({ filename: entry.filename, role: entry.role, size: actual.size, sha256: actual.sha256, verified: true });
  }
  return { verified: true, version: raw.version, files: checked };
}
