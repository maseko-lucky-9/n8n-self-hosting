// ---- shared prelude: build-workflow.js inlines this file at the top of every Code node
// (a line `// @include common.jsCode.js`). Canonical source: scripts/common.jsCode.js.
//
// Per-clip, per-platform state lives in STATE_DIR/clips/<job>/ (the PVC root, OUTSIDE the
// synced inbox: nothing in the synced folder can make a clip look started, posted, exhausted
// or due) as plain files, so a re-run can never double-post and each platform decides on its own:
//   <clip>.<platform>.attempt-<n>.json   written (O_EXCL) BEFORE the upload starts, rewritten
//                                        with the outcome after it. n is the attempt number.
//   <clip>.<platform>.posted.json        written AFTER the platform accepted the upload.
//   <clip>.<platform>.abandoned.json     written by hand: give this platform up for this clip.
//   An attempt record whose outcome is `deferred` is a refusal before anything reached the
//   platform (sidecar paused/busy/401/429/posting disabled): it keeps its attempt number (so a
//   stale run cannot reuse it) but does not count against the 3 attempts.
// STATE_DIR/youtube-posted/<sha256>.json is the YouTube ledger: reserved (`uploading`) with an
// exclusive create BEFORE an upload, finalised to `posted` with the video id after it. A clip whose
// bytes were already posted is never uploaded again, whatever its file name or job; a reservation
// nobody finalised is ambiguous, never free.
// A platform is, per clip: posted | abandoned | exhausted (3 attempts used, or a refusal that
// can never succeed) | ambiguous (an upload may be live: never retried by n8n) | inflight |
// wait (failed or deferred, waiting) | due.
//
// n8n 2.x Code-node sandbox: only fs/path/crypto may be required. No luxon here: SAST has no
// DST, and Intl is a V8 builtin.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TZ = 'Africa/Johannesburg';
// ONE volume is shared with reelsmith: the Syncthing PVC (syncthing-reelsmith-pvc), mounted by
// n8n at /data/reelsmith-inbox. Its root holds reelsmith's synced folder `reelsmith-inbox/`
// and its flat `.slots/`, `.state/`. Ascendlore adds exactly two siblings and touches nothing
// else: the synced folder `ascendlore-inbox/` (the sidecar's account inbox) and `.ascendlore/`,
// which holds all of its state. It never reads or writes reelsmith's folders or files.
const DATA_ROOT = '/data/reelsmith-inbox';                  // the PVC root (reelsmith's mount)
const INBOX = path.join(DATA_ROOT, 'ascendlore-inbox');     // Syncthing folder; the sidecar's account inbox
const OWN_ROOT = path.join(DATA_ROOT, '.ascendlore');       // all ascendlore state, outside the synced folder
const SLOT_DIR = path.join(OWN_ROOT, 'slots');
const STATE_DIR = path.join(OWN_ROOT, 'state');
const CLIPS_DIR = path.join(STATE_DIR, 'clips');                // per-clip platform records
const RESULTS_DIR = path.join(STATE_DIR, 'results');            // results.log.csv, one per job
const YT_LEDGER_DIR = path.join(STATE_DIR, 'youtube-posted');   // YouTube posted ledger, by sha256
const PLATFORMS = ['youtube', 'tiktok']; // run in this order; either one failing never stops the other
const LABEL = { tiktok: 'TikTok', youtube: 'YouTube' };
const MAX_ATTEMPTS = 3;         // per platform per clip (owner rule)
const RETRY_GAP_MIN = 60;       // a failed platform is retried this long after its last attempt
const STALE_ATTEMPT_MIN = 60;   // an attempt with no outcome after this was interrupted: ambiguous.
                                // Must stay above the workflow's executionTimeout (2400 s).
const MIN_BYTES = 1024;         // a clip of 1 KB or less is junk
const ESCALATE_AFTER_H = 48;    // a deferral streak this old is escalated (once a day) and the clip marked needs_you
const SYNC_MARKERS = ['.stfolder', '.stignore', '.stversions']; // a Syncthing folder rooted here
const MAX_CLIP_MB = 150;        // the whole file is read into memory for YouTube (untested at 150 MiB on the 1Gi runner)
const MAX_MANIFESTS_SCANNED = 100;   // per run, oldest first
const MAX_ROWS_PER_MANIFEST = 500;
const MAX_ROWS_PER_RUN = 5000;
const MAX_NAME_BYTES = 200;
const NAME_MAX = 255;
// A subset of the sidecar's file name rule, as reelsmith's Pick Due Clip.
const NAME_RE = /^(?!\.)[\p{L}\p{N}_. -]{1,251}\.mp4$/u;
const JOB_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESOLVED = ['posted', 'abandoned', 'exhausted'];
const ALERT_MAX_CHARS = 2000;
// Same columns and order as reelsmith's results.log.csv.
const HEADER = 'timestamp,filename,title,tiktok_post_id,tiktok_post_url,youtube_video_id,youtube_status,error,tiktok_status\n';
const helpers = this.helpers;
const execId = (typeof $execution !== 'undefined' && $execution && $execution.id) ? String($execution.id) : 'manual';
const nowMs = Date.now();
const nowIso = new Date(nowMs).toISOString();

const SAST_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});
function localParts(ms) { // -> {day: 'YYYY-MM-DD', minutes: minutes since midnight}, both SAST
  const p = {};
  for (const x of SAST_FMT.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}
const hhmm = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
const minutesBetween = (laterMs, earlierMs) => (laterMs - earlierMs) / 60000;

const safeCode = (v) => (typeof v === 'string' && /^[a-z0-9_]{1,40}$/.test(v) ? v : '');
const safeErrorId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : '');

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

// ---- file access inside the inbox -------------------------------------------------------
// The inbox is a synced folder: anything in it can be planted, including symlinks. So a file
// is never checked and then opened by path (a check-then-use race): it is opened once with
// O_NOFOLLOW (a symlink as the last component is refused) and every check runs on the open
// descriptor. O_NONBLOCK keeps a planted FIFO from hanging the open. Directories: the parent
// of one we create or use must resolve (realpath) inside the ascendlore area it belongs to
// (OWN_ROOT for state, INBOX for processed/); the PVC root is shared with reelsmith, so
// "inside the PVC root" is NOT enough. `fs` here is node's real
// fs module (the task runner returns it for the allowed builtin), so fs.constants is there.
const NOFOLLOW = fs.constants.O_NOFOLLOW;
if (typeof NOFOLLOW !== 'number') throw new Error('this platform has no O_NOFOLLOW; refusing to touch the inbox');
const SYMLINK_CODES = ['ELOOP', 'EMLINK']; // what an O_NOFOLLOW open of a symlink raises (Linux / BSD)

const realInside = (real, root) => real === root || real.startsWith(root + path.sep);
// `dir` must resolve inside `root` (both realpath'd).
function assertInside(dir, root) {
  const real = fs.realpathSync(dir);
  if (!realInside(real, fs.realpathSync(root))) throw new Error('outside ' + path.basename(root) + ': ' + path.basename(dir));
  return real;
}

// lstat the directory itself, and its parent must resolve inside `root` (never mkdir first and
// check after: that would already have created it elsewhere). `root` itself is created in the
// PVC root, whose realpath is DATA_ROOT's.
function ensureRealDir(p, root) {
  assertInside(path.dirname(p), p === root ? DATA_ROOT : root);
  try {
    fs.mkdirSync(p);
  } catch (e) {
    if (!e || e.code !== 'EEXIST') throw e;
  }
  const st = fs.lstatSync(p);
  if (!st.isDirectory()) throw new Error('not a real directory: ' + path.basename(p));
  assertInside(p, root);
}

// Every level from `root` (OWN_ROOT unless given) down to `dir`, each lstat'ed and each parent
// resolved inside the root. A path that is not under `root` is refused outright.
function ensureRealDirTree(dir, root = OWN_ROOT) {
  const rel = path.relative(root, dir);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('outside ' + path.basename(root) + ': ' + path.basename(dir));
  ensureRealDir(root, root);
  let cur = root;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    ensureRealDir(cur, root);
  }
}

// -> {buf, st} read through one O_NOFOLLOW descriptor, or null when the file is absent.
// Throws for a symlink or anything that is not a regular file (the message names no path).
// The size is fstat'ed BEFORE anything is allocated or read: over maxBytes (tooLarge), or not
// equal to expectSize when given (sizeMismatch), is refused unread; then exactly that many
// bytes are read into a buffer of that size (a file that shrank meanwhile is a sizeMismatch).
function readFileNoFollow(file, { expectSize, maxBytes = 8 * 1048576, mustBeUnder } = {}) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    if (e && SYMLINK_CODES.includes(e.code)) throw new Error('symlink refused: ' + path.basename(file));
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file: ' + path.basename(file));
    if (mustBeUnder) {
      // Where the descriptor really points (Linux: /proc/self/fd/<fd>; elsewhere there is no
      // /proc and the check is skipped, the O_NOFOLLOW open and the realpath check remain).
      let real = null;
      try {
        real = fs.readlinkSync('/proc/self/fd/' + fd);
      } catch (e) {
        real = null;
      }
      if (real !== null && !real.startsWith(mustBeUnder + path.sep)) throw Object.assign(new Error('opened file is outside the inbox'), { outside: true });
    }
    if (st.size > maxBytes) throw Object.assign(new Error('too large: ' + path.basename(file)), { tooLarge: true });
    if (expectSize !== undefined && st.size !== expectSize) throw Object.assign(new Error('size differs: ' + path.basename(file)), { sizeMismatch: true });
    const buf = Buffer.allocUnsafe(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    if (got !== buf.length) throw Object.assign(new Error('size differs: ' + path.basename(file)), { sizeMismatch: true });
    return { buf, st };
  } finally {
    fs.closeSync(fd);
  }
}

function readJson(file) { // -> {data|null, mtimeMs}; a half-written, absent or symlinked file reads as data null
  let r = null;
  try {
    r = readFileNoFollow(file);
  } catch (e) {
    const st = lstatOrNull(file);
    return { data: null, mtimeMs: st ? st.mtimeMs : null };
  }
  if (!r) return { data: null, mtimeMs: null };
  try {
    const data = JSON.parse(r.buf.toString('utf8'));
    return { data: data && typeof data === 'object' ? data : null, mtimeMs: r.st.mtimeMs };
  } catch (e) {
    return { data: null, mtimeMs: r.st.mtimeMs };
  }
}

// Create a new file (O_EXCL|O_NOFOLLOW), write through the descriptor. false: it already exists.
function writeNewFile(file, text) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o644);
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

// A fresh tmp file, then rename over the target (rename replaces a planted symlink at the
// target; it never writes through it).
function writeJsonAtomic(file, obj) {
  const dir = path.dirname(file);
  ensureRealDirTree(dir);
  const tmp = path.join(dir, `.tmp-${execId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)}-${nowMs}-${Math.random().toString(36).slice(2, 8)}`);
  if (!writeNewFile(tmp, JSON.stringify(obj, null, 2) + '\n')) throw new Error('temp file exists: ' + path.basename(tmp));
  fs.renameSync(tmp, file);
}

// O_EXCL create: true when this call created the file, false when it already existed.
function writeJsonExclusive(file, obj) {
  ensureRealDirTree(path.dirname(file));
  return writeNewFile(file, JSON.stringify(obj) + '\n');
}

// RFC 4180: quoted fields may hold commas, doubled quotes and newlines.
function parseCsv(text) {
  const records = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); records.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (quoted) throw new Error('unterminated quoted field');
  if (cell !== '' || row.length) { row.push(cell); records.push(row); }
  const nonBlank = records.filter((r) => !(r.length === 1 && r[0].trim() === ''));
  if (!nonBlank.length) throw new Error('empty manifest');
  const header = nonBlank[0].map((h) => h.trim());
  if (!header.includes('filename')) throw new Error('manifest has no filename column');
  const rows = nonBlank.slice(1).map((cells) => {
    const o = {};
    header.forEach((h, idx) => { o[h] = cells[idx] === undefined ? '' : cells[idx]; });
    return o;
  });
  return { header, rows };
}

// The sidecar's caption cleaning, as reelsmith's Pick Due Clip: "usable" means something is
// left after dropping URLs, non-BMP characters, invisibles, @ and #.
const BLANK_RE = /^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/u;
const BLANK_EDGES_RE = /^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu;
const trimBlank = (text) => String(text == null ? '' : text).replace(BLANK_EDGES_RE, '');
const URL_RE = /(?:https?:\/\/|www\.)[^\s\x1c-\x1f\x85]*/giu;
function captionUsable(text) {
  const body = String(text == null ? '' : text)
    .replace(URL_RE, ' ')
    .replace(/[\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f\u200d\ufe0e\ufe0f]/g, '')
    .replace(/[@#]/g, '');
  return !BLANK_RE.test(body);
}

// Manifest text is data, not markup: links (with a scheme, www., mailto:, or a bare domain with a
// path or a common TLD) and @mentions are removed.
const LINK_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)\S*/gi;
// Only TLDs that are not also common short words ("no.So", "ok.is" must survive a missing space).
const TLDS = 'com|net|org|io|co|ly|gg|tv|xyz|app|dev|link|info|biz|ai|gl|page|site|online|store|shop|club|ru|cn|za';
const BARE_DOMAIN_RE = new RegExp(`\\b(?:[a-z0-9-]+\\.)+(?:${TLDS})\\b(?:\\/\\S*)?|\\b(?:[a-z0-9-]+\\.)+[a-z]{2,}\\/\\S*`, 'gi');
function stripLinks(text) {
  return String(text == null ? '' : text)
    .replace(LINK_RE, ' ')
    .replace(BARE_DOMAIN_RE, ' ')
    .replace(/@[\p{L}\p{N}_.]*/gu, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ *\n */g, '\n');
}

// -> {title, caption} when the row can be posted to both platforms, else null.
// YouTube needs a title; TikTok a caption (the description, or the title when that is unusable).
function clipText(row) {
  const title = trimBlank(row.title);
  if (!title) return null;
  const caption = captionUsable(row.description) ? trimBlank(row.description) : title;
  return captionUsable(caption) ? { title, caption } : null;
}

// -> {kind: 'junk'|'missing'|'ready', ...}. Names are NFC; the on-disk name may be NFD (copied
// from macOS), so NFC is tried first, then NFD. junk.notice: a real clip that can never be
// posted as it is; it pins its manifest until a human acts.
function inspectClip(jobDir, rawName) {
  const name = String(rawName == null ? '' : rawName);
  if (!name.trim()) return { kind: 'junk', reason: 'empty filename' };
  const nfc = name.normalize('NFC');
  if (!nfc.endsWith('.mp4')) return { kind: 'junk', reason: 'not .mp4' };
  if (nfc !== path.basename(nfc) || nfc.startsWith('.') || /[\\/\0]/.test(nfc)) {
    return { kind: 'junk', reason: 'unsafe filename', notice: true };
  }
  if (Buffer.byteLength(nfc, 'utf8') > MAX_NAME_BYTES) return { kind: 'junk', reason: 'name over 200 bytes', notice: true };
  if (!NAME_RE.test(nfc)) return { kind: 'junk', reason: 'name the sidecar refuses', notice: true };
  let diskName = null;
  let st = null;
  for (const candidate of [...new Set([nfc, name.normalize('NFD'), name])]) {
    if (Buffer.byteLength(candidate, 'utf8') > NAME_MAX) continue;
    st = lstatOrNull(path.join(jobDir, candidate));
    if (st) { diskName = candidate; break; }
  }
  if (!st) return { kind: 'missing', nfc };
  if (!st.isFile()) return { kind: 'junk', reason: 'not a regular file', notice: true };
  if (st.size <= MIN_BYTES) return { kind: 'junk', reason: '1 KB or less' };
  if (st.size > MAX_CLIP_MB * 1048576) return { kind: 'junk', reason: `over ${MAX_CLIP_MB} MiB`, notice: true };
  return { kind: 'ready', nfc, diskName, size: st.size };
}

// ---- per-clip, per-platform state ------------------------------------------------------

const jobOf = (jobDir) => path.basename(jobDir);
const stateDirOf = (job) => {
  if (!JOB_RE.test(String(job))) throw new Error('bad job id');
  return path.join(CLIPS_DIR, job);
};
function claimNames(job) {
  const dir = stateDirOf(job);
  const st = lstatOrNull(dir);
  return st && st.isDirectory() ? fs.readdirSync(dir) : [];
}
const recordFile = (job, nfc, platform, kind) => path.join(stateDirOf(job), `${nfc}.${platform}.${kind}.json`);

const SHA_RE = /^[0-9a-f]{64}$/;
const ytLedgerFile = (sha) => path.join(YT_LEDGER_DIR, `${sha}.json`);
const ytLedgerEntry = (sha) => (SHA_RE.test(String(sha)) ? readJson(ytLedgerFile(sha)).data : null);
// Reserve a clip's bytes BEFORE the upload (exclusive create). true: ours. false: an entry exists.
const reserveYoutubeSha = (sha, pick, attempt) => writeJsonExclusive(ytLedgerFile(sha), {
  state: 'uploading', sha256: sha, clip_key: pick.clip_key, attempt, startedAt: nowIso, execId,
});
// A definite failure frees OUR reservation (same clip, same attempt); anything else stays.
function releaseYoutubeSha(sha, pick, attempt) {
  const entry = ytLedgerEntry(sha);
  if (entry && entry.state === 'uploading' && entry.clip_key === pick.clip_key && entry.attempt === attempt) {
    fs.rmSync(ytLedgerFile(sha), { force: true });
  }
}

// -> {status, attempts, next, lastMs, ambiguous: {file, data, interrupted} | null, deferred}
//   attempts: attempt files present; next: the attempt number a new attempt would take.
function platformState(names, job, nfc, platform) {
  const prefix = `${nfc}.${platform}.`;
  const own = names.filter((n) => n.startsWith(prefix)).map((n) => n.slice(prefix.length));
  const nums = own.map((r) => /^attempt-(\d{1,4})\.json$/.exec(r)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
  const base = { attempts: nums.length, next: (nums.length ? nums[nums.length - 1] : 0) + 1, lastMs: 0, ambiguous: null, deferred: null };
  if (own.includes('posted.json')) return { ...base, status: 'posted' };
  if (own.includes('abandoned.json')) return { ...base, status: 'abandoned' };
  let inflight = false;
  let permanent = false;
  let counted = 0;  // attempts that count against MAX_ATTEMPTS: everything but a deferral
  let tail = [];    // the deferrals since the last real attempt (a deferral streak)
  for (const n of nums) {
    const file = recordFile(job, nfc, platform, `attempt-${n}`);
    const { data, mtimeMs } = readJson(file);
    const startedMs = data && Date.parse(data.startedAt) ? Date.parse(data.startedAt) : mtimeMs;
    const decidedMs = data && Date.parse(data.decidedAt) ? Date.parse(data.decidedAt) : startedMs;
    base.lastMs = Math.max(base.lastMs, decidedMs || 0);
    const outcome = data ? data.outcome : undefined;
    if (outcome === 'ambiguous') return { ...base, status: 'ambiguous', ambiguous: { file, data, interrupted: false } };
    if (outcome === undefined || outcome === null) {
      if (startedMs !== null && minutesBetween(nowMs, startedMs) > STALE_ATTEMPT_MIN) {
        return { ...base, status: 'ambiguous', ambiguous: { file, data: data || {}, interrupted: true } };
      }
      inflight = true;
      counted += 1;
      tail = [];
    } else if (outcome === 'deferred') {
      tail.push({ n, file, data: data || {} });
    } else {
      counted += 1;
      tail = [];
      if (data && data.permanent === true) permanent = true;
    }
  }
  base.counted = counted;
  if (inflight) return { ...base, status: 'inflight' };
  if (permanent || counted >= MAX_ATTEMPTS) return { ...base, status: 'exhausted' };
  // A deferral (the platform refused before anything reached it) is not counted: it waits
  // RETRY_GAP_MIN, or until the platform said it would be back (paused_until), and never runs out.
  // Its attempt record stays, so its number can never be taken again by a stale run.
  const last = tail.length ? tail[tail.length - 1] : null;
  const untilMs = last && Date.parse(last.data.until) ? Date.parse(last.data.until) : 0;
  const readyAt = Math.max(nums.length ? base.lastMs + RETRY_GAP_MIN * 60000 : 0, untilMs);
  return {
    ...base,
    deferred: last ? {
      since: tail[0].data.since || tail[0].data.decidedAt || nowIso, count: tail.length, code: last.data.code,
      until: last.data.until, alertedAt: last.data.alertedAt, needsYou: last.data.needsYou === true, file: last.file, data: last.data,
    } : null,
    status: readyAt && nowMs < readyAt ? 'wait' : 'due',
  };
}

const statesOf = (names, job, nfc) => Object.fromEntries(PLATFORMS.map((p) => [p, platformState(names, job, nfc, p)]));
const allResolved = (states) => PLATFORMS.every((p) => RESOLVED.includes(states[p].status));

// Write the attempt record BEFORE the upload. false: another run holds this attempt number.
function claimAttempt(platform, pick, attempt) {
  return writeJsonExclusive(recordFile(pick.job, pick.filename, platform, `attempt-${attempt}`), {
    n: attempt, startedAt: nowIso, execId, clip_key: pick.clip_key,
  });
}

// ---- archive: a manifest moves to processed/ once every row is done on both platforms -------

// A row is done when it is junk that was never meant to post (empty name, not .mp4, 1 KB or
// less), or both platforms are posted/abandoned/exhausted. Missing clips (Syncthing still
// copying), clips reported as never postable, an ambiguous or still-open platform keep it.
function rowResolved(jobDir, names, row) {
  const raw = String(row.filename == null ? '' : row.filename);
  const clip = inspectClip(jobDir, raw);
  if (clip.kind === 'junk') return !clip.notice;
  if (clip.kind === 'missing') return false;
  if (!clipText(row)) return false;
  return allResolved(statesOf(names, jobOf(jobDir), clip.nfc));
}

function archiveIfDone(jobDir, manifestPath) { // -> destination path, or null when not done
  if (!manifestPath || path.dirname(manifestPath) !== jobDir) return null;
  const st = lstatOrNull(manifestPath);
  if (!st || !st.isFile()) return null;
  const manifest = readFileNoFollow(manifestPath);
  if (!manifest) return null;
  const { rows } = parseCsv(manifest.buf.toString('utf8'));
  const names = claimNames(jobOf(jobDir));
  const done = rows.every((r) => {
    try {
      return rowResolved(jobDir, names, r);
    } catch (e) {
      return false; // a row that cannot be checked keeps the manifest
    }
  });
  if (!done) return null;
  const processed = path.join(jobDir, 'processed');
  ensureRealDir(processed, INBOX);
  const dest = path.join(processed, `manifest-${nowIso.replace(/[:.]/g, '-')}.csv`);
  fs.renameSync(manifestPath, dest);
  return dest;
}

// ---- Telegram ---------------------------------------------------------------------------

// Reuses the reelsmith Telegram secret: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID come from the
// pod environment (helm values-live.yaml extraEnv, secret reelsmith-telegram).
async function sendAlert(text) {
  const token = $env.TELEGRAM_BOT_TOKEN;
  const chatId = $env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) throw new Error('alert not sent, TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID unset');
  try {
    await helpers.httpRequest({
      method: 'POST',
      url: `https://api.telegram.org/bot${token}/sendMessage`,
      json: true,
      timeout: 10000,
      body: { chat_id: chatId, text: text.slice(0, ALERT_MAX_CHARS), disable_web_page_preview: true },
    });
  } catch (e) {
    // Never echo e.message: it can carry the request URL, and with it the bot token.
    const why = safeCode(String((e && (e.code || e.httpCode)) || '').toLowerCase()) || 'send_failed';
    throw new Error('Telegram alert failed (' + why + ')');
  }
}

// Fixed strings + code + the validated file name and a hex sha only: never a caption or sidecar
// output. A YouTube resolution must touch the ledger entry too, or the same bytes could be
// uploaded again (or stay blocked): posted -> write the entry as posted; retry -> delete it.
function ambiguousText(platform, clipKey, filename, attempt, sha) {
  const dir = path.join(CLIPS_DIR, clipKey.split('/')[0]);
  const rec = (kind) => `${dir}/${filename}.${platform}.${kind}.json`;
  const ledger = platform === 'youtube' && SHA_RE.test(String(sha)) ? ytLedgerFile(sha) : '';
  return `Ascendlore ${LABEL[platform]}: upload outcome unknown (attempt ${attempt}). It may be live, so n8n will NOT retry it.`
    + `\nfile: ${filename}\nCheck the ${LABEL[platform]} channel by hand, then in the n8n worker pod:`
    + `\n- it is live: create ${rec('posted')}` + (ledger ? ` AND ${ledger} = {"state":"posted","videoId":"<id>"}` : '')
    + `\n- it is not live, retry: delete ${rec('attempt-' + attempt)}` + (ledger ? ` AND ${ledger}` : '')
    + `\n- give up: create ${rec('abandoned')} (leave the ledger entry: the bytes stay blocked)`
    + (platform === 'tiktok' ? `\nAlso resolve the sidecar ledger first: make ledger-resolve ACCOUNT=ascendlore KEY='${clipKey}' OUTCOME=posted|not_posted` : '');
}

// Alert for an ambiguous attempt, then stamp alertedAt so it is told once. Throws when the
// send fails (alertedAt stays unset, so the next Pick Due Clip run tells it again).
async function alertAmbiguous(platform, clipKey, filename, file, data) {
  await sendAlert(ambiguousText(platform, clipKey, filename, data.n || '', data.sha256));
  writeJsonAtomic(file, { ...data, alertedAt: nowIso });
}

// ---- settle one attempt: the outcome, the result row, the alert -------------------------

function csvEscape(v) {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// results.log.csv lives under the PVC root (STATE_DIR/results/<job>.log.csv), not in the
// synced job folder.
function appendResultRow(job, cells) {
  if (!JOB_RE.test(String(job))) throw new Error('bad job id');
  ensureRealDirTree(RESULTS_DIR);
  const logPath = path.join(RESULTS_DIR, `${job}.log.csv`);
  writeNewFile(logPath, HEADER); // false when it exists: the header is written once
  // One descriptor: O_NOFOLLOW refuses a symlinked log, fstat confirms a regular file, and
  // the row goes through that same descriptor.
  const fd = fs.openSync(logPath, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW, 0o644);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('results log is not a regular file');
    fs.writeSync(fd, cells.map(csvEscape).join(',') + '\n');
  } finally {
    fs.closeSync(fd);
  }
}

// A deferral streak keeps ONE attempt record: the newest. Older deferred records (lower numbers, which
// nothing can claim again because the next number is always the highest + 1) are removed, so an
// hourly retry for days does not pile up files. The streak's start travels in the newest record.
function pruneOlderDeferrals(job, filename, platform, keep) {
  const prefix = `${filename}.${platform}.attempt-`;
  for (const name of claimNames(job)) {
    const m = name.startsWith(prefix) ? /^(\d{1,4})\.json$/.exec(name.slice(prefix.length)) : null;
    if (!m || Number(m[1]) >= keep) continue;
    const file = recordFile(job, filename, platform, `attempt-${m[1]}`);
    const data = readJson(file).data;
    if (data && data.outcome === 'deferred') fs.rmSync(file, { force: true });
  }
}

// outcome: {kind: 'posted'|'failed'|'ambiguous'|'deferred', code, permanent?, videoId?, sha256?, until?}
//   deferred: the platform refused before anything reached it. The attempt record is KEPT (outcome
//   `deferred`, so its number stays taken) but does not count against the 3 attempts; it is retried
//   after RETRY_GAP_MIN or `until`, with one alert per deferral streak (Pick Due Clip escalates a
//   streak older than 48 h).
// Order of writes: the YouTube ledger entry (reserved -> posted, or released after a definite
// failure), then the per-clip posted record (what stops a re-run, so it must land even if everything
// after it fails), then the attempt outcome. A failed Telegram send is returned, never thrown: the
// other platform still has to run (Finalize fails the execution at the very end). A results-log
// problem is returned as logError, not thrown, for the same reason.
// -> {platform, kind, status, code, alerted, alertError, logError}
async function settle(platform, pick, attempt, outcome) {
  const job = pick.job;
  const attemptFile = recordFile(job, pick.filename, platform, `attempt-${attempt}`);
  const code = outcome.code || outcome.kind;
  const prior = readJson(attemptFile).data || { n: attempt, startedAt: nowIso, execId, clip_key: pick.clip_key };
  let streak = null;
  if (outcome.kind === 'deferred') {
    // The streak this deferral continues: judged without the attempt being settled.
    const others = claimNames(job).filter((n) => n !== path.basename(attemptFile));
    streak = platformState(others, job, pick.filename, platform).deferred;
  }
  if (outcome.kind === 'posted') {
    if (platform === 'youtube' && SHA_RE.test(String(outcome.sha256))) {
      writeJsonAtomic(ytLedgerFile(outcome.sha256), {
        state: 'posted', sha256: outcome.sha256, clip_key: pick.clip_key, videoId: outcome.videoId || '', postedAt: nowIso,
      });
    }
    writeJsonExclusive(recordFile(job, pick.filename, platform, 'posted'), {
      postedAt: nowIso, attempt, execId, clip_key: pick.clip_key, code, ...(outcome.videoId ? { videoId: outcome.videoId } : {}),
    });
  } else if (outcome.kind === 'failed' && platform === 'youtube' && SHA_RE.test(String(outcome.sha256))) {
    releaseYoutubeSha(outcome.sha256, pick, attempt);
  }
  const decided = {
    ...prior, outcome: outcome.kind, code, decidedAt: nowIso, execId,
    ...(outcome.permanent ? { permanent: true } : {}),
    ...(outcome.videoId ? { videoId: outcome.videoId } : {}),
    ...(platform === 'youtube' && SHA_RE.test(String(outcome.sha256)) ? { sha256: outcome.sha256 } : {}),
    ...(outcome.kind === 'deferred' ? {
      since: streak ? streak.since : nowIso,
      ...(outcome.until ? { until: outcome.until } : {}),
      ...(streak && streak.alertedAt ? { alertedAt: streak.alertedAt } : {}),
      ...(streak && streak.needsYou ? { needsYou: true } : {}),
    } : {}),
  };
  writeJsonAtomic(attemptFile, decided);
  if (outcome.kind === 'deferred') pruneOlderDeferrals(job, pick.filename, platform, attempt);
  const state = platformState(claimNames(job), job, pick.filename, platform);
  let logError = '';
  try {
    appendResultRow(job, [
      nowIso, pick.filename, pick.title,
      '', '',
      platform === 'youtube' ? (outcome.videoId || '') : '',
      platform === 'youtube' ? outcome.kind : '',
      outcome.kind === 'posted' ? '' : code,
      platform === 'tiktok' ? outcome.kind : '',
    ]);
  } catch (e) {
    logError = 'results log: ' + String((e && (e.code || e.message)) || e).slice(0, 80);
  }
  const summary = { platform, kind: outcome.kind, status: state.status, code, attempt, alerted: false, alertError: '', logError };
  const line = `\nfile: ${pick.filename}\ncode: ${code}`;
  try {
    if (outcome.kind === 'ambiguous') {
      await alertAmbiguous(platform, pick.clip_key, pick.filename, attemptFile, decided);
      summary.alerted = true;
    } else if (outcome.kind === 'failed') {
      let text;
      if (code === 'unknown_account') {
        text = `Ascendlore ${LABEL[platform]}: the sidecar does not know the account "ascendlore" (422 unknown_account). Add it to accounts.yaml in tiktok-sidecar. Nothing was uploaded and this clip will not be retried.`;
      } else if (code === 'bad_source_url') {
        text = `Ascendlore ${LABEL[platform]}: the clip was refused for ${LABEL[platform]} and will not be retried: the manifest's source_url is not an https link on youtube.com, www.youtube.com, m.youtube.com or youtu.be. Fix the link in the manifest (a new export) or leave it. The other platform is unaffected.`;
      } else if (state.status === 'exhausted') {
        text = `Ascendlore ${LABEL[platform]}: failed for good after ${state.counted} attempt(s); no more retries. The other platform is unaffected.`;
      } else {
        text = `Ascendlore ${LABEL[platform]}: attempt ${attempt} of ${MAX_ATTEMPTS} failed; it is retried in about ${RETRY_GAP_MIN} min.`;
      }
      await sendAlert(text + line);
      summary.alerted = true;
    } else if (outcome.kind === 'deferred' && !(streak && streak.alertedAt)) {
      await sendAlert(`Ascendlore ${LABEL[platform]}: not taken (nothing reached ${LABEL[platform]}). That is not counted as an attempt; it is retried hourly${outcome.until ? ', not before ' + outcome.until : ''}. No more messages about this clip until it posts or fails (a streak over ${ESCALATE_AFTER_H} h is escalated once a day).${line}`);
      writeJsonAtomic(attemptFile, { ...decided, alertedAt: nowIso });
      summary.alerted = true;
    }
  } catch (e) {
    summary.alertError = String((e && e.message) || e).slice(0, 200);
  }
  return summary;
}

// Problems settle() carried instead of throwing, for the Record nodes to put on the item.
const settleErrors = (r) => [r.alertError && `${r.platform} alert: ${r.alertError}`, r.logError && `${r.platform} ${r.logError}`].filter(Boolean);
