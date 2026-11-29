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
const ISO = 'isolation on the shared volume';
const CLIP = 'a symlinked clip is never uploaded';
const LOG = 'a symlinked results log is refused';
const SYNCED = 'state lives outside the synced folder';
const LEDGER = 'a clip whose bytes were already posted';
const YTERR = 'an unrecognised YouTube error';
const NEVER = 'sidecar answers that can never succeed';
const DEFER = 'refusals that never reached TikTok';
const MAYBE = 'an answer that may have posted';
const DUP = '409 duplicate means';
const WINDOW = 'new clips start from 18:00';
const THROW = 'one platform throwing a real error';
const TTCLAIM = 'overlapping runs cannot start the same TikTok attempt';
const TEXTSAN = 'manifest text is stripped';
const PROC = 'the opened clip must really be under the inbox';
const CAPS = 'a run reads at most';
const SKIPPED = 'an inbox folder the picker skips';
const DEPLOY = 'deploy-workflow.sh --live refuses';
const CONTRACT = 'workflow contract';
const REC_TT = 'record-tiktok.jsCode.js';
const REC_YT = 'record-youtube.jsCode.js';
const PREP_YT = 'prepare-youtube.jsCode.js';
const BUILD = 'build-workflow.js';
const drop = (file, from) => ({ file, from, to: '' });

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
  { id: 'slots-in-reelsmiths-flat-dir', catches: [ISO], edits: [{ file: COMMON, from: "const SLOT_DIR = path.join(OWN_ROOT, 'slots');", to: "const SLOT_DIR = path.join(DATA_ROOT, '.slots');" }] },
  { id: 'state-in-reelsmiths-flat-dir', catches: [ISO], edits: [{ file: COMMON, from: "const STATE_DIR = path.join(OWN_ROOT, 'state');", to: "const STATE_DIR = path.join(DATA_ROOT, '.state');" }] },
  {
    id: 'state-in-reelsmiths-dir-and-no-containment', catches: [ISO],
    edits: [
      { file: COMMON, from: "const STATE_DIR = path.join(OWN_ROOT, 'state');", to: "const STATE_DIR = path.join(DATA_ROOT, '.state');" },
      { file: COMMON, from: "if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('outside ' + path.basename(root) + ': ' + path.basename(dir));", to: '' },
      { file: COMMON, from: "  ensureRealDir(root, root);\n", to: '' },
    ],
  },
  { id: 'clip-containment-against-the-pvc-root', catches: [CLIP], edits: [{ file: PREP_YT, from: 'const inboxReal = fs.realpathSync(INBOX);', to: 'const inboxReal = fs.realpathSync(DATA_ROOT);' }] },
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
  { id: 'state-read-from-synced-folder', catches: [SYNCED], edits: [{ file: COMMON, from: 'return path.join(CLIPS_DIR, job);', to: "return path.join(INBOX, job, '.claims');" }] },
  { id: 'results-log-in-the-job-folder', catches: [SYNCED], edits: [{ file: COMMON, from: 'const logPath = path.join(RESULTS_DIR, `${job}.log.csv`);', to: "const logPath = path.join(INBOX, job, 'results.log.csv');" }] },
  { id: 'youtube-ledger-ignored', catches: [LEDGER], edits: [{ file: PREP_YT, from: 'const seen = ytLedgerHit(sha256);', to: 'const seen = null;' }] },
  { id: 'youtube-ledger-never-written', catches: [LEDGER], edits: [{ file: COMMON, from: "if (platform === 'youtube' && SHA_RE.test(String(outcome.sha256))) {", to: 'if (false) {' }] },
  { id: 'youtube-unrecognised-error-retried', catches: [YTERR], edits: [{ file: REC_YT, from: "return { kind: 'ambiguous', code: 'unrecognised_error' };", to: "return { kind: 'failed', code: 'unrecognised_error' };" }] },
  { id: 'tiktok-400-mapping-removed', catches: [NEVER], edits: [drop(REC_TT, "if (status === 400) return { kind: 'failed', code: 'bad_input', permanent: true };")] },
  { id: 'tiktok-413-mapping-removed', catches: [NEVER], edits: [drop(REC_TT, "if (status === 413) return { kind: 'failed', code: 'too_large', permanent: true };")] },
  { id: 'tiktok-422-mapping-removed', catches: [NEVER], edits: [drop(REC_TT, "if (status === 422) return { kind: 'failed', code: code || 'rejected', permanent: true };")] },
  { id: 'tiktok-401-mapping-removed', catches: [DEFER], edits: [drop(REC_TT, "if (status === 401) return { kind: 'deferred', code: 'auth_invalid' };")] },
  { id: 'tiktok-429-mapping-removed', catches: [DEFER], edits: [drop(REC_TT, "if (status === 429) return { kind: 'deferred', code: 'daily_cap' };")] },
  { id: 'tiktok-503-mapping-removed', catches: [DEFER], edits: [drop(REC_TT, "if (status === 503) return { kind: 'deferred', code: code || 'unavailable', until: pausedUntil(body) };")] },
  { id: 'tiktok-signature-failed-mapping-removed', catches: [DEFER], edits: [drop(REC_TT, "if (status === 502 && code === 'signature_failed') return { kind: 'deferred', code };")] },
  { id: 'tiktok-409-duplicate-is-failed', catches: [DUP], edits: [{ file: REC_TT, from: "? { kind: 'posted', code: 'duplicate' } :", to: "? { kind: 'failed', code: 'duplicate' } :" }] },
  { id: 'tiktok-unknown-status-is-failed', catches: [MAYBE], edits: [{ file: REC_TT, from: "return { kind: 'ambiguous', code: 'http_' + (Number.isFinite(status) ? status : 'unknown') };", to: "return { kind: 'failed', code: 'http_' + (Number.isFinite(status) ? status : 'unknown') };" }] },
  { id: 'tiktok-transport-timeout-mapping-removed', catches: [MAYBE], edits: [drop(REC_TT, "if (code === 'ECONNABORTED' || /timeout of \\d+ms exceeded/i.test(message)) return { kind: 'ambiguous', code: 'timeout' };")] },
  { id: 'posting-disabled-left-without-outcome', catches: [DEFER], edits: [{ file: REC_TT, from: "const settled = outcome.kind === 'dry_run' ? { kind: 'deferred', code: outcome.code } : outcome;", to: 'const settled = outcome;' }] },
  { id: 'paused-until-ignored', catches: [DEFER], edits: [{ file: COMMON, from: 'deferredMs ? deferredMs + gap : 0, untilMs);', to: 'deferredMs ? deferredMs + gap : 0);' }] },
  { id: 'deferral-counted-as-attempt', catches: [DEFER], edits: [drop(COMMON, 'fs.rmSync(attemptFile, { force: true });')] },
  { id: 'deferral-alerted-every-hour', catches: [DEFER], edits: [{ file: COMMON, from: "} else if (outcome.kind === 'deferred' && !(prevDeferred && prevDeferred.alertedAt)) {", to: "} else if (outcome.kind === 'deferred') {" }] },
  { id: 'unknown-account-text-dropped', catches: [NEVER], edits: [{ file: COMMON, from: "if (code === 'unknown_account') {", to: 'if (false) {' }] },
  { id: 'ledger-resolve-account-dropped', catches: [MAYBE], edits: [{ file: COMMON, from: 'make ledger-resolve ACCOUNT=ascendlore KEY=', to: 'make ledger-resolve KEY=' }] },
  { id: 'tiktok-attempt-claim-removed', catches: [TTCLAIM], edits: [{ file: 'prepare-tiktok.jsCode.js', from: "item.dryRun !== true && !claimAttempt('tiktok', item, item.tiktok.attempt)", to: 'false' }] },
  { id: 'last-call-later', catches: [WINDOW], edits: [{ file: PICK, from: "const LAST_CALL = '21:00';", to: "const LAST_CALL = '23:59';" }] },
  { id: 'last-call-earlier', catches: [WINDOW], edits: [{ file: PICK, from: "const LAST_CALL = '21:00';", to: "const LAST_CALL = '20:00';" }] },
  { id: 'youtube-node-stops-the-run-on-error', catches: [THROW], edits: [{ file: BUILD, from: "and a later run retries.',\n      continueOnFail: true,", to: "and a later run retries.',\n      continueOnFail: false," }] },
  { id: 'sidecar-node-stops-the-run-on-error', catches: [THROW], edits: [{ file: BUILD, from: "and a later run retries; the sidecar ledger refuses duplicates.',\n      continueOnFail: true,", to: "and a later run retries; the sidecar ledger refuses duplicates.',\n      continueOnFail: false," }] },
  { id: 'youtube-text-keeps-links', catches: [TEXTSAN], edits: [drop(PREP_YT, ".replace(/(?:[a-z][a-z0-9+.-]*:\\/\\/|www\\.|mailto:)\\S*/gi, ' ')")] },
  { id: 'youtube-text-keeps-mentions', catches: [TEXTSAN], edits: [drop(PREP_YT, ".replace(/@[\\p{L}\\p{N}_.]*/gu, ' ')")] },
  { id: 'source-credit-accepts-http', catches: [TEXTSAN], edits: [{ file: PREP_YT, from: '/^https:\\/\\/[^\\s<>]+$/i', to: '/^https?:\\/\\/[^\\s<>]+$/i' }] },
  { id: 'descriptor-real-path-unchecked', catches: [PROC], edits: [drop(COMMON, "if (real !== null && !real.startsWith(mustBeUnder + path.sep)) throw Object.assign(new Error('opened file is outside the inbox'), { outside: true });")] },
  { id: 'manifest-scan-uncapped', catches: [CAPS], edits: [{ file: PICK, from: 'const scanned = manifests.slice(0, MAX_MANIFESTS_SCANNED);', to: 'const scanned = manifests.slice();' }] },
  { id: 'row-scan-uncapped-per-manifest', catches: [CAPS], edits: [{ file: PICK, from: 'const rows = parsed.rows.slice(0, Math.min(MAX_ROWS_PER_MANIFEST, rowsLeft));', to: 'const rows = parsed.rows.slice(0, rowsLeft);' }] },
  { id: 'row-scan-uncapped-per-run', catches: [CAPS], edits: [drop(PICK, 'rowsLeft -= rows.length;')] },
  { id: 'skipped-folders-silent', catches: [SKIPPED], edits: [{ file: PICK, from: 'const fresh = skippedFolders.filter((n) => !seen.includes(n));', to: 'const fresh = [];' }] },
  { id: 'skipped-folders-reported-every-run', catches: [SKIPPED], edits: [drop(PICK, 'writeJsonAtomic(SKIPPED_FILE, { updatedAt: nowIso, names: [...seen, ...fresh].slice(-MAX_SKIPPED_REMEMBERED) });')] },
  { id: 'deploy-live-goes-ahead-unbound', catches: [DEPLOY], edits: [drop('deploy-workflow.sh', "if (mode === 'live' && unbound.length) process.exit(3);")] },
  { id: 'successful-runs-keep-their-data', catches: [CONTRACT], edits: [{ file: BUILD, from: "saveDataSuccessExecution: 'none',", to: "saveDataSuccessExecution: 'all'," }] },
  { id: 'clip-cap-back-to-200', catches: [CONTRACT], edits: [{ file: COMMON, from: 'const MAX_CLIP_MB = 150;', to: 'const MAX_CLIP_MB = 200;' }] },
];
