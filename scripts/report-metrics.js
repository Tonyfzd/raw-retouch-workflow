// Node reports the lifetime high-water mark in KiB. Preserve the legacy JSON key.
export const memorySummary = (usage = process.resourceUsage()) => ({
  peakRssMB: Math.round(usage.maxRSS / 1024),
  rssUnit: 'MiB',
  rssScope: 'current process only, lifetime peak and per-frame end samples',
});

export function variantReview({ warnings = [] }, { flags = [], unavailable = [] }) {
  return { flags, unavailable, warnings, needsReview: Boolean(warnings.length || flags.length || unavailable.length) };
}
