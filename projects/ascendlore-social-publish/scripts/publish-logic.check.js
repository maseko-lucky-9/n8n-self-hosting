#!/usr/bin/env node
'use strict';
// Falsifiable checks for the Ascendlore Social Publish workflow: slot gate, claim/record
// logic, per-platform retries, ambiguity, independence, isolation, and the workflow contract.
// The Code nodes run the way n8n runs them, against temp copies of the PVC layout, and the
// built workflow's connections are walked (check-harness.js). Plain node, no dependencies.
//   node publish-logic.check.js    -> exit 0 on pass, 1 on any failure
//   node mutation-check.js         -> proves each check below goes red when its logic is broken
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const h = require('./check-harness');
const { render, WORKFLOW_FILE, WORKFLOW_NAME, SIDECAR_UPLOAD_URL } = require('./build-workflow');

const s = h.suite('ascendlore publish logic');
const D1 = '2026-11-30'; // a Monday
const D2 = '2026-12-01';
const at = (day, hm) => `${day}T${hm}:00${h.SAST}`;
const run = (root, now, opts) => h.runWorkflow(root, now, opts);

// A failure that provably happened before anything was sent (Google answered 403 quota): retried.
const ytFails = () => ({ error: 'The request cannot be completed because you have exceeded your quota. (403)' });
const ytTimesOut = () => ({ error: 'timeout of 600000ms exceeded' });
const ttFails = () => ({ statusCode: 503, body: { code: 'unavailable' } });
const clips = (...names) => names.map((filename) => ({ filename }));
const claimsOf = (root, job) => h.claimsOf(root, job);
const manifestOf = (root, job) => path.join(h.inboxOf(root), job, 'manifest.csv');
const processedOf = (root, job) => h.listDir(path.join(h.inboxOf(root), job, 'processed'));
const attemptOf = (root, job, clip, platform, n) => h.readJson(h.stateFile(root, job, `${clip}.${platform}.attempt-${n}.json`));

// Counts the bytes-reading calls made on any descriptor opened for a file with this name.
function readSpy(name) {
  const reads = { n: 0 };
  const fds = new Map();
  const fsImpl = Object.create(fs);
  fsImpl.openSync = (p, ...a) => { const fd = fs.openSync(p, ...a); if (path.basename(String(p)) === name) fds.set(fd, p); return fd; };
  fsImpl.closeSync = (fd) => { fds.delete(fd); return fs.closeSync(fd); }; // fd numbers are reused
  fsImpl.readSync = (fd, ...a) => { if (fds.has(fd)) reads.n++; return fs.readSync(fd, ...a); };
  fsImpl.readFileSync = (p, ...a) => { if (fds.has(p) || (typeof p === 'string' && path.basename(p) === name)) reads.n++; return fs.readFileSync(p, ...a); };
  return { fsImpl, reads };
}

s.check('one due clip is picked per slot: nothing before the slot, one clip at 18:00, the next one tomorrow', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('01.mp4', '02.mp4', '03.mp4') });
  const early = await run(root, at(D1, '17:45'));
  assert.deepEqual(early.path, ['Pick Due Clip']);
  assert.deepEqual(h.slotsOf(root), []);
  assert.deepEqual(claimsOf(root, 'jobA'), []);
  const first = await run(root, at(D1, '18:00'));
  assert.equal(first.error, null);
  assert.deepEqual(first.calls.youtube.map((c) => c.clip), ['jobA/01.mp4']);
  assert.deepEqual(first.calls.tiktok.map((c) => c.clip_path), ['jobA/01.mp4']);
  assert.deepEqual(h.slotsOf(root), [`${D1}-0.json`]);
  assert.deepEqual(claimsOf(root, 'jobA'), [
    '01.mp4.tiktok.attempt-1.json', '01.mp4.tiktok.posted.json', '01.mp4.youtube.attempt-1.json', '01.mp4.youtube.posted.json']);
  assert.ok(h.exists(manifestOf(root, 'jobA')), 'two clips are still open: the manifest stays');
  const next = await run(root, at(D2, '18:00'));
  assert.deepEqual(next.calls.youtube.map((c) => c.clip), ['jobA/02.mp4']);
  assert.deepEqual(h.slotsOf(root), [`${D1}-0.json`, `${D2}-0.json`]);
});

s.check('a second run in the same slot picks nothing, whether the first run posted or failed, and a lost slot race stands down', async () => {
  const posted = h.makeRoot();
  h.addJob(posted, 'jobA', { rows: clips('01.mp4', '02.mp4') });
  await run(posted, at(D1, '18:00'));
  for (const t of ['18:15', '18:30', '20:45']) {
    const again = await run(posted, at(D1, t));
    assert.deepEqual(again.path, ['Pick Due Clip'], t);
    assert.equal(again.calls.youtube.length + again.calls.tiktok.length, 0, t);
  }
  const failed = h.makeRoot();
  h.addJob(failed, 'jobA', { rows: clips('01.mp4', '02.mp4') });
  await run(failed, at(D1, '18:00'), { stubs: { youtube: ytFails, tiktok: ttFails } });
  const retryTooSoon = await run(failed, at(D1, '18:15'));
  assert.deepEqual(retryTooSoon.path, ['Pick Due Clip'], 'retry gap not over, and the slot is used: no new clip either');
  assert.equal(claimsOf(failed, 'jobA').some((n) => n.startsWith('02.mp4')), false);
  // Another overlapping run creates the slot marker first: this run must stand down.
  const raced = h.makeRoot();
  h.addJob(raced, 'jobA', { rows: clips('01.mp4') });
  const fsImpl = Object.create(fs);
  fsImpl.openSync = (p, flags, mode) => {
    if (String(p).includes(`${path.sep}.ascendlore${path.sep}slots${path.sep}`) && (flags & fs.constants.O_EXCL)) fs.writeFileSync(p, 'other run');
    return fs.openSync(p, flags, mode);
  };
  const lost = await run(raced, at(D1, '18:00'), { fsImpl });
  assert.equal(lost.error, null, 'a clean stand-down, not a crash');
  assert.deepEqual(lost.path, ['Pick Due Clip']);
  assert.equal(lost.calls.youtube.length + lost.calls.tiktok.length, 0);
  assert.deepEqual(claimsOf(raced, 'jobA'), []);
});

s.check('TikTok posted + YouTube failed: clip stays unarchived, only YouTube is retried, then it archives', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const first = await run(root, at(D1, '18:00'), { stubs: { youtube: ytFails } });
  assert.equal(first.error, null);
  assert.equal(first.calls.youtube.length, 1);
  assert.equal(first.calls.tiktok.length, 1);
  assert.ok(h.exists(manifestOf(root, 'jobA')), 'not archived');
  assert.deepEqual(processedOf(root, 'jobA'), []);
  assert.ok(claimsOf(root, 'jobA').includes('only.mp4.tiktok.posted.json'));
  assert.equal(claimsOf(root, 'jobA').includes('only.mp4.youtube.posted.json'), false);
  assert.equal(attemptOf(root, 'jobA', 'only.mp4', 'youtube', 1).outcome, 'failed');
  assert.equal(first.alerts.length, 1);
  assert.match(first.alerts[0], /YouTube: attempt 1 of 3 failed/);
  const tooSoon = await run(root, at(D1, '18:30'));
  assert.deepEqual(tooSoon.path, ['Pick Due Clip'], 'retry gap');
  const retry = await run(root, at(D1, '19:00'));
  assert.equal(retry.error, null);
  assert.equal(retry.items[0].json.retry, true);
  assert.equal(retry.calls.youtube.length, 1, 'YouTube retried');
  assert.equal(retry.calls.tiktok.length, 0, 'TikTok is not touched again');
  assert.equal(claimsOf(root, 'jobA').filter((n) => n.startsWith('only.mp4.tiktok.')).length, 2, 'TikTok has its one attempt and its posted record, nothing new');
  assert.ok(claimsOf(root, 'jobA').includes('only.mp4.youtube.posted.json'));
  assert.equal(h.exists(manifestOf(root, 'jobA')), false, 'both posted: archived');
  assert.equal(processedOf(root, 'jobA').length, 1);
});

s.check('3 failed attempts stop the retries; the clip archives once the other platform is posted', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const stubs = { youtube: ytFails };
  const seen = [];
  for (const t of ['18:00', '19:00', '20:00']) seen.push(await run(root, at(D1, t), { stubs }));
  assert.deepEqual(seen.map((r) => r.calls.youtube.length), [1, 1, 1]);
  assert.match(seen[2].alerts[0], /failed for good after 3 attempt/);
  assert.equal(claimsOf(root, 'jobA').filter((n) => n.startsWith('only.mp4.youtube.attempt-')).length, 3);
  for (const [day, t] of [[D1, '22:00'], [D2, '12:00'], [D2, '18:00'], ['2026-12-05', '18:00']]) {
    const later = await run(root, at(day, t), { stubs });
    assert.equal(later.calls.youtube.length, 0, `${day} ${t}`);
  }
  assert.equal(h.exists(manifestOf(root, 'jobA')), false, 'TikTok posted + YouTube exhausted: archived');
  // With another clip waiting, the exhausted platform no longer holds anything up.
  const two = h.makeRoot();
  h.addJob(two, 'jobA', { rows: clips('a.mp4', 'b.mp4') });
  for (const t of ['18:00', '19:00', '20:00']) await run(two, at(D1, t), { stubs });
  const nextDay = await run(two, at(D2, '18:00'), { stubs });
  assert.deepEqual(nextDay.calls.youtube.map((c) => c.clip), ['jobA/b.mp4']);
  assert.equal(claimsOf(two, 'jobA').filter((n) => n.startsWith('a.mp4.youtube.attempt-')).length, 3);
  // A refusal that can never succeed (TikTok 400) ends the platform at once.
  const bad = h.makeRoot();
  h.addJob(bad, 'jobA', { rows: clips('only.mp4') });
  await run(bad, at(D1, '18:00'), { stubs: { tiktok: () => ({ statusCode: 400, body: { code: 'bad_input' } }) } });
  const after = await run(bad, at(D1, '19:00'));
  assert.equal(after.calls.tiktok.length, 0, 'no retry of a permanent refusal');
});

s.check('an ambiguous attempt is alerted once and never retried (explicit outcome and interrupted upload)', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('one.mp4', 'two.mp4') });
  const first = await run(root, at(D1, '18:00'), { stubs: { youtube: ytTimesOut } });
  assert.equal(attemptOf(root, 'jobA', 'one.mp4', 'youtube', 1).outcome, 'ambiguous');
  assert.equal(first.alerts.length, 1);
  assert.match(first.alerts[0], /outcome unknown/);
  assert.match(first.alerts[0], /will NOT retry/);
  assert.match(first.alerts[0], /one\.mp4\.youtube\.posted\.json/);
  assert.ok(claimsOf(root, 'jobA').includes('one.mp4.tiktok.posted.json'), 'TikTok is unaffected');
  for (const [day, t] of [[D1, '19:00'], [D1, '23:00'], [D2, '12:00']]) {
    const later = await run(root, at(day, t));
    assert.equal(later.calls.youtube.length, 0, `${day} ${t}: not retried`);
    assert.equal(later.alerts.length, 0, 'told once');
  }
  assert.ok(h.exists(manifestOf(root, 'jobA')), 'an ambiguous platform is not resolved: the manifest stays');
  const nextClip = await run(root, at(D2, '18:00'));
  assert.deepEqual(nextClip.calls.youtube.map((c) => c.clip), ['jobA/two.mp4'], 'the next clip still posts');
  assert.equal(claimsOf(root, 'jobA').filter((n) => n.startsWith('one.mp4.youtube.attempt-')).length, 1);

  // Interrupted: the execution dies inside the YouTube upload, leaving an attempt with no outcome.
  const cut = h.makeRoot();
  h.addJob(cut, 'jobA', { rows: clips('one.mp4') });
  const died = await run(cut, at(D1, '18:00'), { stubs: { youtube: () => { throw Object.assign(new Error('worker killed'), { kill: true }); } } });
  assert.match(died.error.message, /worker killed/);
  assert.equal(attemptOf(cut, 'jobA', 'one.mp4', 'youtube', 1).outcome, undefined);
  const soon = await run(cut, at(D1, '18:30'));
  assert.equal(soon.calls.youtube.length, 0, 'still in flight: not retried');
  assert.equal(soon.calls.tiktok.length, 1, 'TikTok, which never ran, goes on its own');
  assert.equal(soon.alerts.length, 0, 'an attempt in flight is not ambiguous yet');
  const stale = await run(cut, at(D1, '19:30'));
  assert.equal(stale.calls.youtube.length, 0);
  assert.equal(attemptOf(cut, 'jobA', 'one.mp4', 'youtube', 1).outcome, 'ambiguous');
  assert.equal(attemptOf(cut, 'jobA', 'one.mp4', 'youtube', 1).code, 'interrupted');
  assert.equal(stale.alerts.length, 1);
  assert.match(stale.alerts[0], /will NOT retry/);
  for (const [day, t] of [[D1, '20:00'], [D2, '18:00'], ['2026-12-04', '18:00']]) {
    const later = await run(cut, at(day, t));
    assert.equal(later.calls.youtube.length, 0, `${day} ${t}`);
    assert.equal(later.alerts.length, 0, 'told once');
  }
  assert.ok(h.exists(manifestOf(cut, 'jobA')));
});

s.check('a posted record stops a re-run: no second upload for a platform that is posted', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  fs.mkdirSync(path.join(h.ownState(root), 'clips', 'jobA'), { recursive: true });
  fs.writeFileSync(h.stateFile(root, 'jobA', 'only.mp4.youtube.posted.json'), '{}\n');
  const r = await run(root, at(D1, '18:00'));
  assert.equal(r.calls.youtube.length, 0, 'YouTube already posted');
  assert.equal(r.calls.tiktok.length, 1);
  const again = await run(root, at(D2, '18:00'));
  assert.equal(again.calls.youtube.length + again.calls.tiktok.length, 0);
});

s.check('platforms are independent: TikTok failing never blocks YouTube, and a dead Telegram never blocks either', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const first = await run(root, at(D1, '18:00'), { stubs: { tiktok: ttFails } });
  assert.equal(first.error, null);
  assert.ok(claimsOf(root, 'jobA').includes('only.mp4.youtube.posted.json'));
  assert.equal(claimsOf(root, 'jobA').includes('only.mp4.tiktok.posted.json'), false);
  const retry = await run(root, at(D1, '19:00'));
  assert.equal(retry.calls.tiktok.length, 1);
  assert.equal(retry.calls.youtube.length, 0, 'only TikTok retried');
  // Telegram down while YouTube fails: TikTok still posts; the run fails loudly at the very end.
  const down = h.makeRoot();
  h.addJob(down, 'jobA', { rows: clips('only.mp4') });
  const r = await run(down, at(D1, '18:00'), { stubs: { youtube: ytFails }, telegramFails: true });
  assert.equal(r.calls.tiktok.length, 1, 'TikTok ran after the YouTube alert failed');
  assert.ok(claimsOf(down, 'jobA').includes('only.mp4.tiktok.posted.json'));
  assert.match(String(r.error && r.error.message), /Ascendlore publish: .*youtube alert/);
  assert.doesNotMatch(String(r.error.message), /SECRET|token/);
});

s.check('overlapping runs cannot start the same attempt (O_EXCL attempt record)', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const pick = await h.runNode(h.loadNode('pick-due-clip.jsCode.js', { root, live: true }), { now: at(D1, '18:00') });
  const prepare = (execId) => h.runNode(h.loadNode('prepare-youtube.jsCode.js', { root, live: true }), {
    input: pick, now: at(D1, '18:00'), execId,
    helpers: { prepareBinaryData: async () => ({}) },
  });
  const a = await prepare('run-a');
  const b = await prepare('run-b');
  assert.equal(a[0].json.ytRun, true);
  assert.equal(b[0].json.ytRun, false, 'the second run lost the attempt');
  assert.equal(attemptOf(root, 'jobA', 'only.mp4', 'youtube', 1).execId, 'run-a');
});

s.check('dry run: nothing is recorded, YouTube is skipped, the sidecar is asked for a dry run', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const r = await run(root, at(D1, '03:00'), { live: false });
  assert.equal(r.error, null);
  assert.equal(r.calls.youtube.length, 0);
  assert.equal(r.calls.tiktok.length, 1);
  assert.equal(r.calls.tiktok[0].dryRun, true);
  assert.equal(h.exists(path.join(root, '.ascendlore')), false, 'a dry run writes no state');
  assert.deepEqual(claimsOf(root, 'jobA'), []);
  assert.equal(h.exists(path.join(h.inboxOf(root), 'jobA', 'results.log.csv')), false);
  assert.ok(h.exists(manifestOf(root, 'jobA')));
  const pickSrc = fs.readFileSync(path.join(__dirname, 'pick-due-clip.jsCode.js'), 'utf8');
  assert.equal(pickSrc.split('const DRY_RUN = true;').length, 2, 'committed default is a dry run, switch appears once');
});

s.check('YouTube gets the manifest title and description plus the source_url credit; TikTok the caption and hashtags', async () => {
  const root = h.makeRoot();
  const long = 'T'.repeat(120);
  h.addJob(root, 'jobA', { rows: [
    { filename: 'a.mp4', title: `<b>${long}</b>`, description: 'About the clip', source_url: 'https://www.youtube.com/watch?v=1' },
    { filename: 'b.mp4', title: 'Plain', description: 'No credit', source_url: '' },
  ] });
  const first = await run(root, at(D1, '18:00'));
  const [yt] = first.calls.youtube;
  assert.equal(yt.title.length, 100);
  assert.ok(!/[<>]/.test(yt.title));
  assert.equal(yt.description, 'About the clip\n\nSource: https://www.youtube.com/watch?v=1');
  assert.equal(first.calls.tiktok[0].caption, 'About the clip');
  assert.equal(first.calls.tiktok[0].hashtags, '["#a","#b"]');
  const second = await run(root, at(D2, '18:00'));
  assert.equal(second.calls.youtube[0].title, 'Plain');
  assert.equal(second.calls.youtube[0].description, 'No credit');
});

s.check('manifest columns are the fixed 13 and every one parses', async () => {
  assert.deepEqual(h.MANIFEST_HEADER, ['filename', 'title', 'duration_seconds', 'file_size_mb', 'description', 'hashtags',
    'export_path', 'thumbnail_path', 'job_id', 'broll_credits', 'source', 'segment_origin', 'source_url']);
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: [{ filename: 'a.mp4', source: 'podcast', segment_origin: 'speaker' }] });
  const r = await run(root, at(D1, '18:00'), { live: false });
  assert.equal(r.calls.tiktok[0].clip_source, 'podcast');
  assert.equal(r.calls.tiktok[0].segment_origin, 'speaker');
});

s.check('a symlinked clip is never uploaded: refused at pick, and refused at read when swapped after the pick', async () => {
  const secretOf = (root) => {
    const f = path.join(path.dirname(root), 'secret.mp4');
    fs.writeFileSync(f, 'S'.repeat(4096));
    return f;
  };
  const clipOf = (root) => path.join(h.inboxOf(root), 'jobA', 'only.mp4');
  const pickAndPrepare = async (root, swap, fsImpl) => {
    const pick = await h.runNode(h.loadNode('pick-due-clip.jsCode.js', { root, live: true }), { now: at(D1, '18:00') });
    swap();
    const seen = [];
    const out = await h.runNode(h.loadNode('prepare-youtube.jsCode.js', { root, live: true }), {
      input: pick, now: at(D1, '18:00'),
      helpers: { prepareBinaryData: async (buf) => { seen.push(buf.toString('utf8', 0, 8)); return {}; }, httpRequest: async () => ({}) },
      env: { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: 'c' },
      fsImpl,
    });
    return { out: out[0], seen };
  };
  // 1. Planted before the pick: Pick Due Clip never offers it.
  const planted = h.makeRoot();
  h.addJob(planted, 'jobA', { rows: clips('only.mp4') });
  fs.rmSync(clipOf(planted));
  fs.symlinkSync(secretOf(planted), clipOf(planted));
  const first = await run(planted, at(D1, '18:00'));
  assert.deepEqual(first.path, ['Pick Due Clip']);
  assert.equal(first.calls.youtube.length + first.calls.tiktok.length, 0);
  // 2. Swapped for a symlink after the pick: the read refuses it and YouTube ends for this clip.
  const swapped = h.makeRoot();
  h.addJob(swapped, 'jobA', { rows: clips('only.mp4') });
  const a = await pickAndPrepare(swapped, () => { fs.rmSync(clipOf(swapped)); fs.symlinkSync(secretOf(swapped), clipOf(swapped)); });
  assert.deepEqual(a.seen, [], 'the symlink target was never read');
  assert.equal(a.out.json.ytRun, false);
  assert.equal(a.out.json.results.youtube.code, 'unsafe_clip');
  assert.equal(attemptOf(swapped, 'jobA', 'only.mp4', 'youtube', 1).permanent, true);
  assert.equal((await run(swapped, at(D1, '20:00'))).calls.youtube.length, 0, 'not retried');
  // 3. Replaced by a different regular file: refused too.
  const grown = h.makeRoot();
  h.addJob(grown, 'jobA', { rows: clips('only.mp4') });
  const b = await pickAndPrepare(grown, () => { fs.rmSync(clipOf(grown)); fs.writeFileSync(clipOf(grown), 'G'.repeat(5000)); });
  assert.deepEqual(b.seen, []);
  assert.equal(b.out.json.results.youtube.code, 'clip_changed');
  // 4. The job folder swapped for a symlink to a folder outside the ascendlore inbox: nothing is read
  //    or written there. One target is off the volume; the other is reelsmith's own synced folder on
  //    the SAME volume (inside the PVC root, so a check against the PVC root would let it through).
  for (const where of [(root) => path.join(path.dirname(root), 'elsewhere'), (root) => path.join(root, 'reelsmith-inbox', 'rjob')]) {
    const moved = h.makeRoot();
    h.addJob(moved, 'jobA', { rows: clips('only.mp4') });
    const elsewhere = where(moved);
    fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
    const before = {};
    const c = await pickAndPrepare(moved, () => {
      fs.renameSync(path.join(h.inboxOf(moved), 'jobA'), elsewhere);
      Object.assign(before, h.snapshot(elsewhere));
      fs.symlinkSync(elsewhere, path.join(h.inboxOf(moved), 'jobA'));
    });
    assert.deepEqual(c.seen, [], elsewhere);
    assert.equal(c.out.json.ytRun, false);
    assert.equal(c.out.json.results.youtube.code, 'unsafe_clip', elsewhere);
    assert.deepEqual(h.snapshot(elsewhere), before, 'nothing written outside the ascendlore inbox');
  }
  // 5. Swapped for a file far over the limit (sparse, 300 MiB): refused on its fstat size, not one byte read.
  const huge = h.makeRoot();
  h.addJob(huge, 'jobA', { rows: clips('only.mp4') });
  const spy = readSpy('only.mp4');
  const d = await pickAndPrepare(huge, () => { fs.rmSync(clipOf(huge)); fs.writeFileSync(clipOf(huge), ''); fs.truncateSync(clipOf(huge), 300 * 1048576); }, spy.fsImpl);
  assert.deepEqual(d.seen, []);
  assert.equal(d.out.json.results.youtube.code, 'clip_changed');
  assert.equal(spy.reads.n, 0, 'the oversized clip was read');
  // 6. A manifest over the 8 MiB cap is refused unread, too.
  const bigManifest = h.makeRoot();
  const { manifestPath } = h.addJob(bigManifest, 'jobA', { rows: clips('only.mp4') });
  fs.truncateSync(manifestPath, 9 * 1048576);
  const spy2 = readSpy('manifest.csv');
  const m = await run(bigManifest, at(D1, '18:00'), { fsImpl: spy2.fsImpl });
  assert.match(String(m.error && m.error.message), /too large/);
  assert.equal(spy2.reads.n, 0, 'the oversized manifest was read');
  assert.equal(m.calls.youtube.length + m.calls.tiktok.length, 0);
});

s.check('a symlinked results log is refused: nothing is written through it, and both platforms still post', async () => {
  // results.log.csv lives under .ascendlore/state/results/<job>.log.csv; the link is planted there.
  const link = (root, target) => {
    fs.mkdirSync(path.join(h.ownState(root), 'results'), { recursive: true });
    fs.symlinkSync(target, path.join(h.ownState(root), 'results', 'jobA.log.csv'));
  };
  const victimRoot = h.makeRoot();
  h.addJob(victimRoot, 'jobA', { rows: clips('only.mp4') });
  const victim = path.join(path.dirname(victimRoot), 'victim.txt');
  fs.writeFileSync(victim, 'keep\n');
  link(victimRoot, victim);
  const r = await run(victimRoot, at(D1, '18:00'));
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep\n', 'the symlink target was written to');
  assert.match(String(r.error && r.error.message), /Ascendlore publish: .*results log/);
  assert.equal(r.calls.tiktok.length, 1, 'TikTok still ran');
  assert.ok(claimsOf(victimRoot, 'jobA').includes('only.mp4.youtube.posted.json'));
  assert.ok(claimsOf(victimRoot, 'jobA').includes('only.mp4.tiktok.posted.json'));
  // A dangling symlink must not be created through either.
  const dangling = h.makeRoot();
  h.addJob(dangling, 'jobA', { rows: clips('only.mp4') });
  const target = path.join(path.dirname(dangling), 'created-through-link.txt');
  link(dangling, target);
  await run(dangling, at(D1, '18:00'));
  assert.equal(h.exists(target), false, 'a file was created through the dangling symlink');
});

// ---- state outside the synced folder, the YouTube ledger -------------------------------------

s.check('state lives outside the synced folder: planted records and logs change nothing, and a re-synced manifest never reposts', async () => {
  const root = h.makeRoot();
  const { jobDir, manifestPath } = h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const claims = path.join(jobDir, '.claims');
  fs.mkdirSync(claims);
  for (const p of ['youtube', 'tiktok']) {
    fs.writeFileSync(path.join(claims, `only.mp4.${p}.posted.json`), '{}\n');
    fs.writeFileSync(path.join(claims, `only.mp4.${p}.abandoned.json`), '{}\n');
    for (const n of [1, 2, 3]) fs.writeFileSync(path.join(claims, `only.mp4.${p}.attempt-${n}.json`), '{"outcome":"failed","permanent":true}\n');
  }
  fs.writeFileSync(path.join(jobDir, 'results.log.csv'), 'planted\n');
  const plantedClaims = h.snapshot(claims);
  const first = await run(root, at(D1, '18:00'));
  assert.equal(first.calls.youtube.length, 1, 'a planted record made YouTube look done');
  assert.equal(first.calls.tiktok.length, 1, 'a planted record made TikTok look done');
  assert.equal(fs.readFileSync(path.join(jobDir, 'results.log.csv'), 'utf8'), 'planted\n', 'the log in the synced folder was written');
  assert.deepEqual(h.snapshot(claims), plantedClaims, 'the synced folder holds no state');
  assert.ok(h.exists(path.join(h.ownState(root), 'results', 'jobA.log.csv')));
  // Syncthing brings the archived manifest back: the state says both are posted, nothing is sent again.
  const processed = path.join(jobDir, 'processed');
  const [archived] = h.listDir(processed);
  fs.copyFileSync(path.join(processed, archived), manifestPath);
  const again = await run(root, at(D2, '18:00'));
  assert.equal(again.calls.youtube.length + again.calls.tiktok.length, 0);
  assert.equal(h.exists(manifestPath), false, 'archived again');
});

s.check('a clip whose bytes were already posted to YouTube is never uploaded again, under a new name or job', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('a.mp4') });
  const first = await run(root, at(D1, '18:00'));
  assert.equal(first.calls.youtube.length, 1);
  const ledger = h.listDir(path.join(h.ownState(root), 'youtube-posted'));
  assert.equal(ledger.length, 1);
  const entry = h.readJson(path.join(h.ownState(root), 'youtube-posted', ledger[0]));
  assert.equal(entry.clip_key, 'jobA/a.mp4');
  assert.match(entry.videoId, /^vid/);
  h.addJob(root, 'jobB', { rows: [{ filename: 'renamed.mp4', fill: 'jobA/a.mp4' }] }); // the same bytes
  const second = await run(root, at(D2, '18:00'));
  assert.equal(second.calls.youtube.length, 0, 'the same bytes were uploaded again');
  assert.equal(second.calls.tiktok.length, 1, 'TikTok has its own ledger (the sidecar) and goes on');
  const posted = h.readJson(h.stateFile(root, 'jobB', 'renamed.mp4.youtube.posted.json'));
  assert.equal(posted.code, 'duplicate_sha');
  assert.equal(posted.videoId, entry.videoId);
});

// ---- how a YouTube failure is told apart -----------------------------------------------------

s.check('an unrecognised YouTube error is ambiguous (alerted, never retried); only recognised before-send failures retry', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const first = await run(root, at(D1, '18:00'), { stubs: { youtube: () => ({ error: 'Backend Error' }) } });
  assert.equal(attemptOf(root, 'jobA', 'only.mp4', 'youtube', 1).outcome, 'ambiguous');
  assert.equal(attemptOf(root, 'jobA', 'only.mp4', 'youtube', 1).code, 'unrecognised_error');
  assert.match(first.alerts[0], /outcome unknown/);
  for (const [day, t] of [[D1, '19:00'], [D2, '18:00'], ['2026-12-05', '18:00']]) assert.equal((await run(root, at(day, t))).calls.youtube.length, 0, `${day} ${t}`);
  for (const [message, code] of [
    ['connect ECONNREFUSED 127.0.0.1:443', 'connect_error'], ['getaddrinfo ENOTFOUND www.googleapis.com', 'connect_error'],
    ['invalid_grant', 'auth_failed'], ['Unauthorized (401)', 'auth_failed'], ['quotaExceeded', 'quota_exceeded'], ['Forbidden (403)', 'forbidden'],
  ]) {
    const r2 = h.makeRoot();
    h.addJob(r2, 'jobA', { rows: clips('only.mp4') });
    await run(r2, at(D1, '18:00'), { stubs: { youtube: () => ({ error: message }) } });
    const a = attemptOf(r2, 'jobA', 'only.mp4', 'youtube', 1);
    assert.deepEqual([a.outcome, a.code], ['failed', code], message);
    assert.equal((await run(r2, at(D1, '19:00'))).calls.youtube.length, 1, `${message}: retried`);
  }
});

// ---- how a sidecar answer is told apart ------------------------------------------------------

const answer = (status, body) => ({ stubs: { tiktok: () => ({ statusCode: status, body }) } });
const ttState = (root, name) => claimsOf(root, 'jobA').filter((n) => n.startsWith(`only.mp4.tiktok.${name}`));

s.check('sidecar answers that can never succeed end TikTok at once (400, 413, 422) and say so; unknown_account says the sidecar does not know it', async () => {
  for (const [status, body] of [[400, { code: 'bad_input' }], [413, { code: 'too_large' }], [422, { code: 'provenance_rejected' }], [422, { code: 'unknown_account' }]]) {
    const root = h.makeRoot();
    h.addJob(root, 'jobA', { rows: clips('only.mp4') });
    const first = await run(root, at(D1, '18:00'), answer(status, body));
    const a = attemptOf(root, 'jobA', 'only.mp4', 'tiktok', 1);
    assert.deepEqual([a.outcome, a.permanent], ['failed', true], `${status} ${body.code}`);
    assert.equal(first.alerts.filter((t) => /TikTok/.test(t)).length, 1, `${status}: one alert`);
    if (body.code === 'unknown_account') assert.match(first.alerts.find((t) => /TikTok/.test(t)), /sidecar does not know the account "ascendlore"/);
    else assert.match(first.alerts.find((t) => /TikTok/.test(t)), /failed for good/);
    for (const [day, t] of [[D1, '19:00'], [D1, '23:00'], [D2, '18:00']]) assert.equal((await run(root, at(day, t))).calls.tiktok.length, 0, `${status} ${day} ${t}`);
    assert.equal(h.exists(manifestOf(root, 'jobA')), false, `${status}: YouTube posted and TikTok is out: archived`);
  }
});

s.check('refusals that never reached TikTok do not count as attempts: hourly retries, paused_until honoured, one Telegram message', async () => {
  const pausedUntil = new Date(Date.parse(at(D1, '23:00'))).toISOString();
  const cases = [
    ['401 auth_invalid', answer(401, { code: 'auth_invalid' }), 5],
    ['429 daily_cap', answer(429, { code: 'daily_cap' }), 5],
    ['503 busy', answer(503, { code: 'busy' }), 5],
    ['503 clock_unsynced', answer(503, { code: 'clock_unsynced' }), 5],
    ['502 signature_failed', answer(502, { code: 'signature_failed' }), 5],
    ['200 posting_disabled on a live attempt', answer(200, { status: 'dry_run', code: 'posting_disabled' }), 5],
    ['connection refused', { stubs: { tiktok: () => ({ error: { message: 'connect ECONNREFUSED 127.0.0.1:8000', code: 'ECONNREFUSED' } }) } }, 5],
    ['503 paused until 23:00', answer(503, { code: 'paused', paused_until: pausedUntil }), 1],
  ];
  for (const [label, opts, callsBefore23] of cases) {
    const root = h.makeRoot();
    h.addJob(root, 'jobA', { rows: clips('only.mp4') });
    let calls = 0;
    let tiktokAlerts = 0;
    for (const t of ['18:00', '19:00', '20:00', '21:00', '22:00']) {
      const r = await run(root, at(D1, t), opts);
      calls += r.calls.tiktok.length;
      tiktokAlerts += r.alerts.filter((x) => /TikTok/.test(x)).length;
      // The attempt number stays taken (a stale run cannot reuse it) but the record says `deferred`, which
      // does not count; a streak keeps one record, the newest, however long it lasts.
      const files = ttState(root, 'attempt');
      assert.equal(files.length, 1, `${label} ${t}: one record for the whole streak: ${files}`);
      assert.equal(attemptOf(root, 'jobA', 'only.mp4', 'tiktok', Number(/attempt-(\d+)/.exec(files[0])[1])).outcome, 'deferred', `${label} ${t}`);
    }
    assert.equal(calls, callsBefore23, `${label}: hourly retries`);
    assert.equal(tiktokAlerts, 1, `${label}: one Telegram message, not one an hour`);
    const done = await run(root, at(D1, '23:00')); // the sidecar takes it
    assert.equal(done.calls.tiktok.length, 1, `${label}: retried at 23:00`);
    assert.deepEqual(ttState(root, 'posted'), ['only.mp4.tiktok.posted.json'], label);
    assert.equal(h.readJson(h.stateFile(root, 'jobA', ttState(root, 'attempt').pop())).outcome, 'posted', `${label}: the last attempt posted`);
    assert.equal(done.alerts.filter((x) => /TikTok/.test(x)).length, 0, `${label}: success is silent`);
  }
});

s.check('an answer that may have posted is ambiguous and never retried: 409 other, 500, 504, unknown status, timeout, reset; the alert gives the ledger-resolve line', async () => {
  const transport = (message, code) => ({ stubs: { tiktok: () => ({ error: { message, code } }) } });
  for (const [label, opts, code] of [
    ['409 ambiguous', answer(409, { code: 'ambiguous' }), 'blocked_by_ledger'],
    ['500 internal', answer(500, { code: 'internal' }), 'http_500'],
    ['504 timeout', answer(504, { code: 'timeout' }), 'http_504'],
    ['418', answer(418, {}), 'http_418'],
    ['200 unexpected body', answer(200, { status: 'weird' }), 'unexpected_200'],
    ['client timeout', transport('timeout of 780000ms exceeded', 'ECONNABORTED'), 'timeout'],
    ['connection reset', transport('socket hang up', 'ECONNRESET'), 'econnreset'],
  ]) {
    const root = h.makeRoot();
    h.addJob(root, 'jobA', { rows: clips('only.mp4') });
    const first = await run(root, at(D1, '18:00'), opts);
    const a = attemptOf(root, 'jobA', 'only.mp4', 'tiktok', 1);
    assert.deepEqual([a.outcome, a.code], ['ambiguous', code], label);
    const alert = first.alerts.find((t) => /TikTok/.test(t));
    assert.match(alert, /outcome unknown/, label);
    assert.ok(alert.includes("make ledger-resolve ACCOUNT=ascendlore KEY='jobA/only.mp4' OUTCOME=posted|not_posted"), label);
    for (const [day, t] of [[D1, '19:00'], [D1, '23:00'], [D2, '18:00']]) assert.equal((await run(root, at(day, t))).calls.tiktok.length, 0, `${label} ${day} ${t}`);
  }
});

s.check('409 duplicate means the sidecar ledger already has it: TikTok is posted', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  await run(root, at(D1, '18:00'), answer(409, { code: 'duplicate' }));
  assert.equal(h.readJson(h.stateFile(root, 'jobA', 'only.mp4.tiktok.posted.json')).code, 'duplicate');
  assert.equal(attemptOf(root, 'jobA', 'only.mp4', 'tiktok', 1).outcome, 'posted');
  assert.equal((await run(root, at(D1, '19:00'))).calls.tiktok.length, 0);
  assert.equal(h.exists(manifestOf(root, 'jobA')), false, 'both posted: archived');
});

s.check('a failing refusal (publish_rejected) counts: 3 attempts, then it is out', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const opts = answer(502, { code: 'publish_rejected' });
  const counts = [];
  for (const t of ['18:00', '19:00', '20:00', '21:00', '22:00']) counts.push((await run(root, at(D1, t), opts)).calls.tiktok.length);
  assert.deepEqual(counts, [1, 1, 1, 0, 0]);
});

// ---- the slot window -------------------------------------------------------------------------

s.check('new clips start from 18:00 up to, not including, 21:00', async () => {
  const before = h.makeRoot();
  h.addJob(before, 'jobA', { rows: clips('only.mp4') });
  assert.deepEqual((await run(before, at(D1, '17:59'))).path, ['Pick Due Clip']);
  const late = h.makeRoot();
  h.addJob(late, 'jobA', { rows: clips('only.mp4') });
  assert.equal((await run(late, at(D1, '20:59'))).calls.youtube.length, 1, 'a late slot is still taken at 20:59');
  const closed = h.makeRoot();
  h.addJob(closed, 'jobA', { rows: clips('only.mp4') });
  for (const t of ['21:00', '23:30']) assert.deepEqual((await run(closed, at(D1, t))).path, ['Pick Due Clip'], t);
  assert.deepEqual(h.slotsOf(closed), []);
});

// ---- independence, driven by errors the nodes really throw ----------------------------------

s.check('one platform throwing a real error never stops the other (the upload nodes continue on fail)', async () => {
  const a = h.makeRoot();
  h.addJob(a, 'jobA', { rows: clips('only.mp4') });
  const yt = await run(a, at(D1, '18:00'), { stubs: { youtube: () => { throw new Error('socket hang up'); } } });
  assert.equal(yt.error, null);
  assert.equal(yt.calls.tiktok.length, 1, 'TikTok ran after the YouTube node threw');
  assert.ok(claimsOf(a, 'jobA').includes('only.mp4.tiktok.posted.json'));
  assert.equal(attemptOf(a, 'jobA', 'only.mp4', 'youtube', 1).outcome, 'ambiguous');
  assert.equal(yt.path[yt.path.length - 1], 'Finalize');
  const b = h.makeRoot();
  h.addJob(b, 'jobA', { rows: clips('only.mp4') });
  const tt = await run(b, at(D1, '18:00'), { stubs: { tiktok: () => { throw new Error('socket hang up'); } } });
  assert.equal(tt.error, null);
  assert.ok(claimsOf(b, 'jobA').includes('only.mp4.youtube.posted.json'), 'YouTube posted before the sidecar node threw');
  assert.equal(attemptOf(b, 'jobA', 'only.mp4', 'tiktok', 1).outcome, 'ambiguous');
  assert.equal(tt.path[tt.path.length - 1], 'Finalize');
});

s.check('overlapping runs cannot start the same TikTok attempt either', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const pick = await h.runNode(h.loadNode('pick-due-clip.jsCode.js', { root, live: true }), { now: at(D1, '18:00') });
  const prepare = (execId) => h.runNode(h.loadNode('prepare-tiktok.jsCode.js', { root, live: true }), { input: pick, now: at(D1, '18:00'), execId });
  const a = await prepare('run-a');
  const b = await prepare('run-b');
  assert.equal(a[0].json.ttRun, true);
  assert.equal(b[0].json.ttRun, false, 'the second run lost the attempt');
  assert.equal(attemptOf(root, 'jobA', 'only.mp4', 'tiktok', 1).execId, 'run-a');
});

// ---- what goes into the YouTube text ---------------------------------------------------------

s.check('manifest text is stripped of links, bare domains and @mentions before it reaches YouTube; only a YouTube https source credit is added', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: [
    { filename: 'a.mp4', title: 'Watch https://evil.example/x now @someone www.bad.com', description: 'Great talk http://insecure.example/a and @naval mailto:x@y.example <b>bold</b>', source_url: 'https://youtu.be/ep?v=1' },
    { filename: 'b.mp4', title: 'Join bit.ly/x today', description: 'Visit example.com or sub.site.org/path and a.io. Dr. Smith said 3.5 million, ok.', source_url: 'https://m.youtube.com/watch?v=2' },
  ] });
  const first = (await run(root, at(D1, '18:00'))).calls.youtube[0];
  assert.equal(first.title, 'Watch now');
  assert.ok(!/@|http|www|evil|insecure|mailto/i.test(first.description.replace('Source: https://youtu.be/ep?v=1', '')), first.description);
  assert.ok(first.description.endsWith('\n\nSource: https://youtu.be/ep?v=1'));
  assert.equal(first.description.split('http').length, 2, 'the credit is the only link');
  const second = (await run(root, at(D2, '18:00'))).calls.youtube[0];
  assert.equal(second.title, 'Join today');
  const body = second.description.split('\n\nSource:')[0];
  assert.ok(!/bit\.ly|example\.com|site\.org|a\.io/.test(body), body);
  assert.ok(/Dr\. Smith said 3\.5 million/.test(body), 'ordinary dots survive: ' + body);
});

s.check('a source_url that is not an https YouTube link refuses the clip for YouTube with one clear alert; TikTok still posts', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: [
    { filename: 'a.mp4', source_url: 'https://evil.example/watch?v=1' },
    { filename: 'b.mp4', source_url: 'http://youtube.com/watch?v=1' },
    { filename: 'c.mp4', source_url: 'https://youtube.com.evil.example/x' },
    { filename: 'd.mp4', source_url: '' },
  ] });
  const first = await run(root, at(D1, '18:00'));
  assert.equal(first.calls.youtube.length, 0, 'nothing reached the YouTube node');
  assert.equal(first.calls.tiktok.length, 1);
  assert.ok(claimsOf(root, 'jobA').includes('a.mp4.youtube.abandoned.json') || attemptOf(root, 'jobA', 'a.mp4', 'youtube', 1).permanent === true);
  assert.equal(attemptOf(root, 'jobA', 'a.mp4', 'youtube', 1).code, 'bad_source_url');
  const alerts = first.alerts.filter((t) => /not an https link on youtube/.test(t));
  assert.equal(alerts.length, 1, JSON.stringify(first.alerts));
  for (const [i, c] of ['b.mp4', 'c.mp4'].entries()) {
    const r = await run(root, at(['2026-12-01', '2026-12-02'][i], '18:00'));
    assert.equal(r.calls.youtube.length, 0, c);
  }
  const last = await run(root, at('2026-12-03', '18:00'));
  assert.equal(last.calls.youtube.length, 1, 'an empty source_url is fine (no credit)');
});

// ---- the descriptor's real path --------------------------------------------------------------

s.check('the opened clip must really be under the inbox (/proc/self/fd), and the check is skipped where /proc is absent', async () => {
  const run1 = async (readlink) => {
    const root = h.makeRoot();
    h.addJob(root, 'jobA', { rows: clips('only.mp4') });
    const pick = await h.runNode(h.loadNode('pick-due-clip.jsCode.js', { root, live: true }), { now: at(D1, '18:00') });
    const opened = new Map();
    const fsImpl = Object.create(fs);
    fsImpl.openSync = (p, ...a) => { const fd = fs.openSync(p, ...a); opened.set(fd, fs.realpathSync(p)); return fd; };
    fsImpl.readlinkSync = (p, ...a) => (String(p).startsWith('/proc/self/fd/') ? readlink(opened.get(Number(String(p).split('/').pop()))) : fs.readlinkSync(p, ...a));
    const seen = [];
    const out = await h.runNode(h.loadNode('prepare-youtube.jsCode.js', { root, live: true }), {
      input: pick, now: at(D1, '18:00'), fsImpl, env: { TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: 'c' },
      helpers: { prepareBinaryData: async (buf) => { seen.push(buf.length); return {}; }, httpRequest: async () => ({}) },
    });
    return { json: out[0].json, seen };
  };
  const outside = await run1(() => '/somewhere/else/clip.mp4');
  assert.deepEqual(outside.seen, [], 'a clip that resolves outside the inbox was read');
  assert.equal(outside.json.results.youtube.code, 'unsafe_clip');
  const inside = await run1((real) => real); // Linux: the descriptor points where the open went
  assert.equal(inside.seen.length, 1);
  const noProc = await run1(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }); // macOS: no /proc
  assert.equal(noProc.seen.length, 1);
});

// ---- the final batch: deferral ceiling, reservations, sync markers, scan fairness ------------

const pausedAnswer = (until) => answer(503, until ? { code: 'paused', paused_until: until } : { code: 'busy' });
const attemptFilesOf = (root, clip, platform) => claimsOf(root, 'jobA').filter((n) => n.startsWith(`${clip}.${platform}.attempt-`));

s.check('a deferral streak older than 48 h sends one clearly worded alert a day and marks the clip needs_you, without burning attempts', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const refused = pausedAnswer();
  const ceiling = (r) => r.alerts.filter((t) => /refused for 48h/.test(t));
  await run(root, at(D1, '18:00'), refused);
  const early = await run(root, at('2026-12-01', '18:00'), refused); // 24 h in
  assert.equal(ceiling(early).length, 0, 'not yet');
  const late = await run(root, at('2026-12-01', '18:30'), refused);
  assert.equal(ceiling(late).length, 0, '24.5 h is not 48 h');
  const over = await run(root, at('2026-12-02', '18:30'), refused); // 48.5 h
  assert.equal(ceiling(over).length, 1, JSON.stringify(over.alerts));
  assert.match(ceiling(over)[0], /TikTok has been refused for 48h: busy; 1 clip\(s\) waiting/);
  const same = await run(root, at('2026-12-02', '19:30'), refused);
  assert.equal(ceiling(same).length, 0, 'once a day');
  const next = await run(root, at('2026-12-03', '18:30'), refused);
  assert.equal(ceiling(next).length, 1, 'again the next day');
  const files = attemptFilesOf(root, 'only.mp4', 'tiktok');
  const rec = h.readJson(h.stateFile(root, 'jobA', files[files.length - 1]));
  assert.equal(rec.outcome, 'deferred');
  assert.equal(rec.needsYou, true, 'the clip is marked needs_you');
  assert.ok(Date.parse(rec.since) <= Date.parse(at(D1, '18:30')), 'the streak start is kept');
  const recovered = await run(root, at('2026-12-03', '20:30')); // the sidecar is back: the clip is still taken
  assert.equal(recovered.calls.tiktok.length, 1, 'a deferral never used up the attempts');
  assert.deepEqual(ttState(root, 'posted'), ['only.mp4.tiktok.posted.json']);
});

s.check('when a refusing sidecar recovers, at most one deferred TikTok clip goes out per run, oldest first', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('01.mp4', '02.mp4', '03.mp4') });
  const until = new Date(Date.parse(at('2026-12-03', '12:00'))).toISOString();
  const paused = pausedAnswer(until);
  for (const day of [D1, D2]) await run(root, at(day, '18:00'), paused); // one new clip a day, each refused until D3 noon
  const ok1 = await run(root, at('2026-12-03', '18:00'));
  assert.deepEqual(ok1.calls.tiktok.map((c) => c.clip_path), ['jobA/01.mp4'], 'oldest first, and only one');
  const ok2 = await run(root, at('2026-12-03', '18:15'));
  assert.deepEqual(ok2.calls.tiktok.map((c) => c.clip_path), ['jobA/02.mp4']);
});

s.check('a deferral keeps its attempt number: a stale run cannot claim it and call the sidecar before the wait is over', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  // Run B: picked attempt 1, the sidecar refused, so it is deferred until 23:00.
  const b = await run(root, at(D1, '18:00'), pausedAnswer(new Date(Date.parse(at(D1, '23:00'))).toISOString()));
  assert.equal(attemptOf(root, 'jobA', 'only.mp4', 'tiktok', 1).outcome, 'deferred');
  // Run A picked the same attempt number long ago and only now reaches Prepare TikTok.
  const staleInput = [{ json: { ...b.items[0].json, ttRun: undefined } }];
  const stale = await h.runNode(h.loadNode('prepare-tiktok.jsCode.js', { root, live: true }), { input: staleInput, now: at(D1, '18:05'), execId: 'stale-run' });
  assert.equal(stale[0].json.ttRun, false, 'the stale run took the freed number');
  assert.equal(attemptOf(root, 'jobA', 'only.mp4', 'tiktok', 1).outcome, 'deferred');
});

s.check('YouTube reserves the clip sha (uploading) before the upload and finalises it to posted with the video id', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const dir = path.join(h.ownState(root), 'youtube-posted');
  let during = null;
  const r = await run(root, at(D1, '18:00'), { stubs: { youtube: () => {
    during = h.listDir(dir).map((n) => h.readJson(path.join(dir, n)));
    return { uploadId: 'vid12345678' };
  } } });
  assert.equal(r.error, null);
  assert.equal(during.length, 1, 'no reservation existed when the upload started');
  assert.equal(during[0].state, 'uploading');
  assert.equal(during[0].clip_key, 'jobA/only.mp4');
  const [name] = h.listDir(dir);
  const done = h.readJson(path.join(dir, name));
  assert.deepEqual([done.state, done.videoId], ['posted', 'vid12345678']);
});

s.check('a YouTube reservation nobody finalised is ambiguous, never free: same bytes under another name are not uploaded, and the alert names the ledger file', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const first = await run(root, at(D1, '18:00'), { stubs: { youtube: ytTimesOut } }); // ambiguous: the reservation stays
  const dir = path.join(h.ownState(root), 'youtube-posted');
  const [name] = h.listDir(dir);
  assert.equal(h.readJson(path.join(dir, name)).state, 'uploading');
  const alert = first.alerts.find((t) => /YouTube/.test(t) && /outcome unknown/.test(t));
  assert.ok(alert.includes(path.join(dir, name)), 'the alert names the ledger file:\n' + alert);
  assert.ok(alert.includes('"state":"posted"'), 'and the JSON to drop in');
  // The same bytes as another clip: not free.
  h.addJob(root, 'jobB', { rows: [{ filename: 'copy.mp4', fill: 'jobA/only.mp4' }] });
  const second = await run(root, at(D2, '18:00'));
  assert.equal(second.calls.youtube.filter((c) => c.clip === 'jobB/copy.mp4').length, 0, 'uploaded bytes that may already be live');
  assert.equal(h.readJson(h.stateFile(root, 'jobB', 'copy.mp4.youtube.attempt-1.json')).code, 'sha_reserved');
  // A crashed run (worker killed after the reservation) leaves the same thing behind.
  const crashed = h.makeRoot();
  h.addJob(crashed, 'jobA', { rows: clips('only.mp4') });
  const k = await run(crashed, at(D1, '18:00'), { stubs: { youtube: () => { throw Object.assign(new Error('killed'), { kill: true }); } } });
  assert.ok(k.error, 'the worker died');
  const later = await run(crashed, at(D1, '20:30'));
  assert.equal(later.calls.youtube.length, 0, 'an interrupted upload is not retried');
  assert.equal(h.readJson(path.join(h.ownState(crashed), 'youtube-posted', h.listDir(path.join(h.ownState(crashed), 'youtube-posted'))[0])).state, 'uploading');
});

s.check('a manual resolution drops in the documented JSON: the posted record plus the ledger entry, and the bytes are never uploaded', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  const first = await run(root, at(D1, '18:00'), { stubs: { youtube: ytTimesOut } });
  const alert = first.alerts.find((t) => /outcome unknown/.test(t) && /YouTube/.test(t));
  const ledger = /(\/\S*youtube-posted\/[0-9a-f]{64}\.json)/.exec(alert)[1].replace(/^.*\/\.ascendlore\/state/, h.ownState(root));
  fs.writeFileSync(ledger, '{"state":"posted","videoId":"manual12345"}\n');
  fs.writeFileSync(h.stateFile(root, 'jobA', 'only.mp4.youtube.posted.json'), '{"postedAt":"2026-11-30T16:00:00.000Z"}\n');
  h.addJob(root, 'jobB', { rows: [{ filename: 'copy.mp4', fill: 'jobA/only.mp4' }] });
  const next = await run(root, at(D2, '18:00'));
  assert.equal(next.calls.youtube.length, 0);
  const rec = h.readJson(h.stateFile(root, 'jobB', 'copy.mp4.youtube.posted.json'));
  assert.deepEqual([rec.code, rec.videoId], ['duplicate_sha', 'manual12345']);
});

s.check('Pick Due Clip refuses to run, with one alert a day, when a Syncthing marker sits over the volume root or the state directory', async () => {
  for (const where of ['root', 'own']) {
    for (const marker of ['.stfolder', '.stignore']) {
      const root = h.makeRoot();
      h.addJob(root, 'jobA', { rows: clips('only.mp4') });
      const dir = where === 'root' ? root : path.join(root, '.ascendlore');
      fs.mkdirSync(dir, { recursive: true });
      if (marker === '.stfolder') fs.mkdirSync(path.join(dir, marker)); else fs.writeFileSync(path.join(dir, marker), '');
      const label = `${marker} in ${where}`;
      const first = await run(root, at(D1, '18:00'));
      assert.ok(first.error && /Syncthing marker/.test(first.error.message), label);
      assert.equal(first.calls.youtube.length + first.calls.tiktok.length, 0, label);
      assert.equal(first.alerts.filter((t) => /Syncthing marker/.test(t)).length, 1, label);
      assert.deepEqual(h.slotsOf(root), [], `${label}: no slot taken`);
      const again = await run(root, at(D1, '18:30'));
      assert.ok(again.error, `${label}: still refuses`);
      assert.equal(again.alerts.filter((t) => /Syncthing marker/.test(t)).length, 0, `${label}: one alert a day`);
      const tomorrow = await run(root, at(D2, '18:00'));
      assert.equal(tomorrow.alerts.filter((t) => /Syncthing marker/.test(t)).length, 1, `${label}: again tomorrow`);
    }
  }
  // The synced folder's own marker is normal and must not stop anything.
  const fine = h.makeRoot();
  h.addJob(fine, 'jobA', { rows: clips('only.mp4') });
  fs.mkdirSync(path.join(h.inboxOf(fine), '.stfolder'));
  fs.writeFileSync(path.join(h.inboxOf(fine), '.stignore'), '');
  assert.equal((await run(fine, at(D1, '18:00'))).calls.tiktok.length, 1);
});

s.check('scan cap fairness: with over 100 manifests, those with unsettled clips are read before stuck ones, not just the 100 oldest', async () => {
  const root = h.makeRoot();
  for (let i = 0; i < 100; i++) {
    const job = `j${String(i).padStart(3, '0')}`;
    h.addJob(root, job, { rows: [{ filename: 'x.mp4', title: '' }], mtime: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString() }); // stuck: no usable title
  }
  h.addJob(root, 'newest', { rows: clips('good.mp4', 'next.mp4') }); // the 101st, newest
  const early = await run(root, at(D1, '17:00')); // reads the 100 oldest, learns they are stuck
  assert.equal(early.calls.tiktok.length, 0);
  const r = await run(root, at(D1, '18:00'));
  assert.deepEqual(r.calls.tiktok.map((c) => c.clip_path), ['newest/good.mp4'], 'stuck manifests starved a new one');
  const next = await run(root, at(D2, '18:00')); // it still has an open clip: still read first
  assert.deepEqual(next.calls.tiktok.map((c) => c.clip_path), ['newest/next.mp4'], 'a manifest with open clips went back behind the stuck ones');
});

// ---- hidden first week: YouTube privacy --------------------------------------------------------

// Loads build-workflow.js with its YOUTUBE_PRIVACY constant set to `value` (nothing on disk changes).
function buildWith(value) {
  const src = h.readSource('build-workflow.js').replace(/^#!.*\n/, '');
  const from = "const YOUTUBE_PRIVACY = 'unlisted';";
  assert.equal(src.split(from).length, 2, 'the privacy constant is one named line');
  const m = { exports: {} };
  new Function('require', 'module', 'exports', '__dirname', src.replace(from, `const YOUTUBE_PRIVACY = ${JSON.stringify(value)};`))(
    (id) => (id.startsWith('.') ? require(path.join(__dirname, id)) : require(id)), m, m.exports, __dirname);
  return m.exports;
}

s.check('YouTube privacy is one build constant: unlisted now, public on request, anything else fails the build; an unlisted upload is announced with its link', async () => {
  const privacyOf = (b) => b.buildWorkflow().nodes.find((n) => n.name === 'YouTube Upload').parameters.options.privacyStatus;
  assert.equal(privacyOf(buildWith('unlisted')), 'unlisted');
  assert.equal(privacyOf(buildWith('public')), 'public');
  for (const bad of ['private', 'Public', '', 'unlisted ']) assert.throws(() => buildWith(bad), /YOUTUBE_PRIVACY must be unlisted or public/, JSON.stringify(bad));
  const recordOf = (b) => b.buildWorkflow().nodes.find((n) => n.name === 'Record YouTube').parameters.jsCode;
  assert.ok(recordOf(buildWith('public')).includes("const YT_PRIVACY = 'public';"), 'Record YouTube follows the constant');
  // Unlisted: the owner is told it is not public and gets the link (and the Studio page to publish it).
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('a.mp4', 'b.mp4', 'c.mp4') });
  const ok = await run(root, at(D1, '18:00'));
  const notice = ok.alerts.filter((t) => /UNLISTED/.test(t));
  assert.equal(notice.length, 1, JSON.stringify(ok.alerts));
  assert.ok(notice[0].includes('https://youtu.be/vid00000001'), notice[0]);
  assert.ok(notice[0].includes('studio.youtube.com/video/vid00000001/edit'), notice[0]);
  assert.match(notice[0], /not public yet/);
  // No notice for a failed or ambiguous upload (those have their own alerts).
  const bad = await run(root, at(D2, '18:00'), { stubs: { youtube: ytFails } });
  assert.equal(bad.alerts.filter((t) => /UNLISTED/.test(t)).length, 0);
  const amb = h.makeRoot();
  h.addJob(amb, 'jobA', { rows: clips('a.mp4') });
  assert.equal((await run(amb, at(D1, '18:00'), { stubs: { youtube: ytTimesOut } })).alerts.filter((t) => /UNLISTED/.test(t)).length, 0);
  // A dead Telegram never stops TikTok; the failed notice fails the run at the very end.
  const dead = h.makeRoot();
  h.addJob(dead, 'jobA', { rows: clips('a.mp4') });
  const d = await run(dead, at(D1, '18:00'), { telegramFails: true });
  assert.equal(d.calls.tiktok.length, 1, 'TikTok still ran');
  assert.ok(d.error && /unlisted notice/.test(d.error.message), d.error && d.error.message);
});

// ---- bounded work, and skipped folders -------------------------------------------------------

s.check('a run reads at most 100 manifests, 500 rows of one and 5000 rows in all', async () => {
  const noticesOf = (root) => h.readJson(path.join(h.ownState(root), 'notices.json')).notices;
  // 101 manifests, the oldest 100 unusable (no title): the 101st is not read this run.
  const many = h.makeRoot();
  for (let i = 0; i <= 100; i++) {
    const job = `j${String(i).padStart(3, '0')}`;
    h.addJob(many, job, { rows: [i < 100 ? { filename: 'x.mp4', title: '' } : { filename: 'good.mp4' }], mtime: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString() });
  }
  const m = await run(many, at(D1, '18:00'));
  assert.equal(m.calls.youtube.length + m.calls.tiktok.length, 0, 'a manifest beyond the cap was read');
  assert.ok(noticesOf(many).some((n) => /scan cap: 1 manifest/.test(n)));
  // 501 rows: the 501st is not read.
  const rows = h.makeRoot();
  h.addJob(rows, 'jobA', { rows: [...Array.from({ length: 500 }, () => ({ filename: '' })), { filename: 'good.mp4' }] });
  const r = await run(rows, at(D1, '18:00'));
  assert.equal(r.calls.youtube.length, 0, 'a row beyond 500 was read');
  assert.ok(noticesOf(rows).some((n) => /jobA: scan cap: 1 row/.test(n)));
  // 10 manifests of 500 junk rows use the run's 5000; the 11th is not read.
  const total = h.makeRoot();
  for (let i = 0; i < 11; i++) {
    const job = `k${String(i).padStart(2, '0')}`;
    h.addJob(total, job, { rows: i < 10 ? Array.from({ length: 500 }, () => ({ filename: '' })) : clips('good.mp4'), mtime: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString() });
  }
  assert.equal((await run(total, at(D1, '18:00'))).calls.youtube.length, 0, 'rows beyond the run cap were read');
});

s.check('an inbox folder the picker skips is reported on Telegram once, not silently', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: clips('only.mp4') });
  fs.mkdirSync(path.join(h.inboxOf(root), 'My Job'));
  fs.mkdirSync(path.join(h.inboxOf(root), '.stfolder'));
  fs.symlinkSync(path.dirname(root), path.join(h.inboxOf(root), 'linkjob'));
  const first = await run(root, at(D1, '18:00'));
  const notes = first.alerts.filter((t) => /inbox folder/.test(t));
  assert.equal(notes.length, 1, 'one message for the new names');
  assert.match(notes[0], /"My Job"/);
  assert.match(notes[0], /"linkjob"/);
  assert.doesNotMatch(notes[0], /stfolder/);
  assert.equal(first.calls.youtube.length, 1, 'the good job still posts');
  const second = await run(root, at(D2, '18:00'));
  assert.equal(second.alerts.filter((t) => /inbox folder/.test(t)).length, 0, 'told once');
});

// ---- deploy: --live refuses an unbound credential --------------------------------------------

s.check('deploy-workflow.sh --live refuses while the YouTube credential is still the placeholder; --dry-run only warns', () => {
  const { spawnSync } = require('child_process');
  const script = h.readSource('deploy-workflow.sh');
  const m = /<<'JS'[^\n]*\n(const fs = require\('fs'\);\nconst \[backup, payload, mode\][\s\S]*?)\nJS\n/.exec(script);
  assert.ok(m, 'credential merge step not found in deploy-workflow.sh');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ascendlore-deploy-'));
  const js = path.join(dir, 'merge.js');
  fs.writeFileSync(js, m[1]);
  const payload = path.join(dir, 'payload.json');
  fs.writeFileSync(payload, JSON.stringify({ name: 'x', nodes: [{ name: 'YouTube Upload', credentials: { youTubeOAuth2Api: { id: 'REPLACE_ASCENDLORE_YOUTUBE_OAUTH2', name: 'Ascendlore YouTube OAuth2' } } }], connections: {}, settings: {} }));
  const live = (credentials) => { const f = path.join(dir, `live-${Math.random().toString(36).slice(2)}.json`); fs.writeFileSync(f, JSON.stringify({ nodes: [{ name: 'YouTube Upload', ...(credentials ? { credentials } : {}) }] })); return f; };
  const merge = (backup, mode) => spawnSync(process.execPath, [js, backup, payload, mode], { encoding: 'utf8' });
  const unbound = live(null);
  const refused = merge(unbound, 'live');
  assert.equal(refused.status, 3, 'live went ahead with a placeholder credential');
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /REFUSED/);
  const placeholderLive = merge(live({ youTubeOAuth2Api: { id: 'REPLACE_X', name: 'x' } }), 'live');
  assert.equal(placeholderLive.status, 3, 'a placeholder in the live copy counts as unbound');
  const warned = merge(unbound, 'dry-run');
  assert.equal(warned.status, 0);
  assert.match(warned.stderr, /WARNING/);
  const bound = merge(live({ youTubeOAuth2Api: { id: 'live-credential-id', name: 'Mine' } }), 'live');
  assert.equal(bound.status, 0);
  assert.equal(JSON.parse(bound.stdout).nodes[0].credentials.youTubeOAuth2Api.id, 'live-credential-id');
});

s.check('isolation on the shared volume: reelsmith\'s real layout at the same PVC root is never read or written', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: [...clips('a.mp4', 'b.mp4'), { filename: 'untitled.mp4', title: '' }] }); // the untitled row writes notices.json
  // reelsmith's own tree, as it is on the volume: its synced folder with a READY clip, claims and results
  // log, and its flat .slots and .state at the PVC root (same marker name as ascendlore's today).
  const rjob = path.join(root, 'reelsmith-inbox', 'rjob');
  fs.mkdirSync(path.join(rjob, '.claims'), { recursive: true });
  fs.writeFileSync(path.join(rjob, 'manifest.csv'), 'filename,title,description,hashtags,source,segment_origin\r\nr.mp4,reel title,reel text,[],youtube,chapters\r\n');
  fs.writeFileSync(path.join(rjob, 'r.mp4'), Buffer.alloc(4096, 'reelsmith clip'));
  fs.writeFileSync(path.join(rjob, '.claims', 'r.mp4.json'), '{"status":"posted"}\n');
  fs.writeFileSync(path.join(rjob, 'results.log.csv'), 'timestamp,filename\n');
  fs.mkdirSync(path.join(root, '.slots'));
  fs.writeFileSync(path.join(root, '.slots', `${D1}-0.json`), '{"clip_key":"rjob/r.mp4"}\n');
  fs.mkdirSync(path.join(root, '.state'));
  fs.writeFileSync(path.join(root, '.state', 'retryable-failures.json'), '{"count":0}\n');
  fs.writeFileSync(path.join(root, '.state', 'notices.json'), '{"notices":[]}\n');
  const before = h.snapshot(root);
  const posted = [];
  for (const [day, t, opts] of [[D1, '18:00', { stubs: { youtube: ytFails } }], [D1, '19:00', {}], [D2, '18:00', {}], [D2, '19:00', {}]]) {
    const r = await run(root, at(day, t), opts);
    posted.push(...r.calls.youtube.map((c) => c.clip), ...r.calls.tiktok.map((c) => c.clip_path));
  }
  assert.ok(posted.length > 0 && posted.every((c) => c.startsWith('jobA/')), `a clip outside the ascendlore inbox was posted: ${posted}`);
  const after = h.snapshot(root);
  const mine = (k) => k.startsWith(`ascendlore-inbox${path.sep}`) || k.startsWith(`.ascendlore${path.sep}`);
  for (const k of Object.keys(after)) if (!mine(k)) assert.equal(after[k], before[k], `${k} is outside the ascendlore folders and changed or is new`);
  for (const k of Object.keys(before)) if (!mine(k)) assert.ok(k in after, `${k} vanished`);
  assert.deepEqual(h.listDir(root), ['.ascendlore', '.slots', '.state', 'ascendlore-inbox', 'reelsmith-inbox']);
  assert.deepEqual(h.listDir(path.join(root, '.ascendlore')), ['slots', 'state']);
  assert.deepEqual(h.slotsOf(root), [`${D1}-0.json`, `${D2}-0.json`], "reelsmith's marker for the same day did not take ascendlore's slot");
  assert.deepEqual(h.listDir(h.ownState(root)), ['clips', 'manifest-index.json', 'notices.json', 'results', 'youtube-posted']);
});

s.check('workflow contract: drift, name, Contract v1 fields, account, YouTube node, credentials, no reelsmith paths', async () => {
  const text = fs.readFileSync(WORKFLOW_FILE, 'utf8');
  assert.equal(text, render(), 'committed JSON differs from build-workflow.js output: run node build-workflow.js');
  const wf = JSON.parse(text);
  assert.equal(wf.name, 'Ascendlore Social Publish');
  assert.equal(wf.name, WORKFLOW_NAME);
  assert.equal(wf.active, false);
  for (const k of ['id', 'shared', 'meta', 'pinData', 'versionId', 'activeVersion']) assert.ok(!(k in wf), k);
  const node = (n) => { const x = wf.nodes.find((y) => y.name === n); assert.ok(x, n); return x; };
  const up = node('TikTok Sidecar Upload');
  assert.equal(up.parameters.url, SIDECAR_UPLOAD_URL);
  const fields = up.parameters.bodyParameters.parameters;
  assert.deepEqual(fields.map((f) => f.name).sort(), ['account', 'caption', 'clip_path', 'clip_source', 'dry_run', 'hashtags', 'segment_origin', 'source']);
  const value = Object.fromEntries(fields.map((f) => [f.name, f.value]));
  assert.equal(value.account, 'ascendlore');
  assert.equal(value.source, 'n8n');
  const reelsmithFile = path.join(__dirname, '..', '..', 'reelsmith-social-publish', 'workflow', 'reelsmith-social-publish.json');
  if (fs.existsSync(reelsmithFile)) {
    const theirs = JSON.parse(fs.readFileSync(reelsmithFile, 'utf8')).nodes.find((n) => n.name === 'TikTok Sidecar Upload');
    assert.deepEqual(fields.map((f) => f.name), theirs.parameters.bodyParameters.parameters.map((f) => f.name), 'same sidecar contract as reelsmith');
  }
  for (const n of ['TikTok Sidecar Upload', 'YouTube Upload']) {
    assert.equal(node(n).continueOnFail, true, n);
    assert.equal(node(n).retryOnFail, false, n);
  }
  const yt = node('YouTube Upload');
  assert.equal(yt.type, 'n8n-nodes-base.youTube');
  assert.equal(yt.parameters.resource, 'video');
  assert.equal(yt.parameters.operation, 'upload');
  assert.equal(yt.parameters.options.privacyStatus, 'unlisted', 'the first week is hidden');
  assert.equal(yt.parameters.title, '={{ $json.yt_title }}');
  assert.equal(yt.parameters.options.description, '={{ $json.yt_description }}');
  assert.equal(yt.parameters.binaryProperty, 'data');
  assert.deepEqual(Object.keys(yt.credentials), ['youTubeOAuth2Api']);
  assert.match(yt.credentials.youTubeOAuth2Api.id, /^REPLACE_[A-Z0-9_]+$/);
  assert.equal(yt.credentials.youTubeOAuth2Api.name, 'Ascendlore YouTube OAuth2');
  // Reachability: every node is wired, and Finalize is the only end.
  const targets = new Set(Object.values(wf.connections).flatMap((c) => c.main.flat().map((x) => x.node)));
  for (const n of wf.nodes) assert.ok(n.name === 'Schedule' || targets.has(n.name), `${n.name} unreachable`);
  assert.deepEqual(wf.nodes.filter((n) => !wf.connections[n.name]).map((n) => n.name), ['Finalize']);
  // Code: ascendlore paths only, one DRY_RUN switch, timeouts consistent.
  for (const n of wf.nodes.filter((x) => x.parameters.jsCode)) {
    const codeLines = n.parameters.jsCode.split('\n').filter((l) => !/^\s*\/\//.test(l));
    // The shared PVC root is reelsmith's mount point; nothing else in the code may name reelsmith.
    const naming = codeLines.filter((l) => /reelsmith/i.test(l));
    assert.ok(naming.every((l) => l.startsWith("const DATA_ROOT = '/data/reelsmith-inbox';")), `${n.name} refers to reelsmith outside the DATA_ROOT line: ${naming}`);
  }
  const common = fs.readFileSync(path.join(__dirname, 'common.jsCode.js'), 'utf8');
  assert.match(common, /const DATA_ROOT = '\/data\/reelsmith-inbox';/); // the shared PVC root, reelsmith's mount
  assert.match(common, /const INBOX = path\.join\(DATA_ROOT, 'ascendlore-inbox'\);/);
  assert.match(common, /const OWN_ROOT = path\.join\(DATA_ROOT, '\.ascendlore'\);/);
  assert.match(common, /const SLOT_DIR = path\.join\(OWN_ROOT, 'slots'\);/);
  assert.match(common, /const STATE_DIR = path\.join\(OWN_ROOT, 'state'\);/);
  assert.equal(h.CODE_FILES['Pick Due Clip'], 'pick-due-clip.jsCode.js');
  const stale = Number(/const STALE_ATTEMPT_MIN = (\d+);/.exec(common)[1]);
  assert.ok(stale * 60 > wf.settings.executionTimeout, 'an attempt must outlive the execution timeout before it is called interrupted');
  assert.ok(wf.settings.executionTimeout >= 780 + 600, 'room for a TikTok upload (780 s) and a YouTube upload');
  assert.equal(JSON.parse(text).nodes.filter((n) => /Pick Due Clip/.test(n.name)).length, 1);
  assert.equal(h.wf.settings.saveDataSuccessExecution, 'none', 'a successful run must not keep the clip bytes in execution data');
  assert.equal(h.wf.settings.saveDataErrorExecution, 'all', 'failed runs stay visible to the watchdog');
  assert.match(h.readSource('common.jsCode.js'), /const MAX_CLIP_MB = 150;/);
  for (const n of ['YouTube Upload', 'TikTok Sidecar Upload']) assert.equal(h.wf.nodes.find((x) => x.name === n).continueOnFail, true, n);
});

s.check('repo disclosure sweep passes on the workflow JSON and the shared prelude', () => {
  const repo = path.resolve(__dirname, '..', '..', '..');
  const sweep = path.join(repo, 'scripts', 'disclosure-sweep.sh');
  if (!fs.existsSync(sweep)) return;
  execFileSync('bash', [sweep, WORKFLOW_FILE, path.join(__dirname, 'common.jsCode.js')], { stdio: 'pipe' });
});

s.run();
