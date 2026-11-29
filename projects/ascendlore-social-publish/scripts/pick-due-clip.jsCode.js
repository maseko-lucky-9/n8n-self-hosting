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
const SKIPPED_FILE = path.join(STATE_DIR, 'skipped-folders.json'); // inbox folders already reported
const MAX_SKIPPED_REMEMBERED = 200;
const INDEX_FILE = path.join(STATE_DIR, 'manifest-index.json');    // which manifests had unsettled clips
const ESCALATION_FILE = path.join(STATE_DIR, 'deferral-escalations.json'); // one 48 h alert a day per platform

const { day: today, minutes: minuteOfDay } = localParts(nowMs);

// A Syncthing folder rooted over the state directory (or the volume root) would sync our state
// (and could be overwritten from the Mac): refuse to run at all, with one alert a day.
{
  const found = SYNC_MARKERS.flatMap((m) => [[DATA_ROOT, 'the volume root'], [OWN_ROOT, '.ascendlore']]
    .map(([dir, where]) => ({ file: path.join(dir, m), name: m, where }))).filter((x) => lstatOrNull(x.file));
  if (found.length) {
    const list = found.map((x) => `${x.name} in ${x.where}`).join(', ');
    if (!DRY_RUN) {
      try {
        if (writeJsonExclusive(path.join(OWN_ROOT, `syncthing-marker-${today}.json`), { at: nowIso, found: list })) {
          await sendAlert(`Ascendlore: refusing to run. A Syncthing marker was found (${list}), so a Syncthing folder seems to be rooted over the volume root or the state directory; posting state could sync or be overwritten. Nothing was posted. Fix the folder paths (the synced folder must be only ascendlore-inbox).`);
        }
      } catch (e) {
        throw new Error('Pick Due Clip: refusing to run, Syncthing marker(s) found: ' + list + '; the alert failed: ' + String((e && e.message) || e).slice(0, 80));
      }
    }
    throw new Error('Pick Due Clip: refusing to run, Syncthing marker(s) found: ' + list);
  }
}

// Folders (or symlinks) in the inbox that cannot be jobs: reported once each on Telegram, so a
// misnamed export is not silently never posted. Dot names (Syncthing's own) are ignored.
const skippedFolders = [];
function listJobs() {
  const st = lstatOrNull(INBOX);
  if (!st || !st.isDirectory()) throw new Error('Pick Due Clip: inbox missing or not a directory: ' + INBOX);
  const jobs = [];
  for (const n of fs.readdirSync(INBOX).sort()) {
    const dir = path.join(INBOX, n);
    const dst = lstatOrNull(dir);
    if (!JOB_RE.test(n)) {
      if (!n.startsWith('.') && dst && (dst.isDirectory() || dst.isSymbolicLink())) skippedFolders.push(n);
      continue;
    }
    if (dst && dst.isDirectory()) jobs.push({ job: n, dir });
    else if (dst && dst.isSymbolicLink()) skippedFolders.push(n);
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
const byAge = (a, b) => (a.mtimeMs - b.mtimeMs) || (a.job < b.job ? -1 : a.job > b.job ? 1 : 0);
manifests.sort(byAge);
// Work per run is bounded. When there are more manifests than the cap, those with unsettled clips
// (or never scanned, or changed since) are read first, so manifests that are stuck for good cannot
// starve new ones; the chosen ones are then read oldest first. The index remembers, per job, the
// manifest's mtime and whether anything in it was still open when it was last read.
const indexJobs = (() => {
  const data = readJson(INDEX_FILE).data;
  return data && typeof data.jobs === 'object' && data.jobs ? data.jobs : {};
})();
const rankOf = (m) => {
  const e = indexJobs[m.job];
  return !e || typeof e !== 'object' || e.mtimeMs !== m.mtimeMs ? 0 : e.unsettled ? 1 : 2;
};
const scanned = (manifests.length > MAX_MANIFESTS_SCANNED
  ? [...manifests].sort((a, b) => (rankOf(a) - rankOf(b)) || byAge(a, b)).slice(0, MAX_MANIFESTS_SCANNED)
  : manifests.slice()).sort(byAge);
const unsettledJobs = new Set();

const errors = [];   // unexpected: unreadable manifest, a row that threw
const notices = [];  // clips that can never be posted as they are
const pickErrors = []; // an alert that could not be sent: reported by Finalize, never blocks posting
const candidates = [];
const ambiguousToHandle = [];
if (manifests.length > scanned.length) notices.push(`scan cap: ${manifests.length - scanned.length} manifest(s) not read this run (limit ${MAX_MANIFESTS_SCANNED})`);
let rowsLeft = MAX_ROWS_PER_RUN;
for (const m of scanned) {
  let parsed;
  try {
    const manifest = readFileNoFollow(m.manifestPath); // one O_NOFOLLOW descriptor; a symlink is refused
    if (!manifest) continue;
    parsed = parseCsv(manifest.buf.toString('utf8'));
  } catch (e) {
    errors.push(m.job + ': ' + String((e && e.message) || e).slice(0, 120));
    unsettledJobs.add(m.job);
    continue;
  }
  const names = claimNames(m.job);
  const rows = parsed.rows.slice(0, Math.min(MAX_ROWS_PER_MANIFEST, rowsLeft));
  rowsLeft -= rows.length;
  if (rows.length < parsed.rows.length) {
    notices.push(`${m.job}: scan cap: ${parsed.rows.length - rows.length} row(s) not read this run`);
    unsettledJobs.add(m.job);
  }
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex];
    const where = `${m.job} row ${rowIndex + 1}`;
    let clip;
    try {
      clip = inspectClip(m.jobDir, row.filename);
    } catch (e) {
      errors.push(`${where}: ${(e && e.code) || 'error'}`);
      continue;
    }
    if (clip.kind === 'junk' && clip.notice) notices.push(`${where}: ${clip.reason}`);
    if (clip.kind === 'missing') unsettledJobs.add(m.job); // Syncthing may still be copying it
    if (clip.kind !== 'ready') continue;
    const text = clipText(row);
    if (!text) {
      notices.push(`${where}: no usable title/caption`);
      continue;
    }
    const states = statesOf(names, m.job, clip.nfc);
    if (PLATFORMS.some((p) => ['due', 'wait', 'inflight'].includes(states[p].status))) unsettledJobs.add(m.job);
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
        appendResultRow(m.job, [nowIso, clip.nfc, '', '', '', '', platform === 'youtube' ? 'ambiguous' : '', 'interrupted', platform === 'tiktok' ? 'ambiguous' : '']);
      }
      await alertAmbiguous(platform, `${m.job}/${clip.nfc}`, clip.nfc, a.file, data);
    } catch (e) {
      pickErrors.push(`ambiguous ${platform} ${m.job}: ${String((e && e.message) || e).slice(0, 120)}`);
    }
  }
  // Re-read what the marking changed, so an interrupted attempt is never picked below.
  for (const c of candidates) c.states = statesOf(claimNames(c.m.job), c.m.job, c.clip.nfc);
}

// A deferral streak (the platform refused before anything reached it) older than 48 h: the clip is
// marked needs_you (it still does not use attempts and is still retried hourly) and the owner gets a
// second, clearly worded alert, once a day per platform.
if (!DRY_RUN) {
  const stale = {};
  for (const c of candidates) {
    for (const p of PLATFORMS) {
      const d = c.states[p].deferred;
      if (d && minutesBetween(nowMs, Date.parse(d.since)) > ESCALATE_AFTER_H * 60) (stale[p] = stale[p] || []).push({ c, d });
    }
  }
  const done = readJson(ESCALATION_FILE).data;
  const todays = done && done.day === today && Array.isArray(done.platforms) ? done.platforms : [];
  for (const p of Object.keys(stale)) {
    try {
      const list = stale[p];
      for (const { c, d } of list) {
        if (d.needsYou) continue;
        writeJsonAtomic(d.file, { ...d.data, needsYou: true, needsYouAt: nowIso });
        notices.push(`${c.m.job}/${c.clip.nfc}: ${p} refused for over ${ESCALATE_AFTER_H} h (${d.code}); needs you`);
      }
      if (todays.includes(p)) continue;
      const oldest = list.reduce((a, b) => (Date.parse(b.d.since) < Date.parse(a.d.since) ? b : a));
      await sendAlert(`Ascendlore ${LABEL[p]}: ${LABEL[p]} has been refused for ${ESCALATE_AFTER_H}h: ${oldest.d.code}; ${list.length} clip(s) waiting. Nothing reached ${LABEL[p]}; the clips keep being retried hourly and do not use up attempts. Check the sidecar (paused, session, POSTING_ENABLED). This message repeats once a day while it lasts.`);
      todays.push(p);
      writeJsonAtomic(ESCALATION_FILE, { day: today, platforms: todays });
    } catch (e) {
      pickErrors.push(`deferral escalation ${p}: ${String((e && e.message) || e).slice(0, 120)}`);
    }
  }
}

// Remember which manifests still had open clips (see the scan cap above).
if (!DRY_RUN) {
  try {
    const next = {};
    for (const m of manifests) {
      const read = scanned.includes(m);
      const prev = indexJobs[m.job];
      next[m.job] = read ? { mtimeMs: m.mtimeMs, unsettled: unsettledJobs.has(m.job) } : (prev && typeof prev === 'object' ? prev : { mtimeMs: m.mtimeMs, unsettled: true });
    }
    if (JSON.stringify(next) !== JSON.stringify(indexJobs)) writeJsonAtomic(INDEX_FILE, { updatedAt: nowIso, jobs: next });
  } catch (e) {
    errors.push('manifest index: ' + ((e && e.code) || 'error'));
  }
}

// Inbox folders that cannot be jobs: one Telegram notice per name, ever.
if (!DRY_RUN && skippedFolders.length) {
  try {
    const known = readJson(SKIPPED_FILE).data;
    const seen = Array.isArray(known && known.names) ? known.names.filter((x) => typeof x === 'string') : [];
    const fresh = skippedFolders.filter((n) => !seen.includes(n));
    if (fresh.length) {
      const shown = fresh.slice(0, 10).map((n) => `"${n.replace(/[^\p{L}\p{N}_. -]/gu, '?').slice(0, 60)}"`);
      await sendAlert(`Ascendlore: ${fresh.length} inbox folder(s) are skipped, so nothing in them is ever posted: ${shown.join(', ')}. A job folder name may only use letters, digits, _ and - (64 characters at most) and must not be a symlink.`);
      writeJsonAtomic(SKIPPED_FILE, { updatedAt: nowIso, names: [...seen, ...fresh].slice(-MAX_SKIPPED_REMEMBERED) });
    }
  } catch (e) {
    pickErrors.push('skipped folders: ' + String((e && e.message) || e).slice(0, 120));
  }
}

// 2. Archive finished manifests.
if (!DRY_RUN) {
  for (const m of scanned) {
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

const started = (c) => PLATFORMS.some((p) => c.states[p].attempts > 0 || c.states[p].deferred || ['posted', 'abandoned'].includes(c.states[p].status));
const dueOf = (c) => PLATFORMS.filter((p) => c.states[p].status === 'due');

// 3. Retry, then 4. new.
// Oldest first: the oldest deferral streak (or last failed attempt) goes first, so when a sidecar
// that was refusing recovers, clips go out one per run (this node returns at most one clip), in the
// order they have waited; the sidecar's daily cap stays the hard limit.
const ageOf = (c) => Math.min(...dueOf(c).map((p) => {
  const st = c.states[p];
  return st.deferred ? Date.parse(st.deferred.since) : (st.lastMs || Infinity);
}));
const retryable = open.filter((c) => started(c) && dueOf(c).length > 0);
retryable.sort((a, b) => { const x = ageOf(a); const y = ageOf(b); return x === y ? 0 : (x < y ? -1 : 1); });
let chosen = retryable[0];
let retry = Boolean(chosen);
let slot = null;
if (!chosen) {
  chosen = open.find((c) => !started(c) && dueOf(c).length === PLATFORMS.length);
  if (chosen && !DRY_RUN) {
    if (minuteOfDay >= hhmm(LAST_CALL)) chosen = undefined;
    else {
      ensureRealDirTree(SLOT_DIR);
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
    job: m.job,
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
