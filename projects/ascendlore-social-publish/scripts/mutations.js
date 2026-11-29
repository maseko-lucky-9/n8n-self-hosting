'use strict';
// One source edit per mutation, applied in memory by check-harness.js when
// ASCENDLORE_MUTATE=<id> is set. mutation-check.js runs publish-logic.check.js under each and
// requires it to go red in the named check(s): a check that stays green on broken logic is a
// defect. `from` must occur exactly once in `file` (the harness refuses otherwise).
// `catches` are prefixes of check names in publish-logic.check.js.
const SLOT = 'one due clip is picked per slot';
const SECOND = 'a second run in the same slot picks nothing';
const MIXED = 'TikTok posted + YouTube failed';
const CAP = '3 failed attempts stop the retries';
const AMBIG = 'an ambiguous attempt is alerted once';
const POSTED = 'a posted record stops a re-run';
const INDEP = 'platforms are independent';
const EXCL = 'overlapping runs cannot start the same attempt';
const DRY = 'dry run: nothing is recorded';
const TEXT = 'YouTube gets the manifest title';
const ISO = 'state isolation';
const CLIP = 'a symlinked clip is never uploaded';
const LOG = 'a symlinked results log is refused';

const PICK = 'pick-due-clip.jsCode.js';
const COMMON = 'common.jsCode.js';
const MARKER = 'if (!writeJsonExclusive(markerPath(due), { claimedAt: nowIso, execId, clip_key: clipKey })) {';

module.exports = [
  { id: 'slot-time-ignored', catches: [SLOT], edits: [{ file: PICK, from: 'hhmm(s) <= minuteOfDay && ', to: '' }] },
  { id: 'slot-marker-never-written', catches: [SECOND], edits: [{ file: PICK, from: MARKER, to: 'if (false) {' }] },
  { id: 'slot-race-ignored', catches: [SECOND], edits: [{ file: PICK, from: MARKER, to: 'writeJsonAtomic(markerPath(due), { claimedAt: nowIso, execId, clip_key: clipKey });\n        if (false) {' }] },
  { id: 'posted-platform-reattempted', catches: [MIXED], edits: [{ file: PICK, from: 'due: states[p].status === \'due\', attempt', to: 'due: true, attempt' }] },
  { id: 'archive-when-any-platform-done', catches: [MIXED], edits: [{ file: COMMON, from: 'const allResolved = (states) => PLATFORMS.every(', to: 'const allResolved = (states) => PLATFORMS.some(' }] },
  { id: 'attempt-cap-removed', catches: [CAP], edits: [{ file: COMMON, from: 'nums.length >= MAX_ATTEMPTS', to: 'nums.length >= 99' }] },
  { id: 'permanent-refusal-retried', catches: [CAP], edits: [{ file: COMMON, from: 'else if (data && data.permanent === true) permanent = true;', to: 'else if (false) permanent = true;' }] },
  { id: 'ambiguous-retried', catches: [AMBIG], edits: [{ file: COMMON, from: "if (outcome === 'ambiguous') return", to: "if (outcome === 'never') return" }] },
  { id: 'interrupted-never-ambiguous', catches: [AMBIG], edits: [{ file: COMMON, from: 'minutesBetween(nowMs, startedMs) > STALE_ATTEMPT_MIN', to: 'minutesBetween(nowMs, startedMs) > 1e9' }] },
  { id: 'ambiguous-alerted-every-run', catches: [AMBIG], edits: [{ file: PICK, from: '(a.interrupted || !a.data.alertedAt)', to: 'true' }] },
  { id: 'posted-record-ignored', catches: [POSTED], edits: [{ file: COMMON, from: "if (own.includes('posted.json')) return { ...base, status: 'posted' };", to: "if (false) return { ...base, status: 'posted' };" }] },
  {
    id: 'alert-failure-stops-the-run', catches: [INDEP],
    edits: [
      { file: COMMON, from: 'summary.alertError = String((e && e.message) || e).slice(0, 200);', to: 'throw e;' },
      { file: 'record-youtube.jsCode.js', from: "errors.push('Record YouTube: ' + String((e && e.message) || e).slice(0, 160));", to: 'throw e;' },
    ],
  },
  { id: 'attempt-not-exclusive', catches: [EXCL], edits: [{ file: COMMON, from: 'return writeJsonExclusive(recordFile(pick.jobDir, pick.filename, platform, `attempt-${attempt}`), {', to: 'return !writeJsonAtomic(recordFile(pick.jobDir, pick.filename, platform, `attempt-${attempt}`), {' }] },
  { id: 'dry-run-records-attempts', catches: [DRY], edits: [{ file: 'prepare-tiktok.jsCode.js', from: 'item.dryRun !== true && !claimAttempt(', to: '!claimAttempt(' }] },
  { id: 'youtube-title-not-from-manifest', catches: [TEXT], edits: [{ file: 'prepare-youtube.jsCode.js', from: 'yt_title: text.title', to: 'yt_title: item.filename' }] },
  { id: 'source-credit-dropped', catches: [TEXT], edits: [{ file: 'prepare-youtube.jsCode.js', from: '[body, credit].filter(Boolean)', to: '[body].filter(Boolean)' }] },
  { id: 'slot-dir-outside-the-account-root', catches: [ISO], edits: [{ file: COMMON, from: "const SLOT_DIR = path.join(DATA_ROOT, '.slots');", to: "const SLOT_DIR = path.join(DATA_ROOT, '..', 'reelsmith-inbox', '.slots');" }] },
  { id: 'state-dir-outside-the-account-root', catches: [ISO], edits: [{ file: COMMON, from: "const STATE_DIR = path.join(DATA_ROOT, '.state');", to: "const STATE_DIR = path.join(DATA_ROOT, '..', 'reelsmith-inbox', '.state');" }] },
  { id: 'clip-open-follows-symlinks', catches: [CLIP], edits: [{ file: COMMON, from: 'fs.constants.O_RDONLY | NOFOLLOW | fs.constants.O_NONBLOCK', to: 'fs.constants.O_RDONLY | fs.constants.O_NONBLOCK' }] },
  { id: 'clip-size-not-checked', catches: [CLIP], edits: [{ file: 'prepare-youtube.jsCode.js', from: 'if (clip.st.size !== it.sizeBytes || clip.buf.length !== it.sizeBytes) throw', to: 'if (false) throw' }] },
  {
    id: 'job-folder-containment-skipped', catches: [CLIP],
    edits: [
      { file: 'prepare-youtube.jsCode.js', from: 'if (!jobReal.startsWith(inboxReal + path.sep)) throw unsafe(', to: 'if (false) throw unsafe(' },
      { file: COMMON, from: "if (real !== root && !real.startsWith(root + path.sep)) throw new Error('outside", to: "if (false) throw new Error('outside" },
    ],
  },
  { id: 'results-log-follows-symlinks', catches: [LOG], edits: [{ file: COMMON, from: 'fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW, 0o644', to: 'fs.constants.O_APPEND | fs.constants.O_CREAT, 0o644' }] },
  {
    id: 'clip-size-compared-after-read', catches: [CLIP],
    edits: [{ file: COMMON, from: "if (expectSize !== undefined && st.size !== expectSize) throw Object.assign(new Error('size differs: ' + path.basename(file)), { sizeMismatch: true });", to: '' }],
  },
  {
    id: 'text-size-cap-removed', catches: [CLIP],
    edits: [{ file: COMMON, from: "if (st.size > maxBytes) throw Object.assign(new Error('too large: ' + path.basename(file)), { tooLarge: true });", to: '' }],
  },
];
