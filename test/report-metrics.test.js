import test from 'node:test';
import assert from 'node:assert/strict';
import { memorySummary, variantReview } from '../scripts/report-metrics.js';

test('report uses the lifetime RSS peak in MiB, independent of the last sample', () => {
  const result = memorySummary({ maxRSS: 1093632, rss: 185 * 1048576 });
  assert.equal(result.peakRssMB, 1068);
  assert.equal(result.rssUnit, 'MiB');
});

test('warnings, missing measurements and genre flags independently require review', () => {
  const qa = { warnings: ['Check highlights'] };
  const result = variantReview(qa, { flags: [], unavailable: [] });
  assert.equal(result.needsReview, true);
  assert.deepEqual(result.warnings, qa.warnings);
  assert.ok(variantReview({}, { flags: ['soft'] }).needsReview);
  assert.ok(variantReview({}, { unavailable: ['edge'] }).needsReview);
  assert.equal(variantReview({}, {}).needsReview, false);
});
