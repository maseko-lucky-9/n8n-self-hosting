// Prepare TikTok: starts the TikTok attempt for the picked clip. Writes the attempt record
// BEFORE the upload (O_EXCL: of two overlapping runs only one proceeds). Runs whether or not
// YouTube worked. Nothing here throws. Canonical source: scripts/prepare-tiktok.jsCode.js.
// @include common.jsCode.js

const item = $input.first().json;
const out = { ...item, ttRun: false, errors: [...(item.errors || [])] };
if (!item.tiktok || !item.tiktok.due) return [{ json: out }];
try {
  // A dry run records nothing: the sidecar is asked for a dry run and Record TikTok only reports.
  if (item.dryRun !== true && !claimAttempt('tiktok', item, item.tiktok.attempt)) return [{ json: out }];
  // Pick Due Clip's caption, hashtags, clip_source, segment_origin, dryRun and timeoutMs go to
  // the upload node as they are; clip_path is <job>/<file>, relative to the account's inbox.
  return [{ json: { ...out, ttRun: true, tt_attempt: item.tiktok.attempt, clip_path: item.clip_key } }];
} catch (e) {
  out.errors.push('Prepare TikTok: ' + String((e && e.message) || e).slice(0, 160));
  return [{ json: out }];
}
