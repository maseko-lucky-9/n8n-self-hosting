// Finalize: runs once, after BOTH platform steps. Archives the clip's manifest when every row
// is done on both platforms (posted, abandoned, or 3 attempts used), then fails the execution
// if anything went wrong along the way (an alert that could not be sent, a crashed step), so
// the watchdog's failed-execution check sees it. Throwing only here is what keeps one
// platform's trouble from stopping the other. Canonical source: scripts/finalize.jsCode.js.
// @include common.jsCode.js

const item = $input.first().json;
const errors = [...(item.errors || []), ...(item.pickErrors || [])];
let archivedTo = null;
if (item.dryRun !== true) {
  try {
    archivedTo = archiveIfDone(item.jobDir, item.manifestPath);
  } catch (e) {
    errors.push('Finalize archive: ' + String((e && e.message) || e).slice(0, 160));
  }
}
if (errors.length) throw new Error('Ascendlore publish: ' + errors.join('; '));
return [{ json: { clip_key: item.clip_key, dryRun: item.dryRun === true, retry: item.retry === true, results: item.results, archived_to: archivedTo } }];
