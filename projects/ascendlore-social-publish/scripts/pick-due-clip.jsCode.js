// Pick Due Clip: chooses AT MOST ONE clip per execution and says which platforms are due.
// Canonical source: scripts/pick-due-clip.jsCode.js; the workflow JSON is generated from it
// (scripts/build-workflow.js, which inlines scripts/common.jsCode.js).
//
// Order of work:
//   1. Interrupted attempts (an attempt record with no outcome after STALE_ATTEMPT_MIN) become
//      ambiguous and are alerted once. They are never retried by n8n.
//   2. A manifest whose rows are all done on both platforms is archived (also done by Finalize).
//   3. RETRY: a clip that was started earlier and still has a platform due (failed, retry gap
//      over, under 3 attempts) is picked again for that platform only. No slot is needed, and
//      it never takes a new clip's slot, so a failing platform cannot slow the other one down.
//   4. NEW: otherwise, once a day (SLOTS, first run at or after the slot time, before LAST_CALL)
//      the oldest clip nobody has attempted is picked for both platforms.
// Returning [] stops the run.
// @include common.jsCode.js

const DRY_RUN = true; // deploy-workflow.sh --live flips this in memory, never in git
const SLOTS = ['18:00'];   // one post a day to start. Slot markers are named by position
                           // (.slots/<day>-<i>.json): appending a slot is safe,
                           // reordering or retiming one is not.
const LAST_CALL = '21:00'; // no catch-up at or after this time
const TIMEOUT_BASE_S = 240;   // sidecar: timeout_s = 240 + ceil(1.5 * size_MiB)
const TIMEOUT_PER_MIB_S = 1.5;
const HTTP_MARGIN_S = 60;
const MAX_TIMEOUT_MS = 780000; // the TikTok upload alone must stay far below executionTimeout (2400 s)
const NOTICES_FILE = path.join(STATE_DIR, 'notices.json'); // details for a human

const { day: today, minutes: minuteOfDay } = localParts(nowMs);

function listJobs() {
  const st = lstatOrNull(INBOX);
  if (!st || !st.isDirectory()) throw new Error('Pick Due Clip: inbox missing or not a directory: ' + INBOX);
  const jobs = [];
  for (const n of fs.readdirSync(INBOX).sort()) {
    if (!JOB_RE.test(n)) continue;
    const dir = path.join(INBOX, n);
    const dst = lstatOrNull(dir);
    if (dst && dst.isDirectory()) jobs.push({ job: n, dir });
  }
  return jobs;
}

function hashtagsField(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '[]';
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) return JSON.stringify(parsed.map(String));
  } catch (e) {
    // not JSON: Contract v1 also accepts whitespace/comma separated tags
  }
  return s.startsWith('[') ? '[]' : s;
}

// 1-3. Scan every manifest, oldest first (FIFO), rows in file order.
const manifests = [];
for (const { job, dir } of listJobs()) {
  const manifestPath = path.join(dir, 'manifest.csv');
  const st = lstatOrNull(manifestPath);
  if (st && st.isFile()) manifests.push({ job, jobDir: dir, manifestPath, mtimeMs: st.mtimeMs });
}
manifests.sort((a, b) => (a.mtimeMs - b.mtimeMs) || (a.job < b.job ? -1 : a.job > b.job ? 1 : 0));

const errors = [];   // unexpected: unreadable manifest, a row that threw
const notices = [];  // clips that can never be posted as they are
const pickErrors = []; // an alert that could not be sent: reported by Finalize, never blocks posting
const candidates = [];
const ambiguousToHandle = [];
for (const m of manifests) {
  let parsed;
  try {
    const manifest = readFileNoFollow(m.manifestPath); // one O_NOFOLLOW descriptor; a symlink is refused
    if (!manifest) continue;
    parsed = parseCsv(manifest.buf.toString('utf8'));
  } catch (e) {
    errors.push(m.job + ': ' + String((e && e.message) || e).slice(0, 120));
    continue;
  }
  const names = claimNames(m.jobDir);
  for (let rowIndex = 0; rowIndex < parsed.rows.length; rowIndex++) {
    const row = parsed.rows[rowIndex];
    const where = `${m.job} row ${rowIndex + 1}`;
    let clip;
    try {
      clip = inspectClip(m.jobDir, row.filename);
    } catch (e) {
      errors.push(`${where}: ${(e && e.code) || 'error'}`);
      continue;
    }
    if (clip.kind === 'junk' && clip.notice) notices.push(`${where}: ${clip.reason}`);
    if (clip.kind !== 'ready') continue;
    const text = clipText(row);
    if (!text) {
      notices.push(`${where}: no usable title/caption`);
      continue;
    }
    const states = statesOf(names, m.jobDir, clip.nfc);
    for (const p of PLATFORMS) {
      const a = states[p].ambiguous;
      if (a && (a.interrupted || !a.data.alertedAt)) ambiguousToHandle.push({ platform: p, m, clip, a });
    }
    candidates.push({ m, rowIndex, row, clip, text, states });
  }
}

// 1. Ambiguous attempts: mark an interrupted one, then tell the owner once.
if (!DRY_RUN) {
  for (const { platform, m, clip, a } of ambiguousToHandle) {
    try {
      const n = a.data.n || Number((/attempt-(\d+)\.json$/.exec(a.file) || [])[1]) || 0;
      let data = { ...a.data, n };
      if (a.interrupted) {
        data = { ...data, outcome: 'ambiguous', code: 'interrupted', decidedAt: nowIso };
        writeJsonAtomic(a.file, data);
        appendResultRow(m.jobDir, [nowIso, clip.nfc, '', '', '', '', platform === 'youtube' ? 'ambiguous' : '', 'interrupted', platform === 'tiktok' ? 'ambiguous' : '']);
      }
      await alertAmbiguous(platform, `${m.job}/${clip.nfc}`, clip.nfc, a.file, data);
    } catch (e) {
      pickErrors.push(`ambiguous ${platform} ${m.job}: ${String((e && e.message) || e).slice(0, 120)}`);
    }
  }
  // Re-read what the marking changed, so an interrupted attempt is never picked below.
  for (const c of candidates) c.states = statesOf(claimNames(c.m.jobDir), c.m.jobDir, c.clip.nfc);
}

// 2. Archive finished manifests.
if (!DRY_RUN) {
  for (const m of manifests) {
    try {
      archiveIfDone(m.jobDir, m.manifestPath);
    } catch (e) {
      errors.push(`${m.job}: archive ${(e && e.code) || 'error'}`);
    }
  }
}
const open = candidates.filter((c) => lstatOrNull(c.m.manifestPath));

if (notices.length || lstatOrNull(NOTICES_FILE)) {
  try {
    writeJsonAtomic(NOTICES_FILE, { updatedAt: nowIso, notices });
  } catch (e) {
    errors.push('notices file: ' + ((e && e.code) || 'error'));
  }
}

const started = (c) => PLATFORMS.some((p) => c.states[p].attempts > 0 || ['posted', 'abandoned'].includes(c.states[p].status));
const dueOf = (c) => PLATFORMS.filter((p) => c.states[p].status === 'due');

// 3. Retry, then 4. new.
let chosen = open.find((c) => started(c) && dueOf(c).length > 0);
let retry = Boolean(chosen);
let slot = null;
if (!chosen) {
  chosen = open.find((c) => !started(c) && dueOf(c).length === PLATFORMS.length);
  if (chosen && !DRY_RUN) {
    if (minuteOfDay >= hhmm(LAST_CALL)) chosen = undefined;
    else {
      ensureRealDir(SLOT_DIR);
      const markerPath = (i) => path.join(SLOT_DIR, `${today}-${i}.json`);
      const due = SLOTS.findIndex((s, i) => hhmm(s) <= minuteOfDay && !lstatOrNull(markerPath(i)));
      if (due < 0) chosen = undefined;
      else {
        // The marker is the slot's lock: of two overlapping runs only one creates it.
        const clipKey = `${chosen.m.job}/${chosen.clip.nfc}`;
        if (!writeJsonExclusive(markerPath(due), { claimedAt: nowIso, execId, clip_key: clipKey })) {
          chosen = undefined;
        } else {
          slot = { date: today, index: due, marker: markerPath(due) };
        }
      }
    }
  }
}

if (!chosen) {
  if (errors.length || pickErrors.length) {
    throw new Error('Pick Due Clip: ' + [...errors, ...pickErrors].join('; '));
  }
  return [];
}

const { m, rowIndex, row, clip, text, states } = chosen;
const timeoutMs = (TIMEOUT_BASE_S + Math.ceil(TIMEOUT_PER_MIB_S * clip.size / 1048576) + HTTP_MARGIN_S) * 1000;
if (timeoutMs > MAX_TIMEOUT_MS) {
  throw new Error(`Pick Due Clip: timeout ${timeoutMs} ms exceeds ${MAX_TIMEOUT_MS} ms; lower MAX_CLIP_MB`);
}
const platformFlags = Object.fromEntries(PLATFORMS.map((p) => [p, { due: states[p].status === 'due', attempt: states[p].next }]));

return [{
  json: {
    clip_key: `${m.job}/${clip.nfc}`,
    filename: clip.nfc,
    diskName: clip.diskName,
    jobDir: m.jobDir,
    manifestPath: m.manifestPath,
    rowIndex,
    sizeBytes: clip.size,
    title: text.title,
    caption: text.caption,
    description: trimBlank(row.description),
    hashtags: hashtagsField(row.hashtags),
    source_url: trimBlank(row.source_url),
    // Passed to the sidecar's provenance fields as the manifest has them (empty when absent).
    clip_source: trimBlank(row.source),
    segment_origin: trimBlank(row.segment_origin),
    dryRun: DRY_RUN,
    retry,
    slot: slot ? { date: slot.date, index: slot.index } : null,
    timeoutMs,
    youtube: platformFlags.youtube,
    tiktok: platformFlags.tiktok,
    pickedAt: nowIso,
    manifestIssues: errors.length + notices.length,
    pickErrors,
    results: {},
    errors: [],
  },
}];
