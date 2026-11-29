// Prepare YouTube: starts the YouTube attempt for the picked clip. Runs first; a failure
// here or in any later YouTube node never stops the TikTok steps (nothing here throws).
// Writes the attempt record BEFORE the upload (O_EXCL: of two overlapping runs only one
// proceeds), reads the clip, checks its sha256 against the YouTube ledger, then loads it as
// binary for the YouTube node. Canonical source:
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

// The clip is read through ONE descriptor opened with O_NOFOLLOW (a planted symlink is refused),
// after the job folder's realpath is confirmed to be inside the inbox; on Linux the descriptor's
// own real path (/proc/self/fd) must be under the real inbox too; the size is compared with what
// Pick Due Clip saw BEFORE any byte is read or allocated. The folder is opened by its resolved path.
function readClipSafely(it) {
  const unsafe = (code_, why) => Object.assign(new Error(why), { unsafe: true, code_ });
  const jobReal = fs.realpathSync(it.jobDir);
  const inboxReal = fs.realpathSync(INBOX);
  if (!jobReal.startsWith(inboxReal + path.sep)) throw unsafe('unsafe_clip', 'job folder outside the inbox');
  let clip;
  try {
    clip = readFileNoFollow(path.join(jobReal, it.diskName), { expectSize: it.sizeBytes, maxBytes: MAX_CLIP_MB * 1048576, mustBeUnder: inboxReal });
  } catch (e) {
    throw unsafe(e.sizeMismatch || e.tooLarge ? 'clip_changed' : 'unsafe_clip', e.message);
  }
  if (!clip) throw new Error('clip vanished');
  return clip.buf;
}

// Text that comes from the manifest is data, not markup: links, bare domains, @mentions and
// angle brackets are removed (stripLinks). The one link a description carries is the `Source:`
// credit appended below, and only an https link on YouTube's own hosts; any other source_url
// refuses the clip for YouTube (it never reaches the upload).
const clean = (s) => stripLinks(String(s == null ? '' : s).replace(/[<>]/g, ''));
const YT_SOURCE_RE = /^https:\/\/(?:(?:www|m)\.)?youtube\.com(?:[/?#][^\s<>]*)?$|^https:\/\/youtu\.be(?:[/?#][^\s<>]*)?$/i;
const sourceUrlOk = (it) => !it.source_url || YT_SOURCE_RE.test(it.source_url);
function youtubeText(it) {
  const title = Array.from(clean(it.title).replace(/\s+/g, ' ')).slice(0, YT_TITLE_MAX).join('').trim() || 'Ascendlore';
  const credit = it.source_url ? `Source: ${it.source_url}` : '';
  const body = Array.from(clean(it.description)).slice(0, YT_DESC_MAX).join('').trim();
  return { title, description: [body, credit].filter(Boolean).join('\n\n') };
}

try {
  const attempt = item.youtube.attempt;
  if (!claimAttempt('youtube', item, attempt)) return [{ json: out }]; // another run holds this attempt
  const finish = async (outcome) => {
    const result = await settle('youtube', item, attempt, outcome);
    out.results = { ...item.results, youtube: result };
    out.errors.push(...settleErrors(result));
    return [{ json: out }];
  };
  if (!sourceUrlOk(item)) return await finish({ kind: 'failed', code: 'bad_source_url', permanent: true });
  let clipBuffer;
  try {
    clipBuffer = readClipSafely(item);
  } catch (e) {
    // A symlink, a non-regular file, a folder outside the inbox or a clip that changed since
    // Pick Due Clip saw it can never succeed on retry: end YouTube for this clip at once.
    const unsafe = Boolean(e && e.unsafe === true);
    return await finish({ kind: 'failed', code: unsafe ? e.code_ : 'read_failed', permanent: unsafe });
  }
  // The YouTube ledger: the bytes are RESERVED (exclusive create, `uploading`) before the upload and
  // finalised to `posted` with the video id after it. Already posted: not uploaded again, under any
  // name or job. Reserved but never finalised (a crashed or timed-out upload, or one in flight):
  // not free, ambiguous. Unreadable: the same.
  const sha256 = crypto.createHash('sha256').update(clipBuffer).digest('hex');
  // The attempt record carries the sha BEFORE the reservation, so a crash leaves both pointing at it.
  writeJsonAtomic(recordFile(item.job, item.filename, 'youtube', `attempt-${attempt}`), {
    ...(readJson(recordFile(item.job, item.filename, 'youtube', `attempt-${attempt}`)).data || {}), sha256,
  });
  if (!reserveYoutubeSha(sha256, item, attempt)) {
    const seen = ytLedgerEntry(sha256);
    if (seen && (seen.state === 'posted' || (seen.state === undefined && seen.videoId))) {
      const id = typeof seen.videoId === 'string' && /^[A-Za-z0-9_-]{6,32}$/.test(seen.videoId) ? seen.videoId : '';
      return await finish({ kind: 'posted', code: 'duplicate_sha', videoId: id });
    }
    return await finish({ kind: 'ambiguous', code: seen ? 'sha_reserved' : 'sha_unreadable', sha256 });
  }
  let binary;
  try {
    binary = await helpers.prepareBinaryData(clipBuffer, item.filename, 'video/mp4');
  } catch (e) {
    return await finish({ kind: 'failed', code: 'read_failed', sha256 });
  }
  const text = youtubeText(item);
  return [{
    json: { ...out, ytRun: true, yt_attempt: attempt, yt_sha256: sha256, yt_title: text.title, yt_description: text.description },
    binary: { data: binary },
  }];
} catch (e) {
  out.errors.push('Prepare YouTube: ' + String((e && e.message) || e).slice(0, 160));
  return [{ json: out }];
}
