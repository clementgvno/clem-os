// In-app changelog ("What's new") entry metadata, newest first. The
// user-facing copy lives in the `changelog` i18n namespace, keyed by `id` —
// add the entry here AND in src/locales/{en,fr}/changelog.json.
export const CHANGELOG_ENTRIES = [
  { id: 'fuel-day-rollover', date: '2026-12-29' },
  { id: 'fuel-stock-correction', date: '2026-12-29' },
  { id: 'fuel-home', date: '2026-12-29' },
  { id: 'fuel-ignore-gaps', date: '2026-11-06' },
  { id: 'fuel-deliveries-ahead', date: '2026-11-06' },
  { id: 'framework-security-update', date: '2026-10-16' },
  { id: 'fuel-sales-entry', date: '2026-10-16' },
  { id: 'fuel-morning-stock', date: '2026-10-01' },
  { id: 'fuel-margin', date: '2026-09-26' },
  { id: 'per-org-tools', date: '2026-09-26' },
  { id: 'signin-hardening', date: '2026-08-24' },
  { id: 'security-hardening', date: '2026-07-26' },
  { id: 'changelog-page', date: '2026-07-02' },
  { id: 'invite-no-verification', date: '2026-06-18' },
  { id: 'ai-panel', date: '2026-06-15' },
  { id: 'whats-new-panel', date: '2026-06-10' },
  { id: 'ai-formatting', date: '2026-06-10' },
  { id: 'loading-skeletons', date: '2026-06-10' },
  { id: 'friendly-errors', date: '2026-06-10' },
] as const

export const LATEST_CHANGELOG_ID = CHANGELOG_ENTRIES[0].id
