// Record TikTok: turns the sidecar's answer into ONE outcome for the attempt that Prepare
// TikTok recorded: posted (a 409 duplicate means the sidecar ledger already has it: posted),
// deferred (the sidecar refused before anything reached TikTok: not an attempt, retried hourly,
// one alert), failed (retried later, up to 3 attempts; refusals that can never succeed end it
// at once) or ambiguous (may be live: never retried by n8n, alerted once). Never throws: Finalize fails
// the execution at the end. Canonical source: scripts/record-tiktok.jsCode.js.
// @include common.jsCode.js

const prep = $('Prepare TikTok').first().json;
const res = $input.first().json || {};
const errors = [...(prep.errors || [])];

function parseBody(body) {
  if (body && typeof body === 'object') return body;
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (e) {
      // not JSON: classified by HTTP status alone
    }
  }
  return {};
}

// continueOnFail turns a transport failure into {error}. Connect and DNS errors never sent the
// request (deferred: the sidecar is unreachable, nothing reached TikTok); anything later may
// have posted (ambiguous).
function transportFailure(err) {
  const e = (err && typeof err === 'object') ? err : { message: String(err) };
  const code = String(e.code || (e.cause && e.cause.code) || '').toUpperCase();
  const message = String(e.message || e.description || '');
  if (/^(connect|getaddrinfo) /.test(message) || (!message && ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENOTFOUND', 'EAI_AGAIN'].includes(code))) {
    return { kind: 'deferred', code: safeCode(code.toLowerCase()) || 'connect_error' };
  }
  if (code === 'ECONNABORTED' || /timeout of \d+ms exceeded/i.test(message)) return { kind: 'ambiguous', code: 'timeout' };
  return { kind: 'ambiguous', code: safeCode(code.toLowerCase()) || 'request_error' };
}

// The sidecar says when it will be back on a pause: `paused_until`, ISO 8601 (tiktok-sidecar
// service.py: RefusedError(Code.PAUSED, paused_until=...)). Anything else is ignored.
function pausedUntil(body) {
  const ms = typeof body.paused_until === 'string' ? Date.parse(body.paused_until) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

// -> {kind: posted | dry_run | deferred | failed | ambiguous, code, permanent?, until?}
//   deferred: refused before anything reached TikTok (503 paused/busy/clock_unsynced/network,
//   401, 429, posting disabled, signing failure): not an attempt, retried hourly.
//   failed: counts against the 3 attempts; 400/413/422 can never succeed and end it at once.
//   ambiguous: may be live (timeout, 500, any status we do not know): never retried by n8n.
function classify(r) {
  if (r.statusCode === undefined && r.error !== undefined) return transportFailure(r.error);
  const status = Number(r.statusCode);
  const body = parseBody(r.body);
  const code = safeCode(body.code);
  if (status === 200) {
    if (body.status === 'success' && body.code === 'posted') return { kind: 'posted', code: 'posted' };
    if (body.status === 'dry_run') return { kind: 'dry_run', code: code || 'dry_run' };
    return { kind: 'ambiguous', code: 'unexpected_200' };
  }
  if (status === 409) return code === 'duplicate' ? { kind: 'posted', code: 'duplicate' } : { kind: 'ambiguous', code: 'blocked_by_ledger' };
  if (status === 401) return { kind: 'deferred', code: 'auth_invalid' };
  if (status === 400) return { kind: 'failed', code: 'bad_input', permanent: true };
  if (status === 413) return { kind: 'failed', code: 'too_large', permanent: true };
  if (status === 422) return { kind: 'failed', code: code || 'rejected', permanent: true };
  if (status === 429) return { kind: 'deferred', code: 'daily_cap' };
  if (status === 503) return { kind: 'deferred', code: code || 'unavailable', until: pausedUntil(body) };
  if (status === 502 && code === 'publish_rejected') return { kind: 'failed', code };
  if (status === 502 && code === 'signature_failed') return { kind: 'deferred', code };
  return { kind: 'ambiguous', code: 'http_' + (Number.isFinite(status) ? status : 'unknown') };
}

let result = null;
try {
  const outcome = classify(res);
  if (prep.dryRun === true) {
    // A dry run records nothing, whatever the sidecar said.
    result = { platform: 'tiktok', kind: 'dry_run', status: 'skipped', code: outcome.code };
  } else {
    // A live attempt the sidecar answered as a dry run (POSTING_ENABLED=false: posting_disabled) did
    // not reach TikTok: it is a deferral like any refusal, never left without an outcome (which
    // would turn ambiguous after an hour).
    const settled = outcome.kind === 'dry_run' ? { kind: 'deferred', code: outcome.code } : outcome;
    result = await settle('tiktok', prep, prep.tt_attempt, settled);
    errors.push(...settleErrors(result));
  }
} catch (e) {
  errors.push('Record TikTok: ' + String((e && e.message) || e).slice(0, 160));
}
return [{ json: { ...prep, results: { ...prep.results, tiktok: result }, errors } }];
