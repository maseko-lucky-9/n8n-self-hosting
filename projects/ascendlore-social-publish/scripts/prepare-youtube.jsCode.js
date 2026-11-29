// Prepare YouTube: starts the YouTube attempt for the picked clip. Runs first; a failure
// here or in any later YouTube node never stops the TikTok steps (nothing here throws).
// Writes the attempt record BEFORE the upload (O_EXCL: of two overlapping runs only one
// proceeds), then loads the clip as binary for the YouTube node. Canonical source:
// scripts/prepare-youtube.jsCode.js.
// @include common.jsCode.js

const YT_TITLE_MAX = 100;   // YouTube's title limit, in characters
const YT_DESC_MAX = 4500;   // description body, in characters (the limit is 5000 bytes)

const item = $input.first().json;
const out = { ...item, ytRun: false, errors: [...(item.errors || [])] };
if (!item.youtube || !item.youtube.due) return [{ json: out }];
if (item.dryRun === true) {
  // The YouTube API has no dry run: nothing is uploaded or recorded.
  out.results = { ...item.results, youtube: { platform: 'youtube', kind: 'dry_run', status: 'skipped', code: 'dry_run' } };
  return [{ json: out }];
}

const clean = (s) => String(s == null ? '' : s).replace(/[<>]/g, ''); // YouTube refuses angle brackets
function youtubeText(it) {
  const title = Array.from(clean(it.title)).slice(0, YT_TITLE_MAX).join('').trim() || 'Ascendlore';
  const credit = /^https?:\/\/\S+$/i.test(it.source_url || '') ? `Source: ${it.source_url}` : '';
  const body = Array.from(clean(it.description)).slice(0, YT_DESC_MAX).join('').trim();
  return { title, description: [body, credit].filter(Boolean).join('\n\n') };
}

try {
  const attempt = item.youtube.attempt;
  if (!claimAttempt('youtube', item, attempt)) return [{ json: out }]; // another run holds this attempt
  let binary;
  try {
    const buffer = fs.readFileSync(path.join(item.jobDir, item.diskName));
    binary = await helpers.prepareBinaryData(buffer, item.filename, 'video/mp4');
  } catch (e) {
    const result = await settle('youtube', item, attempt, { kind: 'failed', code: 'read_failed' });
    out.results = { ...item.results, youtube: result };
    if (result.alertError) out.errors.push('YouTube alert: ' + result.alertError);
    return [{ json: out }];
  }
  const text = youtubeText(item);
  return [{
    json: { ...out, ytRun: true, yt_attempt: attempt, yt_title: text.title, yt_description: text.description },
    binary: { data: binary },
  }];
} catch (e) {
  out.errors.push('Prepare YouTube: ' + String((e && e.message) || e).slice(0, 160));
  return [{ json: out }];
}
