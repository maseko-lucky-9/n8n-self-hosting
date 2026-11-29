// Record YouTube: turns the YouTube node's answer into ONE outcome for the attempt that
// Prepare YouTube recorded: a posted record (what stops a re-run), a failed attempt (retried
// later, up to 3 attempts), or ambiguous (may be live: never retried, alerted once).
// Never throws: Finalize fails the execution after the TikTok steps have run.
// Canonical source: scripts/record-youtube.jsCode.js.
// @include common.jsCode.js

// Set by build-workflow.js (YOUTUBE_PRIVACY): while it is `unlisted` a success is announced with its link.
const YT_PRIVACY = '@@YOUTUBE_PRIVACY@@';

const prep = $('Prepare YouTube').first().json;
const res = $input.first().json || {};
const errors = [...(prep.errors || [])];

// The node's continueOnFail output is {error: <message>}. Only a failure that provably happened
// BEFORE anything was sent is `failed` (retried, up to 3 attempts): the connection was refused
// or DNS failed, or Google answered 401, 403 or quota. A timeout or reset can come after the final
// chunk was accepted, and an unrecognised error says nothing about what Google did: both are
// ambiguous (alerted, never retried). The upload node returns the new video's id as `uploadId`;
// an answer with neither error nor id is ambiguous too.
function classify(r) {
  const message = String((r.error && (r.error.message || r.error.description)) || r.error || '');
  if (r.error === undefined || r.error === null || r.error === '') {
    const id = typeof r.uploadId === 'string' && /^[A-Za-z0-9_-]{6,32}$/.test(r.uploadId) ? r.uploadId : '';
    return id ? { kind: 'posted', code: 'posted', videoId: id } : { kind: 'ambiguous', code: 'unexpected_response' };
  }
  if (/ETIMEDOUT|ECONNRESET|EPIPE|ECONNABORTED|socket hang up|timeout|timed out|aborted/i.test(message)) return { kind: 'ambiguous', code: 'timeout' };
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|getaddrinfo/i.test(message)) return { kind: 'failed', code: 'connect_error' };
  if (/invalid_grant|unauthori[sz]ed|\b401\b|invalid credentials/i.test(message)) return { kind: 'failed', code: 'auth_failed' };
  if (/quota/i.test(message)) return { kind: 'failed', code: 'quota_exceeded' };
  if (/\b403\b|forbidden/i.test(message)) return { kind: 'failed', code: 'forbidden' };
  return { kind: 'ambiguous', code: 'unrecognised_error' };
}

let result = null;
try {
  const outcome = classify(res);
  result = await settle('youtube', prep, prep.yt_attempt, { ...outcome, sha256: prep.yt_sha256 });
  errors.push(...settleErrors(result));
  if (outcome.kind === 'posted' && YT_PRIVACY === 'unlisted') {
    // Hidden first week: tell the owner it is NOT public and where to review and publish it. A failed
    // send is carried as an error (Finalize fails the run at the end), never thrown here.
    try {
      await sendAlert(`Ascendlore YouTube: uploaded as UNLISTED (not public yet).\nfile: ${prep.filename}\nwatch: https://youtu.be/${outcome.videoId}\npublish: https://studio.youtube.com/video/${outcome.videoId}/edit (Visibility > Public)`);
    } catch (e) {
      errors.push('youtube unlisted notice: ' + String((e && e.message) || e).slice(0, 120));
    }
  }
} catch (e) {
  errors.push('Record YouTube: ' + String((e && e.message) || e).slice(0, 160));
}
return [{ json: { ...prep, results: { ...prep.results, youtube: result }, errors } }];
