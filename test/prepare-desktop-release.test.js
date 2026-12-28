import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  CHECKSUMS_FILENAME,
  DEFAULT_DIST_DIR,
  MANIFEST_FILENAME,
  prepareDesktopRelease
} from '../scripts/prepare-desktop-release.js';
import {
  UPDATE_SCHEMA,
  UPDATE_SCHEMA_VERSION,
  verifyUpdateManifest
} from '../desktop/updater.js';

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(new URL('../scripts/prepare-desktop-release.js', import.meta.url));

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function withTempDir(fn) {
  const root = await mkdtemp(join(tmpdir(), 'shibaraw-release-test-'));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function createTestSymlink(t, targetFile, linkPath, fallbackTargetDir) {
  try {
    await symlink(targetFile, linkPath, 'file');
    return true;
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
      try {
        await symlink(fallbackTargetDir, linkPath, 'junction');
        return true;
      } catch {
        t.skip('Symlink creation not permitted in this environment');
        return false;
      }
    }
    throw err;
  }
}

test('prepares win32 RC release with deterministic order, ignores non-distributable files', async () => {
  await withTempDir(async (dir) => {
    const setupData = 'win-setup-payload';
    const portableData = 'win-portable-payload';
    await writeFile(join(dir, 'ShibaRAW-Setup-2.0.0-rc.3-x64.exe'), setupData);
    await writeFile(join(dir, 'ShibaRAW-Portable-2.0.0-rc.3-x64.exe'), portableData);
    await writeFile(join(dir, 'ShibaRAW-Setup-2.0.0-rc.3-x64.exe.blockmap'), 'blockmap');
    await writeFile(join(dir, 'latest.yml'), 'version: 2.0.0-rc.3\n');
    await mkdir(join(dir, 'win-unpacked'));

    const res = await prepareDesktopRelease({
      dir,
      platform: 'win32',
      version: 'v2.0.0-rc.3'
    });

    assert.equal(res.version, '2.0.0-rc.3');
    assert.equal(res.channel, 'rc');

    const sumsText = await readFile(join(dir, CHECKSUMS_FILENAME), 'utf8');
    assert.equal(
      sumsText,
      `${sha256Hex(portableData)}  ShibaRAW-Portable-2.0.0-rc.3-x64.exe\n` +
        `${sha256Hex(setupData)}  ShibaRAW-Setup-2.0.0-rc.3-x64.exe\n`
    );

    const manifest = JSON.parse(await readFile(join(dir, MANIFEST_FILENAME), 'utf8'));
    verifyUpdateManifest(manifest);
    assert.equal(manifest.schema, UPDATE_SCHEMA);
    assert.equal(manifest.schemaVersion, UPDATE_SCHEMA_VERSION);
    assert.equal(manifest.version, '2.0.0-rc.3');
    assert.equal(manifest.channel, 'rc');
    assert.deepEqual(
      manifest.artifacts.map((a) => [a.platform, a.arch, a.format, a.filename, a.size, a.sha256]),
      [
        ['win32', 'x64', 'portable', 'ShibaRAW-Portable-2.0.0-rc.3-x64.exe', portableData.length, sha256Hex(portableData)],
        ['win32', 'x64', 'nsis-exe', 'ShibaRAW-Setup-2.0.0-rc.3-x64.exe', setupData.length, sha256Hex(setupData)]
      ]
    );
  });
});

test('prepares darwin stable release for arm64 and x64 DMG + ZIP in deterministic order', async () => {
  await withTempDir(async (dir) => {
    const files = [
      ['ShibaRAW-2.0.0-x64.zip', 'mac-x64-zip'],
      ['ShibaRAW-2.0.0-arm64.zip', 'mac-arm64-zip'],
      ['ShibaRAW-2.0.0-x64.dmg', 'mac-x64-dmg'],
      ['ShibaRAW-2.0.0-arm64.dmg', 'mac-arm64-dmg']
    ];
    for (const [name, content] of files) {
      await writeFile(join(dir, name), content);
    }
    await writeFile(join(dir, 'ShibaRAW-2.0.0-arm64.dmg.blockmap'), 'blockmap');

    await prepareDesktopRelease({
      dir,
      platform: 'darwin',
      version: '2.0.0',
      channel: 'stable'
    });

    const manifest = JSON.parse(await readFile(join(dir, MANIFEST_FILENAME), 'utf8'));
    verifyUpdateManifest(manifest);
    assert.deepEqual(
      manifest.artifacts.map((a) => [a.platform, a.arch, a.format, a.filename]),
      [
        ['darwin', 'arm64', 'dmg', 'ShibaRAW-2.0.0-arm64.dmg'],
        ['darwin', 'arm64', 'zip', 'ShibaRAW-2.0.0-arm64.zip'],
        ['darwin', 'x64', 'dmg', 'ShibaRAW-2.0.0-x64.dmg'],
        ['darwin', 'x64', 'zip', 'ShibaRAW-2.0.0-x64.zip']
      ]
    );
  });
});

test('allows same-dir regeneration replacing existing regular output files', async () => {
  await withTempDir(async (dir) => {
    const setupPath = join(dir, 'ShibaRAW-Setup-2.0.0-x64.exe');
    const portablePath = join(dir, 'ShibaRAW-Portable-2.0.0-x64.exe');
    await writeFile(setupPath, 'setup-v1');
    await writeFile(portablePath, 'portable-v1');

    await prepareDesktopRelease({ dir, platform: 'win32', version: '2.0.0', channel: 'stable' });

    await writeFile(setupPath, 'setup-v2-rebuilt');
    await prepareDesktopRelease({ dir, platform: 'win32', version: '2.0.0', channel: 'stable' });

    const manifest = JSON.parse(await readFile(join(dir, MANIFEST_FILENAME), 'utf8'));
    const setupArt = manifest.artifacts.find((a) => a.format === 'nsis-exe');
    assert.equal(setupArt.sha256, sha256Hex('setup-v2-rebuilt'));
    assert.equal(setupArt.size, 'setup-v2-rebuilt'.length);
  });
});

test('rejects missing or extra/stale artifacts BEFORE writing outputs', async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'ShibaRAW-Setup-2.0.0-rc.3-x64.exe'), 'setup');
    await assert.rejects(
      () => prepareDesktopRelease({ dir, platform: 'win32', version: '2.0.0-rc.3', channel: 'rc' }),
      /missing expected artifact/i
    );
    assert.equal(await exists(join(dir, CHECKSUMS_FILENAME)), false);
    assert.equal(await exists(join(dir, MANIFEST_FILENAME)), false);

    await writeFile(join(dir, 'ShibaRAW-Portable-2.0.0-rc.3-x64.exe'), 'portable');
    await writeFile(join(dir, 'ShibaRAW-Setup-2.0.0-rc.2-x64.exe'), 'stale-setup');
    await assert.rejects(
      () => prepareDesktopRelease({ dir, platform: 'win32', version: '2.0.0-rc.3', channel: 'rc' }),
      /unexpected artifact.*ShibaRAW-Setup-2\.0\.0-rc\.2-x64\.exe/i
    );
    assert.equal(await exists(join(dir, CHECKSUMS_FILENAME)), false);
    assert.equal(await exists(join(dir, MANIFEST_FILENAME)), false);
  });
});

test('rejects unsupported platform, invalid version, and invalid/mismatched channel BEFORE writing', async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, 'ShibaRAW-Setup-2.0.0-rc.3-x64.exe'), 'setup');
    await writeFile(join(dir, 'ShibaRAW-Portable-2.0.0-rc.3-x64.exe'), 'portable');

    await assert.rejects(
      () => prepareDesktopRelease({ dir, platform: 'linux', version: '2.0.0-rc.3', channel: 'rc' }),
      /unsupported target platform/i
    );
    await assert.rejects(
      () => prepareDesktopRelease({ dir, platform: 'win32', version: 'not-semver', channel: 'stable' }),
      /invalid semver/i
    );
    await assert.rejects(
      () => prepareDesktopRelease({ dir, platform: 'win32', version: '2.0.0-rc.3', channel: 'stable' }),
      /mismatch/i
    );
    await assert.rejects(
      () => prepareDesktopRelease({ dir, platform: 'win32', version: '2.0.0-rc.3', channel: 'nightly' }),
      /invalid release channel/i
    );
    await assert.rejects(
      () => prepareDesktopRelease({ dir, platform: 'win32', version: '2.0.0', channel: 'rc' }),
      /mismatch/i
    );
    assert.equal(await exists(join(dir, CHECKSUMS_FILENAME)), false);
    assert.equal(await exists(join(dir, MANIFEST_FILENAME)), false);
  });
});

test('rejects symlinked artifacts and non-regular or symlinked output files BEFORE writing', async (t) => {
  await withTempDir(async (root) => {
    const outsideDir = join(root, 'outside');
    const outsideFile = join(outsideDir, 'target.bin');
    await mkdir(outsideDir);
    await writeFile(outsideFile, 'outside-content');

    // Case 1: symlinked artifact
    const dir1 = join(root, 'case-symlink-artifact');
    await mkdir(dir1);
    await writeFile(join(dir1, 'ShibaRAW-Portable-2.0.0-x64.exe'), 'portable');
    const linked = await createTestSymlink(
      t,
      outsideFile,
      join(dir1, 'ShibaRAW-Setup-2.0.0-x64.exe'),
      outsideDir
    );
    if (!linked) return;

    await assert.rejects(
      () => prepareDesktopRelease({ dir: dir1, platform: 'win32', version: '2.0.0', channel: 'stable' }),
      /symlink/i
    );
    assert.equal(await exists(join(dir1, CHECKSUMS_FILENAME)), false);
    assert.equal(await exists(join(dir1, MANIFEST_FILENAME)), false);

    // Case 2: symlinked update-manifest.json must fail before writing SHA256SUMS.txt
    const dir2 = join(root, 'case-symlink-output');
    await mkdir(dir2);
    await writeFile(join(dir2, 'ShibaRAW-Portable-2.0.0-x64.exe'), 'portable');
    await writeFile(join(dir2, 'ShibaRAW-Setup-2.0.0-x64.exe'), 'setup');
    const linkedOut = await createTestSymlink(
      t,
      outsideFile,
      join(dir2, MANIFEST_FILENAME),
      outsideDir
    );
    if (!linkedOut) return;

    await assert.rejects(
      () => prepareDesktopRelease({ dir: dir2, platform: 'win32', version: '2.0.0', channel: 'stable' }),
      /symlink output/i
    );
    assert.equal(await exists(join(dir2, CHECKSUMS_FILENAME)), false);
    assert.equal(await readFile(outsideFile, 'utf8'), 'outside-content');

    // Case 3: directory occupying output path
    const dir3 = join(root, 'case-dir-output');
    await mkdir(dir3);
    await writeFile(join(dir3, 'ShibaRAW-Portable-2.0.0-x64.exe'), 'portable');
    await writeFile(join(dir3, 'ShibaRAW-Setup-2.0.0-x64.exe'), 'setup');
    await mkdir(join(dir3, CHECKSUMS_FILENAME));

    await assert.rejects(
      () => prepareDesktopRelease({ dir: dir3, platform: 'win32', version: '2.0.0', channel: 'stable' }),
      /non-regular output/i
    );
    assert.equal(await exists(join(dir3, MANIFEST_FILENAME)), false);
  });
});

test('CLI reads env vars and writes to fixed work/dist-desktop relative to cwd', async () => {
  await withTempDir(async (cwd) => {
    const distDir = join(cwd, DEFAULT_DIST_DIR);
    await mkdir(distDir, { recursive: true });
    const portableData = 'cli-portable';
    const setupData = 'cli-setup';
    await writeFile(join(distDir, 'ShibaRAW-Portable-2.0.0-rc.3-x64.exe'), portableData);
    await writeFile(join(distDir, 'ShibaRAW-Setup-2.0.0-rc.3-x64.exe'), setupData);

    const { stdout } = await execFileAsync(process.execPath, [SCRIPT_PATH], {
      cwd,
      env: {
        ...process.env,
        TARGET_PLATFORM: 'win32',
        RELEASE_VERSION: '2.0.0-rc.3',
        RELEASE_CHANNEL: 'rc'
      }
    });

    const expectedLines =
      `${sha256Hex(portableData)}  ShibaRAW-Portable-2.0.0-rc.3-x64.exe\n` +
      `${sha256Hex(setupData)}  ShibaRAW-Setup-2.0.0-rc.3-x64.exe\n`;
    assert.equal(stdout, expectedLines);
    assert.equal(await readFile(join(distDir, CHECKSUMS_FILENAME), 'utf8'), expectedLines);

    const manifest = JSON.parse(await readFile(join(distDir, MANIFEST_FILENAME), 'utf8'));
    verifyUpdateManifest(manifest);
    assert.equal(manifest.version, '2.0.0-rc.3');
    assert.equal(manifest.channel, 'rc');
  });
});

test('regeneration replaces a linked output without modifying the linked file', async (t) => {
  await withTempDir(async dir => {
    const source = join(dir, 'ShibaRAW-Setup-2.0.0-x64.exe');
    await writeFile(source, 'setup');
    await writeFile(join(dir, 'ShibaRAW-Portable-2.0.0-x64.exe'), 'portable');
    try {
      await link(source, join(dir, CHECKSUMS_FILENAME));
    } catch (err) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'EXDEV'].includes(err?.code)) {
        t.skip('Hardlink creation not permitted in this environment');
        return;
      }
      throw err;
    }
    await prepareDesktopRelease({dir, platform:'win32', version:'2.0.0'});
    assert.equal(await readFile(source, 'utf8'), 'setup');
    assert.match(await readFile(join(dir, CHECKSUMS_FILENAME), 'utf8'), /ShibaRAW-Setup/);
  });
});
