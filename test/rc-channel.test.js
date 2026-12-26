import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RELEASE_CHANNELS,
  UPDATE_SCHEMA,
  UPDATE_SCHEMA_VERSION,
  buildUpdateManifest,
  compareSemver,
  inferReleaseChannel,
  resolveReleaseChannel,
  verifyUpdateManifest
} from '../desktop/updater.js';

const SAMPLE_ARTIFACT = Object.freeze({
  platform: 'win32',
  arch: 'x64',
  format: 'nsis-exe',
  filename: 'ShibaRAW-Setup-2.0.0-rc.1.exe',
  size: 1024,
  sha256: 'a'.repeat(64)
});

function makeManifest(overrides = {}) {
  return {
    schema: UPDATE_SCHEMA,
    schemaVersion: UPDATE_SCHEMA_VERSION,
    version: '2.0.0',
    artifacts: [SAMPLE_ARTIFACT],
    ...overrides
  };
}

test('resolveReleaseChannel maps stable, rc, beta, alpha and rejects unsupported prereleases', () => {
  assert.deepEqual([...RELEASE_CHANNELS], ['stable', 'rc', 'beta', 'alpha']);

  assert.equal(resolveReleaseChannel('2.0.0'), 'stable');
  assert.equal(resolveReleaseChannel('v2.0.0'), 'stable');
  assert.equal(resolveReleaseChannel('2.0.0-rc.1'), 'rc');
  assert.equal(resolveReleaseChannel('v2.0.0-RC.1'), 'rc');
  assert.equal(resolveReleaseChannel('2.0.0-rc1'), 'rc');
  assert.equal(resolveReleaseChannel('2.0.0-rc-1'), 'rc');
  assert.equal(resolveReleaseChannel('2.0.0-beta.2'), 'beta');
  assert.equal(resolveReleaseChannel('2.0.0-alpha.1'), 'alpha');

  for (const bad of [
    '2.0.0-nightly.1',
    '2.0.0-dev.1',
    '2.0.0-preview.1',
    '2.0.0-rcfoo.1',
    '2.0.0-foo-beta.1',
    '2.0.0-alpha.beta',
    '2.0.0-rc-beta'
  ]) {
    assert.equal(inferReleaseChannel(bad), null);
    assert.throws(() => resolveReleaseChannel(bad), /Unsupported prerelease channel/i);
  }
});

test('RC manifest builds, verifies, and orders between beta and stable', () => {
  const explicitRc = buildUpdateManifest({
    version: '2.0.0-rc.1',
    previousVersion: '1.5.0',
    channel: 'rc',
    artifacts: [SAMPLE_ARTIFACT]
  });
  assert.equal(explicitRc.channel, 'rc');
  assert.equal(verifyUpdateManifest(explicitRc), true);

  const inferredRc = buildUpdateManifest({
    version: 'v2.0.0-rc.1',
    artifacts: [SAMPLE_ARTIFACT]
  });
  assert.equal(inferredRc.version, '2.0.0-rc.1');
  assert.equal(inferredRc.channel, 'rc');

  assert.equal(compareSemver('2.0.0-alpha.1', '2.0.0-beta.1'), -1);
  assert.equal(compareSemver('2.0.0-beta.1', '2.0.0-rc.1'), -1);
  assert.equal(compareSemver('2.0.0-rc.1', '2.0.0-rc.2'), -1);
  assert.equal(compareSemver('2.0.0-rc.2', '2.0.0'), -1);
});

test('verifyUpdateManifest and buildUpdateManifest reject known channel mismatches', () => {
  const mismatches = [
    ['2.0.0-rc.1', 'stable', /Prerelease version cannot use stable channel/i],
    ['2.0.0-rc.1', 'beta', /Version channel mismatch/i],
    ['2.0.0-rc.1', 'alpha', /Version channel mismatch/i],
    ['2.0.0-beta.1', 'stable', /Prerelease version cannot use stable channel/i],
    ['2.0.0-beta.1', 'rc', /Version channel mismatch/i],
    ['2.0.0-alpha.1', 'rc', /Version channel mismatch/i],
    ['2.0.0-preview.1', 'stable', /Prerelease version cannot use stable channel/i]
  ];

  for (const [version, channel, pattern] of mismatches) {
    assert.throws(() => verifyUpdateManifest(makeManifest({ version, channel })), pattern);
    assert.throws(() => buildUpdateManifest({ version, channel, artifacts: [SAMPLE_ARTIFACT] }), pattern);
  }

  assert.throws(
    () => verifyUpdateManifest(makeManifest({ version: '2.0.0-rc.1' })),
    /Prerelease version cannot use stable channel/i
  );
  assert.throws(
    () => buildUpdateManifest({ version: '2.0.0-preview.1', artifacts: [SAMPLE_ARTIFACT] }),
    /Prerelease version cannot use stable channel/i
  );
  assert.throws(
    () => buildUpdateManifest({ version: '2.0.0', channel: '', artifacts: [SAMPLE_ARTIFACT] }),
    /Invalid release channel/i
  );
  assert.throws(
    () => verifyUpdateManifest(makeManifest({ version: '2.0.0-rc.1', channel: 'RC' })),
    /Invalid release channel/i
  );
});

test('valid legacy manifest usage remains supported', () => {
  assert.equal(verifyUpdateManifest(makeManifest({ version: '2.0.0' })), true);

  const defaultStable = buildUpdateManifest({ version: '2.0.0', artifacts: [SAMPLE_ARTIFACT] });
  assert.equal(defaultStable.channel, 'stable');

  for (const channel of ['stable', 'rc', 'beta', 'alpha']) {
    const m = buildUpdateManifest({ version: '2.0.0', channel, artifacts: [SAMPLE_ARTIFACT] });
    assert.equal(m.channel, channel);
  }

  for (const channel of ['rc', 'beta', 'alpha']) {
    const m = buildUpdateManifest({ version: '2.0.0-preview.1', channel, artifacts: [SAMPLE_ARTIFACT] });
    assert.equal(m.channel, channel);
  }
});
