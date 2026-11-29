#!/usr/bin/env node
'use strict';
// Falsifiable checks for the Log Results node (scripts/log-results.jsCode.js):
// every outcome row of the plan's table, the atomic claim write, claim-before-
// alert ordering, alert failure -> thrown run, and the dry-run release.
//   node log-results.selfcheck.js   -> exit 0 on pass, 1 on any failure.
// NOTIFY_INFO ships false (only "posted", 400/413 clip faults and an unknown outcome are sent,
// plus the two owner gates NOTIFY_SESSION and NOTIFY_SIDECAR_DOWN, both shipped true). Checks
// that assert a message's text open the gate explicitly with `notify: true`; the
// gate-closed behaviour is checked from the shipped default (see "NOTIFY_INFO").
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const h = require('./selfcheck-harness');

const s = h.suite('log-results');
const TOKEN = 'planted-bot-token-0123456789';
const ENV = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '42' };
const CAPTION = 'CAPTION-SENTINEL never in alerts';
const T = '2026-10-17T12:00:00';

// Picks one real clip (live mode: claim + slot 0 marker) and returns the item.
async function picked({ live = true, filename = '01_clip.mp4' } = {}) {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: [{ filename, description: CAPTION }], mtime: '2026-10-15T10:00:00' });
  h.setNow(live ? T : '2026-10-17T09:00:00');
  const [item] = await h.runNode(h.loadNode('pick-due-clip.jsCode.js', { root, live }));
  assert.ok(item, 'fixture picked nothing');
  return { root, pick: item.json };
}

// notify: true (the default here) sets NOTIFY_INFO = true so a check can read the text of
// every message; notify: false runs the shipped default. session / sidecarDown: false turns
// that owner gate off (each ships true).
const SESSION_GATE = 'const NOTIFY_SESSION = true;';
const SIDECAR_DOWN_GATE = 'const NOTIFY_SIDECAR_DOWN = true;';
async function log(root, pick, response, { env = ENV, httpRequest, sast = '2026-10-17T12:05:00', logs, patch, notify = true, session = true, sidecarDown = true } = {}) {
  const sent = [];
  h.setNow(sast);
  const helpers = {
    httpRequest: httpRequest || (async (opts) => { sent.push(opts); return { ok: true }; }),
  };
  let code = h.loadNode('log-results.jsCode.js', { root });
  const gate = 'const NOTIFY_INFO = false;';
  assert.equal(code.split(gate).length, 2, 'NOTIFY_INFO default is not exactly one `false` constant');
  if (notify) code = code.replace(gate, 'const NOTIFY_INFO = true;');
  for (const [on, g] of [[session, SESSION_GATE], [sidecarDown, SIDECAR_DOWN_GATE]]) {
    assert.equal(code.split(g).length, 2, `${g} is not exactly one constant`);
    if (!on) code = code.replace(g, g.replace('true', 'false'));
  }
  if (patch) assert.equal(code.split(patch[0]).length, 2, 'patch target not found exactly once');
  const [out] = await h.runNode(patch ? code.replace(patch[0], patch[1]) : code, {
    input: [{ json: response }], nodes: { 'Pick Due Clip': [{ json: pick }] }, env, helpers, execId: '77', logs,
  });
  return { out: out.json, sent };
}

const http = (statusCode, body) => ({ statusCode, statusMessage: 'x', headers: {}, body });
const sidecar = (statusCode, code, extra = {}) => http(statusCode, {
  status: statusCode === 200 ? 'success' : 'error', code, error_id: 'err-123', message: 'SIDECAR-OUTPUT-TAIL', ...extra,
});
const transport = (code, message) => ({ error: { code, message, name: 'AxiosError' } });

function resultRows(pick) {
  const lines = fs.readFileSync(path.join(pick.jobDir, 'results.log.csv'), 'utf8').trim().split('\n');
  return { header: lines[0], rows: lines.slice(1).map((l) => l.split(',')) };
}

const THROTTLE = 'You are posting too fast. Take a rest.';
const KEY = 'jobA/01_clip.mp4';
const RETRY_TEXT = 'Reelsmith: TikTok refused it (not posted); it will be retried at a later slot (refusal 1 of 2).'
  + '\ncode: publish_rejected\nerror_id: err-123\nfile: 01_clip.mp4';
const FINAL_ALERT = /^Reelsmith: TikTok refused to publish it twice \(not posted\); it is set aside\.\ncode: publish_rejected\nerror_id: err-123\nfile: 01_clip\.mp4\nProbably this clip: re-export it, or leave it set aside; to retry, release the claim:\nssh homelab '[^\n]*'$/;
const PROVENANCE_ALERT = /^Reelsmith: the sidecar refused a clip that is not from a YouTube video with chapters \(not posted, will not be retried\)\.\ncode: provenance_rejected\nerror_id: err-123\nfile: 01_clip\.mp4\nKeep the clip set aside\. Only if its manifest \(source \/ segment_origin\) or the legacy job list was wrong: fix that first, then release the claim:\nssh homelab '[^\n]*'$/;
const statePath = (root) => path.join(root, '.state', 'retryable-failures.json');
// Writes the Log Results state file as it would be after earlier runs.
function seedState(root, state) {
  fs.mkdirSync(path.join(root, '.state'), { recursive: true });
  fs.writeFileSync(statePath(root), typeof state === 'string' ? state : JSON.stringify(state));
}

// [name, response, expected]
//   claim: final claim status, or null when the clip is released
//   slot: true when the slot marker survives
//   alert: RegExp the alert text must match, or null for no alert (NOTIFY_INFO open)
//   kept: true when the message is still sent with the shipped default (NOTIFY_INFO false)
const TABLE = [
  ['200 posted', sidecar(200, 'posted'), { kept: true, kind: 'posted', claim: 'posted', slot: true, alert: /^Reelsmith: uploaded as Only me\. Set it to Everyone in TikTok Studio[\s\S]*file: /, row: 'posted' }],
  ['409 duplicate', sidecar(409, 'duplicate'), { kind: 'posted_elsewhere', claim: 'posted_elsewhere', slot: false, alert: null, row: 'posted_elsewhere' }],
  ['409 ambiguous', sidecar(409, 'ambiguous'), { kind: 'needs_you', claim: 'needs_you', slot: false, alert: /^Reelsmith: a clip is blocked by an earlier upload that may have posted[\s\S]*code: ambiguous/, row: 'needs_you' }],
  ['401 auth_invalid', sidecar(401, 'auth_invalid'), { kept: true, kind: 'auth_invalid', claim: null, slot: false, alert: /^🔑[\s\S]*make refresh-cookies ACCOUNT=reelsmith[\s\S]*code: auth_invalid/, row: 'auth_invalid' }],
  ['400 bad_input', sidecar(400, 'bad_input'), { kept: true, kind: 'needs_you', claim: 'needs_you', slot: false, alert: /^Reelsmith: a clip was refused \(not posted[\s\S]*code: bad_input/, row: 'needs_you' }],
  ['413 too_large', sidecar(413, 'too_large'), { kept: true, kind: 'needs_you', claim: 'needs_you', slot: false, alert: /^Reelsmith: a clip was refused \(not posted[\s\S]*code: too_large/, row: 'needs_you' }],
  // The sidecar's provenance check refused it BEFORE any upload: set aside like a 400, never "unknown".
  ['422 provenance_rejected', sidecar(422, 'provenance_rejected'), { kept: true, kind: 'needs_you', claim: 'needs_you', slot: false, alert: PROVENANCE_ALERT, row: 'needs_you' }],
  ['429 daily_cap', sidecar(429, 'daily_cap'), { kind: 'daily_cap', claim: null, slot: true, alert: /^Reelsmith: today's upload cap is reached; clips wait for tomorrow \(this slot is used\)\.\ncode: daily_cap\nerror_id: err-123\nfile: 01_clip\.mp4$/, row: 'daily_cap' }],
  ['503 busy', sidecar(503, 'busy'), { kind: 'retryable', claim: null, slot: false, alert: null, row: 'retryable' }],
  ['503 clock_unsynced', sidecar(503, 'clock_unsynced'), { kind: 'retryable', claim: null, slot: false, alert: null, row: 'retryable' }],
  ['503 network_before_upload', sidecar(503, 'network_before_upload'), { kind: 'retryable', claim: null, slot: false, alert: null, row: 'retryable' }],
  ['503 paused', sidecar(503, 'paused'), { kind: 'retryable', claim: null, slot: false, alert: null, row: 'retryable' }],
  ['ECONNREFUSED', transport('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:8000'), { kind: 'retryable', claim: null, slot: false, alert: null, row: 'retryable' }],
  ['ENOTFOUND', transport('ENOTFOUND', 'getaddrinfo ENOTFOUND tiktok-sidecar'), { kind: 'retryable', claim: null, slot: false, alert: null, row: 'retryable' }],
  ['EAI_AGAIN', transport('EAI_AGAIN', 'getaddrinfo EAI_AGAIN tiktok-sidecar'), { kind: 'retryable', claim: null, slot: false, alert: null, row: 'retryable' }],
  ['connect timeout (ETIMEDOUT)', transport('ETIMEDOUT', 'connect ETIMEDOUT 127.0.0.1:8000'), { kind: 'retryable', claim: null, slot: false, alert: null, row: 'retryable' }],
  ['connect EHOSTUNREACH', transport('EHOSTUNREACH', 'connect EHOSTUNREACH 127.0.0.1:8000'), { kind: 'retryable', claim: null, slot: false, alert: null, row: 'retryable' }],
  ['ENETUNREACH (code only)', transport('ENETUNREACH', ''), { kind: 'retryable', claim: null, slot: false, alert: null, row: 'retryable' }],
  ['read ETIMEDOUT (after sending)', transport('ETIMEDOUT', 'read ETIMEDOUT'), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: etimedout/, row: 'failed' }],
  ['EPIPE', transport('EPIPE', 'write EPIPE'), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: epipe/, row: 'failed' }],
  ['HTTP timeout (ECONNABORTED)', transport('ECONNABORTED', 'timeout of 673000ms exceeded'), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: timeout/, row: 'failed' }],
  ['ECONNRESET', transport('ECONNRESET', 'socket hang up'), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: econnreset/, row: 'failed' }],
  // TikTok refused the post: not published, the slot stays used. The 1st refusal of a
  // clip releases it for a later slot; the 2nd (state: already refused once) sets it aside.
  ['502 publish_rejected', sidecar(502, 'publish_rejected', { tiktok_status_code: 5, tiktok_status_msg: null }), { kind: 'refused_retry', claim: null, slot: true, alert: new RegExp('^' + RETRY_TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'), row: 'refused_retry' }],
  ['502 publish_rejected, other TikTok text', sidecar(502, 'publish_rejected', { tiktok_status_msg: 'You are posting too fast.' }), { kind: 'refused_retry', claim: null, slot: true, alert: /^Reelsmith: TikTok refused it \(not posted\); it will be retried/, row: 'refused_retry' }],
  ['502 publish_rejected, 2nd refusal of the clip', sidecar(502, 'publish_rejected', { tiktok_status_code: 5 }), { state: { refusals: { [KEY]: 1 } }, kind: 'needs_you', claim: 'needs_you', slot: true, alert: FINAL_ALERT, row: 'needs_you' }],
  // Not the clip's fault: released for a later slot, this slot stays used, safety alert.
  ['502 publish_rejected, throttled', sidecar(502, 'publish_rejected', { tiktok_status_msg: THROTTLE }), { kind: 'deferred', claim: null, slot: true, alert: /^Reelsmith: TikTok says "posting too fast" \(not posted\)[\s\S]*released for a later slot; this slot stays used\.\ncode: publish_rejected\nerror_id: err-123\nfile: 01_clip\.mp4$/, row: 'deferred' }],
  ['502 signature_failed', sidecar(502, 'signature_failed'), { kind: 'deferred', claim: null, slot: true, alert: /^Reelsmith: the sidecar's signing helper failed \(not posted\)[\s\S]*released for a later slot; this slot stays used\.\ncode: signature_failed\nerror_id: err-123\nfile: 01_clip\.mp4$/, row: 'deferred' }],
  // Every other 502, and those codes on any other status, may have posted.
  ['502 other code', sidecar(502, 'upload_failed'), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: upload_failed/, row: 'failed' }],
  ['502 no JSON body', http(502, 'Bad Gateway'), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: http_502/, row: 'failed' }],
  ['500 publish_rejected', sidecar(500, 'publish_rejected', { tiktok_status_msg: THROTTLE }), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: publish_rejected/, row: 'failed' }],
  ['504 signature_failed', sidecar(504, 'signature_failed'), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: signature_failed/, row: 'failed' }],
  ['500 internal', sidecar(500, 'internal'), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: internal/, row: 'failed' }],
  ['504 timeout', sidecar(504, 'timeout'), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: timeout/, row: 'failed' }],
  // Only provenance_rejected makes a 422 a pre-upload refusal; any other 422 stays unexpected.
  ['422 other code', sidecar(422, 'unprocessable'), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: unprocessable/, row: 'failed' }],
  ['200 posting_disabled (real run, kill switch off)', http(200, { status: 'dry_run', code: 'posting_disabled' }), { kind: 'dry_run', claim: null, slot: false, alert: /^Reelsmith: the sidecar has POSTING_ENABLED=false while the workflow is live/, row: 'dry_run' }],
  ['read EHOSTUNREACH (established socket)', transport('EHOSTUNREACH', 'read EHOSTUNREACH'), { kept: true, kind: 'ambiguous', claim: 'failed', slot: true, alert: /outcome unknown[\s\S]*code: ehostunreach/, row: 'failed' }],
  ['EHOSTUNREACH (code only)', transport('EHOSTUNREACH', ''), { kind: 'retryable', claim: null, slot: false, alert: null, row: 'retryable' }],
];

for (const [name, response, want] of TABLE) {
  s.check(`outcome: ${name}`, async () => {
    const { root, pick } = await picked();
    if (want.state) seedState(root, want.state);
    const { out, sent } = await log(root, pick, response);
    assert.equal(out.outcome, want.kind);
    if (want.claim === null) assert.equal(h.exists(pick.claimPath), false, 'clip not released');
    else {
      const claim = h.readJson(pick.claimPath);
      assert.equal(claim.status, want.claim);
      assert.equal(claim.clip_key, 'jobA/01_clip.mp4');
    }
    assert.equal(h.exists(pick.slotMarker), want.slot, want.slot ? 'slot released' : 'slot kept');
    const { header, rows } = resultRows(pick);
    assert.equal(header, 'timestamp,filename,title,tiktok_post_id,tiktok_post_url,youtube_video_id,youtube_status,error,tiktok_status');
    assert.equal(rows.length, 1);
    assert.equal(rows[0][1], '01_clip.mp4');
    assert.equal(rows[0][8], want.row);
    if (want.alert) {
      assert.equal(sent.length, 1, 'expected one alert');
      assert.match(sent[0].body.text, want.alert);
    } else assert.equal(sent.length, 0, 'unexpected alert');
  });
}

// The shipped default: NOTIFY_INFO is false. Only "posted", a 400/413 clip fault, an
// unknown outcome and (NOTIFY_SESSION) the first auth_invalid are sent; every other row of
// the table stays silent, with the claim, slot, counters and result row exactly as when the
// gate is open. (A 503 is a first in a row here, under the sidecar-unavailable threshold.)
const names = ['read ETIMEDOUT (after sending)', 'EPIPE', 'HTTP timeout (ECONNABORTED)', 'ECONNRESET', '502 other code', '502 no JSON body',
  '500 publish_rejected', '504 signature_failed', '500 internal', '504 timeout', '422 other code', 'read EHOSTUNREACH (established socket)'];
const ALWAYS_SENT = TABLE.filter(([, , want]) => want.kept).map(([name]) => name);
s.check('NOTIFY_INFO ships false, NOTIFY_SESSION and NOTIFY_SIDECAR_DOWN true; sent: posted, 401, 400, 413, 422 provenance and every unknown outcome', () => {
  assert.deepEqual(ALWAYS_SENT, ['200 posted', '401 auth_invalid', '400 bad_input', '413 too_large', '422 provenance_rejected', ...names]);
  const src = fs.readFileSync(path.join(__dirname, 'log-results.jsCode.js'), 'utf8');
  assert.equal(src.split('const NOTIFY_INFO = false;').length, 2);
  assert.equal(src.split(SESSION_GATE).length, 2);
  assert.equal(src.split(SIDECAR_DOWN_GATE).length, 2);
  assert.equal(src.split("const SIDECAR_DOWN_CODES = ['network_before_upload', 'clock_unsynced'];").length, 2);
});

for (const [name, response, want] of TABLE) {
  s.check(`default (NOTIFY_INFO false): ${name} -> ${want.kept ? 'sent' : 'silent'}, state unchanged`, async () => {
    const open = await picked();
    const shut = await picked();
    for (const r of [open, shut]) if (want.state) seedState(r.root, want.state);
    const a = await log(open.root, open.pick, response);
    const b = await log(shut.root, shut.pick, response, { notify: false });
    if (want.kept) {
      assert.equal(b.sent.length, 1, 'the always-sent message is missing');
      assert.match(b.sent[0].body.text, want.alert);
    } else assert.equal(b.sent.length, 0, 'a gated message was sent: ' + (b.sent[0] && b.sent[0].body.text));
    assert.equal(b.out.alerted, want.kept === true);
    // Same outcome, rows, claim, slot and counters either way (the fixed clock and ids make them comparable).
    const bare = (o) => ({ ...o, alerted: null, jobDir: null, manifestPath: null }); // temp paths differ per root
    assert.deepEqual(bare(b.out), bare(a.out));
    assert.deepEqual(fs.readFileSync(path.join(shut.pick.jobDir, 'results.log.csv'), 'utf8'),
      fs.readFileSync(path.join(open.pick.jobDir, 'results.log.csv'), 'utf8'));
    assert.equal(h.exists(shut.pick.claimPath), h.exists(open.pick.claimPath));
    if (h.exists(open.pick.claimPath)) assert.deepEqual(h.readJson(shut.pick.claimPath), h.readJson(open.pick.claimPath));
    assert.equal(h.exists(shut.pick.slotMarker), h.exists(open.pick.slotMarker));
    // The once-a-day notice markers differ on purpose: a notice never sent is never marked.
    const stateOf = (r) => { const st = h.readJson(statePath(r.root)); for (const k of ['manifestAlertDay', 'dailyCapAlertDay', 'postingDisabledAlertDay']) delete st[k]; return st; };
    assert.deepEqual(stateOf(shut), stateOf(open));
  });
}

s.check('default: a gated message never needs Telegram: a failing or unconfigured send neither throws nor is attempted', async () => {
  let calls = 0;
  const fail = async () => { calls += 1; const e = new Error('x'); e.code = 'ECONNRESET'; throw e; };
  for (const response of [sidecar(502, 'publish_rejected', { tiktok_status_msg: THROTTLE }), sidecar(409, 'ambiguous'), sidecar(502, 'signature_failed'), sidecar(503, 'busy')]) {
    const { root, pick } = await picked();
    const r = await log(root, pick, response, { notify: false, httpRequest: fail });
    assert.equal(r.out.alerted, false);
    const nothing = await picked();
    await log(nothing.root, nothing.pick, response, { notify: false, env: {} }); // TELEGRAM_* unset: still no throw
  }
  assert.equal(calls, 0);
  // The always-sent ones still fail the run when they cannot be sent (400, unknown outcome) or are only logged (posted).
  const unknown = await picked();
  await assert.rejects(log(unknown.root, unknown.pick, sidecar(504, 'timeout'), { notify: false, httpRequest: fail }), /Telegram alert failed/);
  assert.equal(h.readJson(unknown.pick.claimPath).status, 'failed', 'claim recorded before the failed send');
  const bad = await picked();
  await assert.rejects(log(bad.root, bad.pick, sidecar(400, 'bad_input'), { notify: false, httpRequest: fail }), /Telegram alert failed/);
  const auth = await picked(); // NOTIFY_SESSION: a safety message, as live
  await assert.rejects(log(auth.root, auth.pick, sidecar(401, 'auth_invalid'), { notify: false, httpRequest: fail }), /Telegram alert failed/);
  assert.equal(h.readJson(statePath(auth.root)).authCount, 1, 'counter recorded before the failed send');
  const down = await picked(); // NOTIFY_SIDECAR_DOWN: a safety message too, as live
  for (let i = 1; i <= 2; i++) {
    reclaim(down.pick);
    await log(down.root, down.pick, sidecar(503, 'network_before_upload'), { notify: false, httpRequest: fail });
  }
  reclaim(down.pick);
  await assert.rejects(log(down.root, down.pick, sidecar(503, 'network_before_upload'), { notify: false, httpRequest: fail }), /Telegram alert failed/);
  assert.equal(h.readJson(statePath(down.root)).count, 3, 'counter recorded before the failed send');
  const logs = [];
  const ok = await picked();
  await log(ok.root, ok.pick, sidecar(200, 'posted'), { notify: false, httpRequest: fail, logs });
  assert.match(logs.join('\n'), /informational alert not sent/);
});

// The two owner gates (decision 2026-10-31) keep the live workflow's cadence and wording
// (git 178b7dd, n8n versionId daf5bb84, read from n8n on 2026-10-31): RETRY_ALERT_AFTER 3,
// AUTH_ALERT_AFTER 1, REALERT_EVERY 12, and these exact texts.
const LIVE_SESSION_TEXT = (n, code = 'auth_invalid') => `🔑 Reelsmith: TikTok session invalid (${n} in a row). Run \`make refresh-cookies ACCOUNT=reelsmith\` in tiktok-sidecar; clips wait and retry every 15 min.`
  + `\ncode: ${code}\nerror_id: err-123\nfile: 01_clip.mp4`;
const LIVE_SIDECAR_DOWN_TEXT = (n, code) => `Reelsmith: sidecar unavailable ${n} times in a row; clips are waiting.\ncode: ${code}\nerror_id: err-123\nfile: 01_clip.mp4`;
// Runs `response` n times in a row on one clip (each run re-claims it); returns the counts at which a message went out.
async function streak(response, n, opts = {}) {
  const { root, pick } = await picked();
  const at = [];
  for (let i = 1; i <= n; i++) {
    reclaim(pick);
    const { sent } = await log(root, pick, response, { notify: false, ...opts });
    assert.ok(sent.length <= 1, 'more than one message in a run');
    if (sent.length) at.push([i, sent[0].body.text]);
  }
  return at;
}

s.check('NOTIFY_SESSION: the first auth_invalid in a row, then every 12th, with the live wording; never more', async () => {
  const at = await streak(sidecar(401, 'auth_invalid'), 30);
  assert.deepEqual(at.map(([i]) => i), [1, 13, 25]);
  for (const [i, text] of at) {
    assert.equal(text, LIVE_SESSION_TEXT(i));
    assert.equal(/[<>&]/.test(text), false, 'breaks an HTML parse mode');
  }
});

s.check('NOTIFY_SIDECAR_DOWN: network_before_upload and clock_unsynced at the 3rd in a row, then every 12th, live wording', async () => {
  for (const code of ['network_before_upload', 'clock_unsynced']) {
    const at = await streak(sidecar(503, code), 30);
    assert.deepEqual(at.map(([i]) => i), [3, 15, 27], code);
    for (const [i, text] of at) {
      assert.equal(text, LIVE_SIDECAR_DOWN_TEXT(i, code));
      assert.equal(/[<>&]/.test(text), false, 'breaks an HTML parse mode');
    }
  }
});

s.check('the owner gates cover only their own outcomes: every other unavailable streak stays silent and keeps counting', async () => {
  for (const response of [sidecar(503, 'busy'), sidecar(503, 'paused'), http(503, 'Service Unavailable'), transport('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:8000')]) {
    const { root, pick } = await picked();
    for (let i = 1; i <= 15; i++) {
      reclaim(pick);
      const { out, sent } = await log(root, pick, response, { notify: false });
      assert.equal(out.retryCount, i);
      assert.equal(sent.length, 0, `unavailable alert at ${i}: ${sent[0] && sent[0].body.text}`);
    }
  }
  // As live, N counts the whole unavailable streak; the message goes out when the answer that
  // reaches a due count is one of the two codes.
  const mixed = await picked();
  const seq = [sidecar(503, 'busy'), sidecar(503, 'busy'), sidecar(503, 'network_before_upload')];
  const texts = [];
  for (const r of seq) { reclaim(mixed.pick); texts.push(...(await log(mixed.root, mixed.pick, r, { notify: false })).sent.map((x) => x.body.text)); }
  assert.deepEqual(texts, [LIVE_SIDECAR_DOWN_TEXT(3, 'network_before_upload')]);
  // ...and only that answer decides: two network_before_upload then busy sends nothing at 3
  // (live sent it); the README documents this.
  const quiet = await picked();
  for (const [i, r] of [sidecar(503, 'network_before_upload'), sidecar(503, 'network_before_upload'), sidecar(503, 'busy')].entries()) {
    reclaim(quiet.pick);
    const { out, sent } = await log(quiet.root, quiet.pick, r, { notify: false });
    assert.equal(out.retryCount, i + 1);
    assert.deepEqual(sent, [], `sent at ${i + 1}`);
  }
  // The 3rd needs_you in a row: a clip fault is always told; nothing else rides along.
  const needs = await picked();
  for (let i = 1; i <= 4; i++) {
    const r = await log(needs.root, needs.pick, sidecar(400, 'bad_input'), { notify: false });
    assert.equal(r.out.needsCount, i);
    assert.equal(r.sent.length, 1, 'a clip fault is always told');
  }
});

s.check('each owner gate off: its message goes silent and the counters still run; NOTIFY_INFO on still sends both', async () => {
  const off = await streak(sidecar(401, 'auth_invalid'), 14, { session: false });
  assert.deepEqual(off, []);
  const down = await streak(sidecar(503, 'network_before_upload'), 16, { sidecarDown: false });
  assert.deepEqual(down, []);
  // One gate off leaves the other on.
  assert.deepEqual((await streak(sidecar(401, 'auth_invalid'), 1, { sidecarDown: false })).map(([i]) => i), [1]);
  assert.deepEqual((await streak(sidecar(503, 'clock_unsynced'), 3, { session: false })).map(([i]) => i), [3]);
  // NOTIFY_INFO opens every message, with both owner gates off.
  assert.deepEqual((await streak(sidecar(401, 'auth_invalid'), 13, { notify: true, session: false })).map(([i]) => i), [1, 13]);
  assert.deepEqual((await streak(sidecar(503, 'busy'), 3, { notify: true, sidecarDown: false })).map(([i]) => i), [3]);
  const { root, pick } = await picked();
  for (let i = 1; i <= 3; i++) {
    reclaim(pick);
    const { out } = await log(root, pick, sidecar(401, 'auth_invalid'), { notify: false, session: false });
    assert.equal(out.authCount, i);
  }
});

s.check('default: a gated notice leaves its day unmarked, so it is sent once NOTIFY_INFO is on', async () => {
  const { root, pick } = await picked();
  const withErrors = { ...pick, manifestErrors: ['jobX: unterminated quoted field'] };
  const quiet = await log(root, withErrors, sidecar(200, 'posted'), { notify: false });
  assert.equal(quiet.sent.length, 1, 'only the posted notice');
  assert.match(quiet.sent[0].body.text, /^Reelsmith: uploaded as Only me/);
  assert.equal(quiet.sent[0].body.text.includes('manifest problem'), false, 'manifest notice leaked past the gate');
  assert.equal(h.readJson(statePath(root)).manifestAlertDay, undefined, 'day marked for a notice never sent');
  fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
  const loud = await log(root, withErrors, sidecar(409, 'duplicate'), { sast: '2026-10-17T15:05:00' });
  assert.equal(loud.sent.length, 1);
  assert.match(loud.sent[0].body.text, /^Reelsmith: 1 manifest problem\(s\)/);
  // The same for the daily cap and the kill switch.
  const cap = await picked();
  assert.equal((await log(cap.root, cap.pick, sidecar(429, 'daily_cap'), { notify: false })).sent.length, 0);
  assert.equal(h.readJson(statePath(cap.root)).dailyCapAlertDay, undefined);
  const off = await picked();
  assert.equal((await log(off.root, off.pick, http(200, { status: 'dry_run', code: 'posting_disabled' }), { notify: false })).sent.length, 0);
  assert.equal(h.readJson(statePath(off.root)).postingDisabledAlertDay, undefined);
});

s.check('default: a dry run keeps its [dry run] prefix on the sent messages and silences the rest', async () => {
  const d = await picked({ live: false });
  const bad = await log(d.root, d.pick, sidecar(400, 'bad_input'), { notify: false });
  assert.equal(bad.sent.length, 1);
  assert.match(bad.sent[0].body.text, /^\[dry run\] Reelsmith: a clip was refused/);
  const e = await picked({ live: false });
  assert.equal((await log(e.root, e.pick, sidecar(502, 'signature_failed'), { notify: false })).sent.length, 0);
  // NOTIFY_SESSION: the forced-failure dry run (go-live step 6, simulate=auth_invalid) is told, prefixed.
  const a = await picked({ live: false });
  const auth = await log(a.root, a.pick, sidecar(401, 'auth_invalid'), { notify: false });
  assert.equal(auth.sent.length, 1);
  assert.equal(auth.sent[0].body.text, '[dry run] ' + LIVE_SESSION_TEXT(1));
});

s.check('alerts: fixed text + code + error_id + filename only, <= 2000 chars, plain text', async () => {
  const { root, pick } = await picked();
  const long = { ...pick, filename: 'x'.repeat(2500) + '.mp4' };
  const twice = { refusals: { [KEY]: 1 } }; // the 2nd refusal: the alert carries the release command
  seedState(root, twice);
  const { sent } = await log(root, long, sidecar(502, 'publish_rejected', { caption: CAPTION }));
  const { text } = sent[0].body;
  assert.ok(text.length <= 2000, `alert is ${text.length} chars`);
  // a name the rules refuse (here a shell-quote breaker) never reaches the copy-paste command
  const hostile = { ...pick, filename: "x'; touch pwned; '.mp4" };
  seedState(root, twice);
  const quoted = (await log(root, hostile, sidecar(502, 'publish_rejected'))).sent[0].body.text;
  assert.match(quoted, /set aside/);
  assert.equal(quoted.includes('ssh homelab'), false, 'a refused name reached a shell command');
  for (const leak of [CAPTION, 'SIDECAR-OUTPUT-TAIL', TOKEN]) assert.ok(!quoted.includes(leak), 'alert leaks ' + leak);
  assert.equal(sent[0].body.parse_mode, undefined);
  for (const leak of [CAPTION, 'SIDECAR-OUTPUT-TAIL', TOKEN]) assert.ok(!text.includes(leak), 'alert leaks ' + leak);
  seedState(root, twice);
  const { sent: sent2 } = await log(root, pick, sidecar(502, 'publish_rejected'));
  assert.match(sent2[0].body.text, /code: publish_rejected\nerror_id: err-123\nfile: 01_clip\.mp4\n/);
  for (const leak of [CAPTION, 'SIDECAR-OUTPUT-TAIL', TOKEN]) assert.ok(!sent2[0].body.text.includes(leak), 'alert leaks ' + leak);
  assert.equal(sent2[0].url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  assert.equal(sent2[0].body.chat_id, '42');
});

s.check('needs_you / ambiguous alerts carry the exact claim-release command', async () => {
  const { root, pick } = await picked();
  const cmd = `ssh homelab 'microk8s kubectl -n n8n-live exec deploy/n8n-application-worker -- rm "${h.inboxOf(root)}/jobA/.claims/01_clip.mp4.json"'`;
  const amb = (await log(root, pick, sidecar(504, 'timeout'))).sent[0].body.text;
  assert.ok(amb.endsWith('\n' + cmd), amb);
  for (const outcome of ['posted', 'not_posted']) {
    assert.ok(amb.includes(`\nmake ledger-resolve ACCOUNT=reelsmith KEY='jobA/01_clip.mp4' OUTCOME=${outcome}\n`), outcome);
  }
  assert.equal(/OUTCOME=posted\|/.test(amb), false, 'a | in a command line pipes make into nothing');
  assert.match(amb, /refused with "no ledger rows" or "it is free", the upload never reached TikTok: go to 2\./);
  const blocked = (await log(root, pick, sidecar(409, 'ambiguous'))).sent[0].body.text;
  assert.ok(blocked.includes("make ledger-resolve ACCOUNT=reelsmith KEY='jobA/01_clip.mp4' OUTCOME=not_posted") && blocked.endsWith(cmd));
  const bad = (await log(root, pick, sidecar(400, 'bad_input'))).sent[0].body.text;
  assert.ok(bad.includes('Fix the clip') && !bad.includes('ledger-resolve') && bad.endsWith(cmd));
});

s.check('the longest allowed name (200 bytes, with spaces) keeps every command whole inside the cap', async () => {
  const name = 'a b'.repeat(65) + 'a.mp4';
  assert.equal(Buffer.byteLength(name), 200);
  const { root, pick } = await picked({ filename: name });
  const { text } = (await log(root, pick, sidecar(504, 'timeout'))).sent[0].body;
  assert.ok(text.length <= 2000, `${text.length} chars`);
  assert.ok(text.includes(`KEY='jobA/${name}' OUTCOME=not_posted`), 'a name with spaces must stay one KEY');
  assert.ok(text.endsWith(`/jobA/.claims/${name}.json"'`), 'command cut off');
});

s.check('no command is built from a job id or a name the rules refuse', async () => {
  const { root, pick } = await picked();
  const hostileDir = path.join(path.dirname(pick.jobDir), "jobA';touch pwned;'");
  fs.mkdirSync(hostileDir);
  const cases = [
    { ...pick, jobDir: hostileDir },
    { ...pick, filename: 'a'.repeat(250) + '.mp4' }, // NAME_RE allows it, but it is over 200 bytes
  ];
  for (const hostile of cases) {
    const { text } = (await log(root, hostile, sidecar(504, 'timeout'))).sent[0].body;
    assert.equal(text.includes('ssh homelab'), false, text);
    assert.equal(text.includes('ledger-resolve'), false, text);
    assert.equal(text.includes('pwned'), false, text);
  }
});

s.check('a 200-byte CJK name is recorded (short tmp name, no ENAMETOOLONG)', async () => {
  const name = 'a'.repeat(16) + '字'.repeat(60) + '.mp4';
  assert.equal(Buffer.byteLength(name), 200);
  const { root, pick } = await picked({ filename: name });
  await log(root, pick, sidecar(200, 'posted'));
  assert.equal(h.readJson(pick.claimPath).status, 'posted');
});

s.check('releases refuse a symlinked .claims or .slots (nothing deleted through it)', async () => {
  const os = require('os');
  const a = await picked();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
  fs.writeFileSync(path.join(elsewhere, '01_clip.mp4.json'), '{}');
  fs.rmSync(path.dirname(a.pick.claimPath), { recursive: true });
  fs.symlinkSync(elsewhere, path.dirname(a.pick.claimPath));
  await assert.rejects(log(a.root, a.pick, sidecar(503, 'busy')), /not a real directory/);
  assert.ok(h.exists(path.join(elsewhere, '01_clip.mp4.json')), 'claim deleted through the symlink');

  const b = await picked();
  const slots = path.dirname(b.pick.slotMarker);
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
  fs.renameSync(b.pick.slotMarker, path.join(other, path.basename(b.pick.slotMarker)));
  fs.rmSync(slots, { recursive: true });
  fs.symlinkSync(other, slots);
  await assert.rejects(log(b.root, b.pick, sidecar(503, 'busy')), /not a real directory/);
  assert.ok(h.exists(path.join(other, path.basename(b.pick.slotMarker))), 'slot marker deleted through the symlink');
});

s.check('manifest problems alert once per SAST day, as a count, and only once sent', async () => {
  const { root, pick } = await picked();
  const withErrors = { ...pick, manifestErrors: ['jobX: unterminated quoted field', 'jobA row 3: name too long'] };
  const reset = () => fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
  const fail = async () => { const e = new Error('x'); e.code = 'ECONNRESET'; throw e; };
  const logs = [];
  await log(root, withErrors, sidecar(409, 'duplicate'), { httpRequest: fail, logs }); // informational: no throw
  assert.match(logs.join('\n'), /informational alert not sent; the next run retries it/);
  assert.equal(h.readJson(pick.claimPath).status, 'posted_elsewhere');
  reset();
  const first = await log(root, withErrors, sidecar(409, 'duplicate'), { sast: '2026-10-17T15:05:00' });
  assert.equal(first.sent.length, 1, 'not retried after a failed send');
  assert.match(first.sent[0].body.text, /^Reelsmith: 2 manifest problem\(s\)/);
  assert.match(first.sent[0].body.text, /see \.state\/notices\.json/);
  assert.equal(/jobX|row 3|unterminated/.test(first.sent[0].body.text), false, 'manifest details leaked');
  reset();
  assert.equal((await log(root, withErrors, sidecar(409, 'duplicate'), { sast: '2026-10-17T18:05:00' })).sent.length, 0, 'twice in a day');
  reset();
  assert.equal((await log(root, withErrors, sidecar(409, 'duplicate'), { sast: '2026-10-18T12:05:00' })).sent.length, 1, 'next day');
  reset();
  assert.equal((await log(root, pick, sidecar(409, 'duplicate'), { sast: '2026-10-19T12:05:00' })).sent.length, 0, 'no problems');
});

s.check('a live workflow hitting the kill switch: released as before, told once a SAST day, never fails the run', async () => {
  const disabled = http(200, { status: 'dry_run', code: 'posting_disabled', caption: CAPTION, timeout_s: 250 });
  const { root, pick } = await picked();
  const run = async (sast, opts = {}) => {
    fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
    fs.writeFileSync(pick.slotMarker, JSON.stringify({ claimedAt: pick.claimedAt }));
    return log(root, pick, disabled, { sast, ...opts });
  };
  const fail = async () => { const e = new Error('x'); e.code = 'ETIMEDOUT'; throw e; };
  const logs = [];
  const failed = await run('2026-10-17T12:05:00', { httpRequest: fail, logs });
  assert.equal(failed.out.outcome, 'dry_run');
  assert.equal(h.exists(pick.claimPath), false, 'clip not released');
  assert.equal(h.exists(pick.slotMarker), false, 'slot not released');
  assert.equal(logs.length, 1);
  const sentAt = [];
  for (const t of ['2026-10-17T12:20:00', '2026-10-17T12:35:00', '2026-10-18T12:05:00']) {
    if ((await run(t)).sent.length) sentAt.push(t);
  }
  assert.deepEqual(sentAt, ['2026-10-17T12:20:00', '2026-10-18T12:05:00']);
  const dry = await picked({ live: false });
  assert.equal((await log(dry.root, dry.pick, disabled)).sent.length, 0, 'a dry-run deploy is not a live workflow');
});

s.check('daily cap: told once a SAST day (informational: a failed send is only logged and retried), clip released, slot kept', async () => {
  const { root, pick } = await picked();
  const run = async (sast, opts = {}) => {
    fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
    fs.writeFileSync(pick.slotMarker, JSON.stringify({ claimedAt: pick.claimedAt }));
    const r = await log(root, pick, sidecar(429, 'daily_cap'), { sast, ...opts });
    assert.equal(h.exists(pick.claimPath), false, `clip not released at ${sast}`);
    assert.equal(h.exists(pick.slotMarker), true, `slot freed at ${sast}`);
    return r;
  };
  const fail = async () => { const e = new Error('x'); e.code = 'ECONNRESET'; throw e; };
  const logs = [];
  await run('2026-10-17T12:05:00', { httpRequest: fail, logs }); // must not throw
  assert.match(logs.join('\n'), /informational alert not sent; the next run retries it/);
  const sentAt = [];
  for (const t of ['2026-10-17T15:05:00', '2026-10-17T18:05:00', '2026-10-18T12:05:00', '2026-10-18T15:05:00', '2026-10-18T18:05:00']) {
    const { sent } = await run(t);
    if (sent.length) {
      sentAt.push(t);
      assert.match(sent[0].body.text, /^Reelsmith: today's upload cap is reached/);
    }
  }
  assert.deepEqual(sentAt, ['2026-10-17T15:05:00', '2026-10-18T12:05:00']);
  assert.equal(h.readJson(path.join(root, '.state', 'retryable-failures.json')).dailyCapAlertDay, '2026-10-18');
});

s.check('a safety alert still fails the run when it cannot be sent, and leaves the daily notices unmarked', async () => {
  const { root, pick } = await picked();
  const withErrors = { ...pick, manifestErrors: ['jobX: unterminated quoted field'] };
  const fail = async () => { const e = new Error('x'); e.code = 'ECONNRESET'; throw e; };
  await assert.rejects(log(root, withErrors, sidecar(504, 'timeout'), { httpRequest: fail }), /Telegram alert failed/);
  assert.equal(h.readJson(path.join(root, '.state', 'retryable-failures.json')).manifestAlertDay, undefined);
});

s.check('needsCount restarts each SAST day and after a post', async () => {
  const { root, pick } = await picked();
  const step = async (response, sast) => {
    fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
    fs.writeFileSync(pick.slotMarker, JSON.stringify({ claimedAt: pick.claimedAt }));
    const r = await log(root, pick, response, { sast });
    return [r.out.needsCount, !h.exists(pick.slotMarker)];
  };
  assert.deepEqual(await step(sidecar(400, 'bad_input'), '2026-10-17T12:05:00'), [1, true]);
  assert.deepEqual(await step(sidecar(400, 'bad_input'), '2026-10-17T12:20:00'), [2, true]);
  assert.deepEqual(await step(sidecar(400, 'bad_input'), '2026-10-17T12:35:00'), [3, false]);
  assert.deepEqual(await step(sidecar(400, 'bad_input'), '2026-10-18T12:05:00'), [1, true], 'yesterday\'s streak carried over');
  assert.deepEqual(await step(sidecar(200, 'posted'), '2026-10-18T12:20:00'), [0, false]);
  assert.deepEqual(await step(sidecar(400, 'bad_input'), '2026-10-18T15:05:00'), [1, true]);
});

s.check('the claim is on disk with its outcome BEFORE the alert is sent', async () => {
  const { root, pick } = await picked();
  const seen = [];
  await log(root, pick, sidecar(400, 'bad_input'), {
    httpRequest: async () => { seen.push(h.readJson(pick.claimPath).status); return {}; },
  });
  assert.deepEqual(seen, ['needs_you'], 'every alert must see the recorded outcome');
});

s.check('a failed alert send fails the run, without the token, after recording', async () => {
  const { root, pick } = await picked();
  const boom = async (opts) => { const e = new Error(`request to ${opts.url} failed`); e.code = 'ECONNRESET'; throw e; };
  await assert.rejects(log(root, pick, sidecar(500, 'internal'), { httpRequest: boom }), (e) => {
    assert.match(e.message, /Telegram alert failed \(econnreset\)/);
    assert.ok(!e.message.includes(TOKEN), 'token leaked into the error');
    return true;
  });
  assert.equal(h.readJson(pick.claimPath).status, 'failed');
  assert.equal(resultRows(pick).rows.length, 1);
});

s.check('missing Telegram env fails the run instead of swallowing the alert', async () => {
  const { root, pick } = await picked();
  await assert.rejects(log(root, pick, sidecar(400, 'bad_input'), { env: {} }), /TELEGRAM_BOT_TOKEN/);
  assert.equal(h.readJson(pick.claimPath).status, 'needs_you');
});

s.check('atomic claim write: tmp + rename, no tmp left, refuses a symlinked .claims', async () => {
  const { root, pick } = await picked();
  const realRename = fs.renameSync;
  const renames = [];
  fs.renameSync = (a, b) => { renames.push([path.basename(a), path.basename(b)]); return realRename(a, b); };
  try {
    await log(root, pick, sidecar(200, 'posted'));
  } finally {
    fs.renameSync = realRename;
  }
  assert.ok(renames.some(([a, b]) => b === '01_clip.mp4.json' && /^\.tmp-77-\d+$/.test(a)), JSON.stringify(renames));
  assert.deepEqual(fs.readdirSync(path.dirname(pick.claimPath)), ['01_clip.mp4.json']);

  const second = await picked();
  const claims = path.dirname(second.pick.claimPath);
  const elsewhere = fs.mkdtempSync(path.join(require('os').tmpdir(), 'elsewhere-'));
  fs.rmSync(claims, { recursive: true });
  fs.symlinkSync(elsewhere, claims);
  await assert.rejects(log(second.root, second.pick, sidecar(200, 'posted')), /not a real directory/);
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'wrote through the symlink');
});

s.check('retryable: alert on the 3rd in a row, then every 12th; any other outcome resets', async () => {
  const { root, pick } = await picked();
  const alertsAt = [];
  for (let i = 1; i <= 16; i++) {
    fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
    const { out, sent } = await log(root, pick, sidecar(503, 'busy'));
    assert.equal(out.retryCount, i);
    if (sent.length) alertsAt.push(i);
  }
  assert.deepEqual(alertsAt, [3, 15]);
  fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
  await log(root, pick, sidecar(429, 'daily_cap'));
  fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
  const { out } = await log(root, pick, transport('ECONNREFUSED', 'connect ECONNREFUSED'));
  assert.equal(out.retryCount, 1, 'counter reset');
  assert.equal(h.readJson(path.join(root, '.state', 'retryable-failures.json')).count, 1);
});

s.check('auth_invalid: clip and slot released; alert on the 1st in a row, then every 12th; reset by any other outcome', async () => {
  const { root, pick } = await picked();
  const alertsAt = [];
  for (let i = 1; i <= 14; i++) {
    fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
    fs.writeFileSync(pick.slotMarker, JSON.stringify({ claimedAt: pick.claimedAt }));
    const { out, sent } = await log(root, pick, sidecar(401, 'auth_invalid'));
    assert.equal(out.authCount, i);
    assert.equal(h.exists(pick.claimPath), false, 'clip burned');
    assert.equal(h.exists(pick.slotMarker), false, 'slot burned');
    if (sent.length) {
      alertsAt.push(i);
      assert.match(sent[0].body.text, /^🔑 [\s\S]*make refresh-cookies ACCOUNT=reelsmith/);
      assert.equal(/delete|claim/i.test(sent[0].body.text), false, 'asks for a manual claim deletion');
    }
  }
  assert.deepEqual(alertsAt, [1, 13]);
  fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
  await log(root, pick, sidecar(503, 'busy'));
  fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
  const again = await log(root, pick, sidecar(401, 'auth_invalid'));
  assert.equal(again.out.authCount, 1, 'authCount not reset');
  assert.equal(again.sent.length, 1);
  assert.equal(h.readJson(path.join(root, '.state', 'retryable-failures.json')).count, 0, 'retry count not reset by auth_invalid');
});

s.check('needs_you streak: slot freed for the first 2 in a row, kept from the 3rd (with a contract hint); reset by any other outcome', async () => {
  const { root, pick } = await picked();
  const HINT = '3+ clips refused in a row: check the sidecar contract.';
  const step = async (response) => {
    fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
    fs.writeFileSync(pick.slotMarker, JSON.stringify({ claimedAt: pick.claimedAt }));
    const r = await log(root, pick, response);
    return { needs: r.out.needsCount, slotFreed: !h.exists(pick.slotMarker), hint: r.sent.length > 0 && r.sent[0].body.text.includes(HINT), alerts: r.sent.length };
  };
  const got = [];
  for (const response of [sidecar(400, 'bad_input'), sidecar(413, 'too_large'), sidecar(409, 'ambiguous'), sidecar(400, 'bad_input')]) got.push(await step(response));
  assert.deepEqual(got, [
    { needs: 1, slotFreed: true, hint: false, alerts: 1 },
    { needs: 2, slotFreed: true, hint: false, alerts: 1 },
    { needs: 3, slotFreed: false, hint: true, alerts: 1 },
    { needs: 4, slotFreed: false, hint: true, alerts: 1 },
  ]);
  await step(sidecar(200, 'posted'));
  assert.deepEqual(await step(sidecar(400, 'bad_input')), { needs: 1, slotFreed: true, hint: false, alerts: 1 }, 'streak not reset');
  assert.equal(h.readJson(path.join(root, '.state', 'retryable-failures.json')).needsCount, 1);
});

s.check('publish_rejected (1st or 2nd): never frees the slot, leaves needsCount as it is, no contract hint; deferred resets it', async () => {
  const { root, pick } = await picked();
  const HINT = '3+ clips refused in a row: check the sidecar contract.';
  const step = async (response) => {
    fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
    fs.writeFileSync(pick.slotMarker, JSON.stringify({ claimedAt: pick.claimedAt }));
    const r = await log(root, pick, response);
    return { needs: r.out.needsCount, slotFreed: !h.exists(pick.slotMarker), hint: r.sent.length > 0 && r.sent[0].body.text.includes(HINT) };
  };
  const rejected = sidecar(502, 'publish_rejected');
  const got = [];
  // each refusal pair: the 1st releases the clip, the 2nd sets it aside; a 400 in between
  for (const response of [rejected, rejected, sidecar(400, 'bad_input'), rejected, rejected, sidecar(400, 'bad_input'),
    rejected, rejected, sidecar(400, 'bad_input'), rejected, rejected]) {
    got.push(await step(response));
  }
  const kept = (needs) => ({ needs, slotFreed: false, hint: false });
  assert.deepEqual(got, [
    kept(0), kept(0),
    { needs: 1, slotFreed: true, hint: false },
    kept(1), kept(1),
    { needs: 2, slotFreed: true, hint: false },
    kept(2), kept(2),
    { needs: 3, slotFreed: false, hint: true },
    kept(3), kept(3),
  ]);
  assert.equal(h.readJson(path.join(root, '.state', 'retryable-failures.json')).needsCount, 3);
  for (const deferred of [sidecar(502, 'signature_failed'), sidecar(502, 'publish_rejected', { tiktok_status_msg: THROTTLE })]) {
    assert.deepEqual(await step(deferred), { needs: 0, slotFreed: false, hint: false });
    assert.equal(h.exists(pick.claimPath), false, 'deferred clip not released');
  }
});

// ---- TikTok refusals: retried once at a later slot, set aside at the 2nd ----

// Re-claims the clip as Pick Due Clip would for the next slot.
function reclaim(pick) {
  fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
  fs.writeFileSync(pick.slotMarker, JSON.stringify({ claimedAt: pick.claimedAt }));
}
const readRefusals = (root) => h.readJson(statePath(root)).refusals;
const REFUSED = sidecar(502, 'publish_rejected', { tiktok_status_code: 5, tiktok_status_msg: null });

s.check('refusal 1 of 2: clip released, slot kept, counted per clip, one info alert, needsCount and other state untouched', async () => {
  const { root, pick } = await picked();
  seedState(root, { needsCount: 2, needsDay: '2026-10-17', idleNoticeDay: '2026-10-16', manifestAlertDay: '2026-10-17' });
  const { out, sent } = await log(root, pick, REFUSED);
  assert.equal(out.outcome, 'refused_retry');
  assert.equal(out.status, 'refused_retry');
  assert.equal(h.exists(pick.claimPath), false, 'clip not released');
  assert.equal(h.exists(pick.slotMarker), true, 'slot freed');
  const state = h.readJson(statePath(root));
  assert.deepEqual(state.refusals, { [KEY]: 1 });
  assert.equal(state.retryAfter, KEY, 'Pick Due Clip is not told to retry it after another clip');
  assert.equal(state.needsCount, 2);
  assert.equal(out.needsCount, 2);
  assert.equal(state.idleNoticeDay, '2026-10-16', 'Pick Due Clip\'s marker lost');
  assert.equal(state.manifestAlertDay, '2026-10-17');
  const { rows } = resultRows(pick);
  assert.deepEqual([rows[0][7], rows[0][8]], ['publish_rejected err-123', 'refused_retry']);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.text, RETRY_TEXT);
});

s.check('refusal 1 of 2 is informational: an unsent notice is only logged; the outcome is recorded', async () => {
  const { root, pick } = await picked();
  const fail = async () => { const e = new Error('x'); e.code = 'ECONNRESET'; throw e; };
  const logs = [];
  const { out } = await log(root, pick, REFUSED, { httpRequest: fail, logs });
  assert.equal(out.outcome, 'refused_retry');
  assert.match(logs.join('\n'), /informational alert not sent/);
  assert.deepEqual(readRefusals(root), { [KEY]: 1 });
});

s.check('refusal 2 of 2: claim needs_you, slot kept, entry removed, one safety alert with the exact release command', async () => {
  const { root, pick } = await picked();
  await log(root, pick, REFUSED);
  reclaim(pick);
  const { out, sent } = await log(root, pick, REFUSED, { sast: '2026-10-17T15:05:00' });
  assert.equal(out.outcome, 'needs_you');
  assert.equal(h.readJson(pick.claimPath).status, 'needs_you');
  assert.equal(h.readJson(pick.claimPath).code, 'publish_rejected');
  assert.equal(h.exists(pick.slotMarker), true, 'slot freed');
  assert.deepEqual(readRefusals(root), {});
  assert.equal('retryAfter' in h.readJson(statePath(root)), false);
  assert.deepEqual(resultRows(pick).rows.map((r) => r[8]), ['refused_retry', 'needs_you']);
  const cmd = `ssh homelab 'microk8s kubectl -n n8n-live exec deploy/n8n-application-worker -- rm "${h.inboxOf(root)}/jobA/.claims/01_clip.mp4.json"'`;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.text, 'Reelsmith: TikTok refused to publish it twice (not posted); it is set aside.'
    + '\ncode: publish_rejected\nerror_id: err-123\nfile: 01_clip.mp4'
    + '\nProbably this clip: re-export it, or leave it set aside; to retry, release the claim:\n' + cmd);
});

s.check('refusal 2 of 2 is a safety alert: an unsent one fails the run after the claim is settled', async () => {
  const { root, pick } = await picked();
  seedState(root, { refusals: { [KEY]: 1 } });
  const fail = async () => { const e = new Error('x'); e.code = 'ECONNRESET'; throw e; };
  await assert.rejects(log(root, pick, REFUSED, { httpRequest: fail }), /Telegram alert failed/);
  assert.equal(h.readJson(pick.claimPath).status, 'needs_you');
  assert.deepEqual(readRefusals(root), {});
});

s.check('refusals: two clips are counted independently', async () => {
  const { root, pick } = await picked();
  const other = { ...pick, clip_key: 'jobA/02_clip.mp4', filename: '02_clip.mp4', claimPath: path.join(path.dirname(pick.claimPath), '02_clip.mp4.json') };
  const run = async (p, response, sast) => { reclaim(p); return (await log(root, p, response, { sast })).out.outcome; };
  assert.equal(await run(pick, REFUSED, '2026-10-17T12:05:00'), 'refused_retry');
  assert.equal(await run(other, REFUSED, '2026-10-17T15:05:00'), 'refused_retry');
  assert.deepEqual(readRefusals(root), { [KEY]: 1, 'jobA/02_clip.mp4': 1 });
  assert.equal(await run(pick, REFUSED, '2026-10-17T18:05:00'), 'needs_you');
  assert.deepEqual(readRefusals(root), { 'jobA/02_clip.mp4': 1 });
  assert.equal(await run(other, sidecar(200, 'posted'), '2026-10-18T12:05:00'), 'posted');
  assert.deepEqual(readRefusals(root), {});
});

s.check('refusals: a final outcome clears the count; a released outcome keeps it, so the next refusal is the 2nd', async () => {
  const final = [['posted', sidecar(200, 'posted')], ['posted_elsewhere', sidecar(409, 'duplicate')],
    ['ambiguous', sidecar(504, 'timeout')], ['needs_you', sidecar(400, 'bad_input')]];
  for (const [name, response] of final) {
    const { root, pick } = await picked();
    await log(root, pick, REFUSED);
    reclaim(pick);
    await log(root, pick, response, { sast: '2026-10-17T15:05:00' });
    assert.deepEqual(readRefusals(root), {}, `${name} did not clear the count`);
    assert.equal('retryAfter' in h.readJson(statePath(root)), false, `${name} did not clear retryAfter`);
    reclaim(pick);
    assert.equal((await log(root, pick, REFUSED, { sast: '2026-10-17T18:05:00' })).out.outcome, 'refused_retry', name);
  }
  const released = [['throttled', sidecar(502, 'publish_rejected', { tiktok_status_msg: THROTTLE })],
    ['signature_failed', sidecar(502, 'signature_failed')], ['retryable', sidecar(503, 'busy')],
    ['auth_invalid', sidecar(401, 'auth_invalid')], ['daily_cap', sidecar(429, 'daily_cap')]];
  for (const [name, response] of released) {
    const { root, pick } = await picked();
    await log(root, pick, REFUSED);
    reclaim(pick);
    await log(root, pick, response, { sast: '2026-10-17T15:05:00' });
    assert.deepEqual(readRefusals(root), { [KEY]: 1 }, `${name} changed the count`);
    assert.equal(h.readJson(statePath(root)).retryAfter, KEY, `${name} cleared retryAfter`);
    reclaim(pick);
    const { out } = await log(root, pick, REFUSED, { sast: '2026-10-17T18:05:00' });
    assert.equal(out.outcome, 'needs_you', `after ${name} the next refusal is not the 2nd`);
    assert.equal(h.readJson(pick.claimPath).status, 'needs_you');
  }
});

s.check('refusals: a dry run never reads, counts or changes them', async () => {
  const { root, pick } = await picked({ live: false });
  const seeded = { refusals: { [KEY]: 1, 'jobB/x.mp4': 1 }, retryAfter: 'jobB/x.mp4', needsDay: '2026-10-17' };
  seedState(root, seeded);
  const { out, sent } = await log(root, pick, REFUSED);
  assert.equal(out.outcome, 'needs_you', 'a dry run keeps the old outcome');
  assert.equal(h.exists(pick.claimPath), false, 'a dry run releases the clip');
  assert.deepEqual(readRefusals(root), seeded.refusals);
  assert.equal(h.readJson(statePath(root)).retryAfter, 'jobB/x.mp4');
  assert.equal(sent[0].body.text, '[dry run] Reelsmith: TikTok refused to publish it (not posted) (dry run: the clip is released).'
    + '\ncode: publish_rejected\nerror_id: err-123\nfile: 01_clip.mp4');
  fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
  await log(root, pick, sidecar(200, 'posted'));
  assert.deepEqual(readRefusals(root), seeded.refusals, 'a dry-run post cleared a live count');
  assert.equal(h.readJson(statePath(root)).retryAfter, 'jobB/x.mp4', 'a dry-run post cleared the live flag');
  const fresh = await picked({ live: false });
  await log(fresh.root, fresh.pick, REFUSED);
  assert.equal('refusals' in h.readJson(statePath(fresh.root)), false);
  assert.equal('retryAfter' in h.readJson(statePath(fresh.root)), false);
});

s.check('refusals: only the newest 50 clips are kept', async () => {
  const many = {};
  for (let i = 0; i < 52; i++) many[`jobZ/c${String(i).padStart(2, '0')}.mp4`] = 1;
  const a = await picked();
  seedState(a.root, { refusals: many });
  await log(a.root, a.pick, REFUSED);
  const keysA = Object.keys(readRefusals(a.root));
  assert.equal(keysA.length, 50);
  assert.equal(keysA[49], KEY, 'the new refusal is not the newest');
  assert.equal(keysA[0], 'jobZ/c03.mp4', 'not the oldest dropped first');
  const b = await picked();
  seedState(b.root, { refusals: many });
  await log(b.root, b.pick, sidecar(200, 'posted'));
  const keysB = Object.keys(readRefusals(b.root));
  assert.deepEqual([keysB.length, keysB[0], keysB[49]], [50, 'jobZ/c02.mp4', 'jobZ/c51.mp4']);
});

s.check('refusals: a retried refusal moves the clip to the newest place (checked with a limit of 3)', async () => {
  const { root, pick } = await picked();
  seedState(root, { refusals: { [KEY]: 1, 'jobB/x.mp4': 1 } });
  const { out } = await log(root, pick, REFUSED, { patch: ['const REFUSAL_LIMIT = 2;', 'const REFUSAL_LIMIT = 3;'] });
  assert.equal(out.outcome, 'refused_retry');
  assert.equal(JSON.stringify(readRefusals(root)), JSON.stringify({ 'jobB/x.mp4': 1, [KEY]: 2 }));
});

s.check('retryAfter: only a counted refusal sets it (never throttling or a signing failure); junk is dropped', async () => {
  for (const response of [sidecar(502, 'publish_rejected', { tiktok_status_msg: THROTTLE }), sidecar(502, 'signature_failed')]) {
    const { root, pick } = await picked();
    await log(root, pick, response);
    assert.equal('retryAfter' in h.readJson(statePath(root)), false, response.body.code);
  }
  for (const junk of [5, 'noslash', ['jobA/01_clip.mp4'], null]) {
    const { root, pick } = await picked();
    seedState(root, { retryAfter: junk });
    await log(root, pick, sidecar(503, 'busy'));
    assert.equal('retryAfter' in h.readJson(statePath(root)), false, JSON.stringify(junk));
  }
  const { root, pick } = await picked();
  seedState(root, { retryAfter: 'jobB/x.mp4' });
  await log(root, pick, REFUSED);
  assert.equal(h.readJson(statePath(root)).retryAfter, KEY, 'a new refusal does not overwrite the flag');
});

s.check('retryAfter: other clips\' set-asides keep it; a post, or the flagged clip\'s own final outcome, drops it', async () => {
  const { root, pick } = await picked();
  const other = { ...pick, clip_key: 'jobA/02_clip.mp4', filename: '02_clip.mp4', claimPath: path.join(path.dirname(pick.claimPath), '02_clip.mp4.json') };
  const flag = () => h.readJson(statePath(root)).retryAfter;
  const run = async (p, response) => { reclaim(p); await log(root, p, response); return flag(); };
  assert.equal(await run(pick, REFUSED), KEY);
  assert.equal(await run(other, sidecar(400, 'bad_input')), KEY, 'a 400 on another clip (slot freed) dropped the flag');
  assert.equal(await run(other, sidecar(409, 'duplicate')), KEY, 'a 409 duplicate on another clip dropped the flag');
  assert.equal(await run(other, sidecar(504, 'timeout')), KEY, 'an ambiguous outcome on another clip dropped the flag');
  assert.equal(await run(other, sidecar(200, 'posted')), undefined, 'a post did not drop the flag');
  // the flagged clip's own final outcome (here its 2nd refusal) drops it too
  const second = await picked();
  seedState(second.root, { refusals: { [KEY]: 1 }, retryAfter: KEY });
  await log(second.root, second.pick, REFUSED);
  assert.equal('retryAfter' in h.readJson(statePath(second.root)), false, 'the flagged clip\'s final refusal did not drop the flag');
});

s.check('refusals: a clip without a <job>/<file> key is set aside at once (never retried without a count)', async () => {
  for (const key of ['', 'noslash.mp4', undefined]) {
    const { root, pick } = await picked();
    const { out, sent } = await log(root, { ...pick, clip_key: key }, REFUSED);
    assert.equal(out.outcome, 'needs_you', String(key));
    assert.equal(h.readJson(pick.claimPath).status, 'needs_you');
    assert.deepEqual(readRefusals(root), {});
    assert.equal('retryAfter' in h.readJson(statePath(root)), false);
    assert.equal(sent[0].body.text.includes('twice'), false, 'refused once, not twice');
  }
});

s.check('refusals: a malformed map never throws and reads as empty (junk entries dropped)', async () => {
  const cases = ['[1, 2]', '"x"', 'null', '5', `{"${KEY}": -3}`, `{"${KEY}": "1"}`, `{"${KEY}": 1e308}`, `{"${KEY}": 1e999}`,
    `{"${KEY}": 1.5}`, `{"${KEY}": "NaN"}`, `{"${KEY}": 0}`, '{"__proto__": 1, "constructor": 1, "noslash": 1}'];
  for (const raw of cases) {
    const { root, pick } = await picked();
    seedState(root, `{"refusals": ${raw}, "idleNoticeDay": "2026-10-16"}`);
    const { out } = await log(root, pick, REFUSED);
    assert.equal(out.outcome, 'refused_retry', raw);
    const state = h.readJson(statePath(root));
    assert.equal(JSON.stringify(state.refusals), JSON.stringify({ [KEY]: 1 }), raw);
    assert.equal(state.idleNoticeDay, '2026-10-16', raw);
  }
});

s.check('deferred alerts are safety alerts: an unsent one fails the run, after the clip is released', async () => {
  const fail = async () => { const e = new Error('x'); e.code = 'ECONNRESET'; throw e; };
  for (const response of [sidecar(502, 'signature_failed'), sidecar(502, 'publish_rejected', { tiktok_status_msg: THROTTLE })]) {
    const { root, pick } = await picked();
    await assert.rejects(log(root, pick, response, { httpRequest: fail }), /Telegram alert failed/);
    assert.equal(h.exists(pick.claimPath), false, 'clip not released before the alert');
    assert.equal(h.exists(pick.slotMarker), true, 'slot freed');
  }
});

s.check('dry run: released claim (no slot), dry_run row, even for simulate=auth_invalid, 400 or 500', async () => {
  const { root, pick } = await picked({ live: false });
  assert.equal(pick.slotMarker, null);
  const ok = await log(root, pick, http(200, { status: 'dry_run', code: 'dry_run', caption: CAPTION, timeout_s: 250 }));
  assert.equal(ok.out.outcome, 'dry_run');
  assert.equal(h.exists(pick.claimPath), false);
  assert.equal(ok.sent.length, 0);

  fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
  const sim = await log(root, pick, sidecar(401, 'auth_invalid'));
  assert.equal(h.exists(pick.claimPath), false, 'dry-run 401 must not strand the clip');
  assert.match(sim.sent[0].body.text, /^\[dry run\] 🔑/);
  // a dry run never uploads, so "needs you" and "ambiguous" answers release the clip too
  for (const response of [sidecar(400, 'bad_input'), sidecar(500, 'internal')]) {
    fs.writeFileSync(pick.claimPath, JSON.stringify({ status: 'claimed' }));
    const r = await log(root, pick, response);
    assert.equal(h.exists(pick.claimPath), false, `dry-run ${response.statusCode} must not strand the clip`);
    assert.match(r.sent[0].body.text, /^\[dry run\] /);
    assert.equal(r.sent[0].body.text.includes('ssh homelab'), false, 'asks to release a claim a dry run already released');
  }
  const { rows } = resultRows(pick);
  assert.deepEqual(rows.map((r) => r[8]), ['dry_run', 'auth_invalid', 'needs_you', 'ambiguous']);
  assert.equal(h.listSlots(root).length, 0);
});

s.check('provenance_rejected: never the unknown-outcome path, no ledger steps, claim kept as needs_you with its code', async () => {
  const { root, pick } = await picked();
  const { out, sent } = await log(root, pick, sidecar(422, 'provenance_rejected'), { notify: false });
  assert.equal(out.outcome, 'needs_you');
  assert.equal(out.code, 'provenance_rejected');
  assert.equal(out.clipReleased, false);
  const claim = h.readJson(pick.claimPath);
  assert.equal(claim.status, 'needs_you');
  assert.equal(claim.code, 'provenance_rejected');
  assert.equal(claim.http_status, 422);
  assert.equal(sent.length, 1, 'the owner is told');
  const text = sent[0].body.text;
  for (const banned of ['outcome unknown', 'may have posted', 'ledger-resolve', 'Check TikTok']) {
    assert.equal(text.includes(banned), false, `provenance alert says "${banned}"`);
  }
  assert.match(text, /Keep the clip set aside\. Only if its manifest/);
  assert.ok(text.endsWith(`rm "${h.inboxOf(root)}/jobA/.claims/01_clip.mp4.json"'`), text);
  assert.deepEqual(resultRows(pick).rows.map((r) => [r[7], r[8]]), [['provenance_rejected err-123', 'needs_you']]);
});

s.check('provenance_rejected: the refused clip is never picked again; the freed slot goes to the next clip', async () => {
  const root = h.makeRoot();
  h.addJob(root, 'jobA', { rows: [{ filename: '01_clip.mp4', description: CAPTION }, { filename: '02_clip.mp4', description: CAPTION }], mtime: '2026-10-15T10:00:00' });
  const picks = [];
  for (const t of ['12:00', '12:15', '12:30', '12:45', '13:00', '15:00', '15:15', '18:00', '18:15']) {
    h.setNow(`2026-10-17T${t}:00`);
    const [item] = await h.runNode(h.loadNode('pick-due-clip.jsCode.js', { root, live: true }));
    if (!item) continue;
    picks.push(item.json.clip_key);
    await log(root, item.json, sidecar(422, 'provenance_rejected'), { sast: `2026-10-17T${t}:05` });
  }
  assert.deepEqual(picks, ['jobA/01_clip.mp4', 'jobA/02_clip.mp4'], 'a refused clip was picked again');
  assert.deepEqual(h.listClaims(root).map((c) => [c.file, c.data.status]).sort(), [['01_clip.mp4.json', 'needs_you'], ['02_clip.mp4.json', 'needs_you']]);
});

s.check('a real "posted" answer is kept even if the run was a dry run', async () => {
  const { root, pick } = await picked({ live: false });
  await log(root, pick, sidecar(200, 'posted'));
  assert.equal(h.readJson(pick.claimPath).status, 'posted');
});

s.check('an old 8-column results.log.csv keeps its header and gets 9-cell rows', async () => {
  const { root, pick } = await picked();
  const oldHeader = 'timestamp,filename,title,tiktok_post_id,tiktok_post_url,youtube_video_id,youtube_status,error\n';
  const oldRow = '2026-06-01T00:00:00Z,old.mp4,t,,,,unknown,\n';
  fs.writeFileSync(path.join(pick.jobDir, 'results.log.csv'), oldHeader + oldRow);
  await log(root, pick, sidecar(200, 'posted'));
  const text = fs.readFileSync(path.join(pick.jobDir, 'results.log.csv'), 'utf8');
  assert.ok(text.startsWith(oldHeader + oldRow), 'header or earlier rows rewritten');
  const added = text.slice((oldHeader + oldRow).length).trim().split(',');
  assert.equal(added.length, 9);
  assert.equal(added[8], 'posted');
});

s.check('results.log.csv keeps the live columns and escapes like the live node', async () => {
  const { root, pick } = await picked();
  const odd = { ...pick, title: 'Quote "this", ok' };
  await log(root, odd, sidecar(200, 'posted'));
  const text = fs.readFileSync(path.join(pick.jobDir, 'results.log.csv'), 'utf8');
  assert.ok(text.startsWith('timestamp,filename,title,tiktok_post_id,tiktok_post_url,youtube_video_id,youtube_status,error,'));
  assert.ok(text.includes(',"Quote ""this"", ok",'));
});

// ---- grouped inbox: INBOX/YouTube Videos/<job> -----------------------------------------------

async function pickedGrouped({ filename = '01_clip.mp4', group = 'YouTube Videos', job = 'jobG' } = {}) {
  const root = h.makeRoot();
  h.addJob(root, job, { rows: [{ filename, description: CAPTION }], mtime: '2026-10-15T10:00:00', group });
  h.setNow(T);
  const [item] = await h.runNode(h.loadNode('pick-due-clip.jsCode.js', { root, live: true }));
  assert.ok(item, 'fixture picked nothing');
  return { root, pick: item.json };
}

s.check('grouped job: the claim-release command names the grouped folder, quoted, while the ledger KEY stays bare', async () => {
  const name = 'Wait... what 01.mp4';
  const { root, pick } = await pickedGrouped({ filename: name });
  const rm = `ssh homelab 'microk8s kubectl -n n8n-live exec deploy/n8n-application-worker -- rm "${h.inboxOf(root)}/YouTube Videos/jobG/.claims/${name}.json"'`;
  const amb = (await log(root, pick, sidecar(504, 'timeout'))).sent[0].body.text;
  assert.ok(amb.endsWith('\n' + rm), amb);
  assert.ok(amb.includes(`make ledger-resolve ACCOUNT=reelsmith KEY='jobG/${name}' OUTCOME=posted\n`), 'ledger key is the bare <job>/<file>');
  assert.equal(amb.includes("KEY='YouTube Videos"), false, 'the group leaked into the ledger key');
  const bad = (await log(root, pick, sidecar(400, 'bad_input'))).sent[0].body.text;
  assert.ok(bad.endsWith('\n' + rm), bad);
  const refused = (await log(root, pick, sidecar(409, 'ambiguous'))).sent[0].body.text;
  assert.ok(refused.endsWith('\n' + rm), refused);
});

s.check('grouped job: claim, result row and counters are written in the grouped folder and the bare key', async () => {
  const { root, pick } = await pickedGrouped();
  const { out } = await log(root, pick, sidecar(200, 'posted'));
  assert.equal(out.clip_key, 'jobG/01_clip.mp4');
  assert.equal(out.jobDir, pick.jobDir);
  assert.ok(pick.jobDir.endsWith(path.join('YouTube Videos', 'jobG')));
  const claim = h.readJson(pick.claimPath);
  assert.equal(claim.status, 'posted');
  assert.equal(claim.clip_key, 'jobG/01_clip.mp4');
  assert.deepEqual(resultRows(pick).rows.map((r) => r[1]), ['01_clip.mp4']);
  assert.equal(h.exists(path.join(h.inboxOf(root), 'jobG')), false, 'no flat folder appears');
});

s.check('grouped job: a job folder outside flat / YouTube Videos/<job> (TikTok Videos, deeper, outside the inbox) gets no shell command', async () => {
  const { root, pick } = await pickedGrouped();
  const inbox = h.inboxOf(root);
  const dirs = [
    path.join(inbox, 'YouTube Videos', 'extra', 'jobG'),
    path.join(inbox, 'TikTok Videos', 'jobG'),
    path.join(inbox, 'Facebook Videos', 'jobG'),
    path.join(root, 'jobG'), // beside the inbox
  ];
  for (const jobDir of dirs) {
    fs.mkdirSync(jobDir, { recursive: true });
    const { sent } = await log(root, { ...pick, jobDir }, sidecar(504, 'timeout'));
    assert.equal(sent.length, 1, jobDir);
    const text = sent[0].body.text;
    assert.equal(text.includes('ssh homelab'), false, text);
    assert.equal(text.includes('ledger-resolve'), false, text);
    assert.match(text, /delete the clip's claim file under \.claims\//);
  }
});

s.run();
