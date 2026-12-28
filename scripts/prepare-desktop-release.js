import { randomUUID } from 'node:crypto';
import { lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RELEASE_CHANNELS,
  buildUpdateManifest,
  parseSemver,
  resolveReleaseChannel,
  sha256File,
  verifyUpdateManifest
} from '../desktop/updater.js';

export const DEFAULT_DIST_DIR = 'work/dist-desktop';
export const SUPPORTED_PLATFORMS = Object.freeze(['win32', 'darwin']);
export const CHECKSUMS_FILENAME = 'SHA256SUMS.txt';
export const MANIFEST_FILENAME = 'update-manifest.json';

const DISTRIBUTABLE_EXT_RE = /\.(exe|dmg|zip)$/i;
const RELEASE_CHANNEL_SET = new Set(RELEASE_CHANNELS);
const SUPPORTED_PLATFORM_SET = new Set(SUPPORTED_PLATFORMS);

function normalizeVersion(version) {
  parseSemver(version);
  const trimmed = version.trim();
  return trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
}

function resolveValidatedChannel(normalizedVersion, channel) {
  const expectedChannel = resolveReleaseChannel(normalizedVersion);
  if (channel === undefined) {
    return expectedChannel;
  }
  if (typeof channel !== 'string' || !RELEASE_CHANNEL_SET.has(channel)) {
    throw new Error(`Invalid release channel: ${String(channel)}`);
  }
  if (channel !== expectedChannel) {
    throw new Error(
      `Version/channel mismatch: ${normalizedVersion} requires "${expectedChannel}", got "${channel}"`
    );
  }
  return channel;
}

export function getExpectedArtifacts(platform, version) {
  if (typeof platform !== 'string' || !SUPPORTED_PLATFORM_SET.has(platform)) {
    throw new Error(`Unsupported target platform: ${String(platform)}`);
  }
  const normalizedVersion = normalizeVersion(version);
  if (platform === 'win32') {
    return [
      { platform, arch:'x64', format:'portable', filename:`ShibaRAW-Portable-${normalizedVersion}-x64.exe` },
      { platform, arch:'x64', format:'nsis-exe', filename:`ShibaRAW-Setup-${normalizedVersion}-x64.exe` }
    ];
  }
  return ['arm64','x64'].flatMap(arch => ['dmg','zip'].map(format => ({
    platform, arch, format, filename:`ShibaRAW-${normalizedVersion}-${arch}.${format}`
  })));
}

async function assertRegularOutputOrMissing(filePath, label) {
  let st;
  try {
    st = await lstat(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink output file: ${label}`);
  }
  if (!st.isFile()) {
    throw new Error(`Refusing non-regular output path: ${label}`);
  }
}

// Replace each complete file rather than truncating a pre-existing link or
// leaving partial JSON if a write fails. Verify both targets before staging.
async function writeRegularFile(filePath, content, label) {
  const temp = filePath + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx');
  try {
    try {
      await handle.writeFile(content, 'utf8');
    } finally {
      await handle.close();
    }
    await assertRegularOutputOrMissing(filePath, label);
    await rename(temp, filePath);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}

export async function prepareDesktopRelease({ dir, platform, version, channel } = {}) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new Error('Release directory must be a non-empty string');
  }
  const normalizedVersion = normalizeVersion(version);
  const resolvedChannel = resolveValidatedChannel(normalizedVersion, channel);
  const expected = getExpectedArtifacts(platform, normalizedVersion);
  const expectedByName = new Map(expected.map((item) => [item.filename, item]));

  const dirPath = resolve(dir);
  let dirStat;
  try {
    dirStat = await lstat(dirPath);
  } catch (err) {
    throw new Error(`Release directory is not accessible (${dir}): ${err.message}`, { cause: err });
  }
  if (dirStat.isSymbolicLink()) {
    throw new Error(`Refusing symlink release directory: ${dir}`);
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Release path is not a directory: ${dir}`);
  }

  const entries = await readdir(dirPath, { withFileTypes: true });
  const foundNames = new Set();
  const unexpected = [];
  const symlinks = [];
  const nonRegular = [];

  for (const entry of entries) {
    if (!DISTRIBUTABLE_EXT_RE.test(entry.name)) {
      continue;
    }
    const entryPath = join(dirPath, entry.name);
    const st = await lstat(entryPath);
    if (entry.isSymbolicLink() || st.isSymbolicLink()) {
      symlinks.push(entry.name);
      continue;
    }
    if (!st.isFile()) {
      nonRegular.push(entry.name);
      continue;
    }
    if (!expectedByName.has(entry.name)) {
      unexpected.push(entry.name);
      continue;
    }
    foundNames.add(entry.name);
  }

  if (symlinks.length) {
    symlinks.sort();
    throw new Error(`Refusing symlink artifact(s): ${symlinks.join(', ')}`);
  }
  if (nonRegular.length) {
    nonRegular.sort();
    throw new Error(`Refusing non-regular distributable entry(ies): ${nonRegular.join(', ')}`);
  }

  const missing = expected
    .map((item) => item.filename)
    .filter((name) => !foundNames.has(name));

  if (missing.length || unexpected.length) {
    const details = [];
    if (missing.length) {
      details.push(`missing expected artifact(s): ${missing.join(', ')}`);
    }
    if (unexpected.length) {
      unexpected.sort();
      details.push(`unexpected artifact(s): ${unexpected.join(', ')}`);
    }
    throw new Error(
      `Desktop release artifact mismatch (${platform} ${normalizedVersion}): ${details.join('; ')}`
    );
  }

  const checksumsPath = join(dirPath, CHECKSUMS_FILENAME);
  const manifestPath = join(dirPath, MANIFEST_FILENAME);
  await assertRegularOutputOrMissing(checksumsPath, CHECKSUMS_FILENAME);
  await assertRegularOutputOrMissing(manifestPath, MANIFEST_FILENAME);

  const checksumLines = [];
  const artifacts = [];
  for (const spec of expected) {
    const { sha256, size } = await sha256File(join(dirPath, spec.filename));
    checksumLines.push(`${sha256}  ${spec.filename}`);
    artifacts.push({ ...spec, size, sha256 });
  }

  const manifest = buildUpdateManifest({
    version: normalizedVersion,
    channel: resolvedChannel,
    artifacts
  });
  verifyUpdateManifest(manifest);

  const checksumsContent = `${checksumLines.join('\n')}\n`;
  const manifestContent = `${JSON.stringify(manifest, null, 2)}\n`;

  await writeRegularFile(checksumsPath, checksumsContent, CHECKSUMS_FILENAME);
  await writeRegularFile(manifestPath, manifestContent, MANIFEST_FILENAME);

  return {
    dir: dirPath,
    platform,
    version: normalizedVersion,
    channel: resolvedChannel,
    manifest,
    checksumLines,
    checksumsPath,
    manifestPath
  };
}

export async function runCli(env = process.env, { cwd = process.cwd(), log = console.log } = {}) {
  const channel = env.RELEASE_CHANNEL;
  const result = await prepareDesktopRelease({
    dir: resolve(cwd, DEFAULT_DIST_DIR),
    platform: env.TARGET_PLATFORM,
    version: env.RELEASE_VERSION,
    channel
  });
  log(result.checksumLines.join('\n'));
  return result;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  const entry = resolve(process.argv[1]);
  const self = resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32'
    ? entry.toLowerCase() === self.toLowerCase()
    : entry === self;
}

if (isDirectExecution()) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
