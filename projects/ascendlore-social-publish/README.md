# Ascendlore Social Publish

The Ascendlore channel's render step exports clips and a `manifest.csv` per job on the Mac.
Syncthing copies the export folder to the cluster. An n8n workflow picks one clip a day and posts
it to **YouTube Shorts** (n8n's YouTube node, **unlisted for the first week**, see "YouTube visibility") and **TikTok** (the `tiktok-sidecar`,
account `ascendlore`). Each platform posts, retries and records its own result; one failing never
blocks the other. Design: `ai-market/ascendlore/docs/architecture.md` ("one publish run", "clip
lifecycle") and `docs/decisions/001-channel-foundation.md` (decision 9). This project is the
reelsmith workflow (`../reelsmith-social-publish`, untouched) re-shaped for two platforms; the
scripts are copies, see "Why a copy".

Status: built and checked locally. **Not imported into n8n, not deployed.** See "Go-live
prerequisites".

## Flow

```
Schedule (*/15 12-20 * * *, Africa/Johannesburg)
  > Pick Due Clip
  > Prepare YouTube > YouTube Due? -yes> YouTube Upload > Record YouTube
  > Prepare TikTok  > TikTok Due?  -yes> TikTok Sidecar Upload > Record TikTok
  > Finalize
```

Each "Due?" node's other output skips straight to the next step. One item flows through the
whole chain and every step passes it on. No step before Finalize throws (Code nodes catch and
carry errors on the item; the two upload nodes continue on fail), so a failing platform cannot
stop the other. Finalize fails the execution at the very end if an alert could not be sent or a
step crashed, so the watchdog's failed-execution check still sees it. YouTube runs first because
it is the revenue platform and the sidecar upload can take minutes.

- **Pick Due Clip** picks at most one clip: first a retry (below), otherwise once a day the oldest
  clip nobody has attempted. Archives finished manifests. Work per run is bounded: at most 100
  manifests, 500 rows of one and 5000 rows in all; what is left over is named in
  `.ascendlore/state/notices.json`. **Scan fairness:** with 100 manifests or fewer all are read,
  oldest first. With more, manifests with unsettled clips (never read, changed since, or with a clip
  still due, waiting or in flight when last read, kept in `.ascendlore/state/manifest-index.json`) are read
  before stuck ones (nothing postable in them), so stuck manifests cannot starve new ones.
  **It refuses to run** (the execution fails, one Telegram alert a day, nothing is posted, no slot is
  taken) when `.stfolder`, `.stignore` or `.stversions` exists at the volume root or in `.ascendlore/`:
  that means a Syncthing folder is rooted over the state directory. (`ascendlore-inbox/.stfolder` is
  normal and fine.) A folder in the inbox that cannot be a job (a name outside letters, digits,
  `_` and `-`, over 64 characters, or a symlink) gets one Telegram notice, once per name.
- **Slot:** `SLOTS = ['18:00']` SAST, one post a day. A run takes the slot when it is at or after
  18:00, before 21:00, the slot has no marker today, and a clip is waiting (no clip, no marker, so
  a late clip can still use today's slot). The marker `.ascendlore/slots/<day>-0.json` is created
  exclusively: of two overlapping runs only one gets it. Never reorder or retime `SLOTS`; append.
- **Dry run** (`DRY_RUN = true`, the committed default): no slot, no records, YouTube skipped (the
  API has no dry run), the sidecar is sent `dry_run=true`.
- **Finalize** archives `manifest.csv` into `processed/` once every row is done.

## State (one shared volume with reelsmith, ascendlore keeps to two folders of it)

n8n sees ONE volume for both channels: the Syncthing PVC `syncthing-reelsmith-pvc` at
`/data/reelsmith-inbox`. Its root already holds reelsmith's synced folder `reelsmith-inbox/` and its
flat `.slots/` and `.state/`. Ascendlore adds exactly two siblings and never reads or writes
anything else there (a check plants reelsmith's real layout and requires it untouched):
`ascendlore-inbox/` (the Syncthing folder, the sidecar's account inbox) and `.ascendlore/` (all
state). Nothing in the synced folder influences whether a clip counts as started, posted,
exhausted or due: the synced folder supplies only the manifest and the clips.

| What | Where (under `/data/reelsmith-inbox`) |
| --- | --- |
| Inbox (Syncthing folder; the sidecar's account inbox) | `ascendlore-inbox/<job>/{*.mp4, manifest.csv}` (flat; no group folders) |
| Slot markers | `.ascendlore/slots/<day>-<i>.json` |
| Per clip, per platform | `.ascendlore/state/clips/<job>/<clip>.<platform>.attempt-<n>.json`, `.posted.json`, `.abandoned.json`, `.deferred.json` |
| YouTube posted ledger | `.ascendlore/state/youtube-posted/<sha256>.json` (clip_key, video id) |
| Result rows | `.ascendlore/state/results/<job>.log.csv` (same columns as reelsmith) |
| Notices, reported folders | `.ascendlore/state/notices.json`, `.ascendlore/state/skipped-folders.json` |

`<platform>` is `youtube` or `tiktok`. An **attempt** record is written (O_EXCL) before the upload
and rewritten with the outcome after it; the **posted** record is written after the platform
accepted it. **YouTube ledger:** before a YouTube upload the clip's sha256 is looked up; a clip
whose bytes were already posted (under any file name or job) is not uploaded again and is recorded
as posted (`duplicate_sha`). A platform is, per clip: `posted`, `abandoned` (by hand), `exhausted`
(3 attempts used, or a refusal that can never succeed: TikTok 400/413/422), `ambiguous`,
`inflight`, `wait` (failed or deferred, waiting) or `due`. A clip is archived only when both
platforms are `posted`, `abandoned` or `exhausted`.

## Retries

- A failure that provably happened before anything was sent counts as an attempt: 3 per platform
  per clip, at least 60 minutes apart, Telegram alert on each and a final one when out of attempts.
  For YouTube that is only a refused connection / DNS failure, 401, 403 or quota; **any other
  YouTube error is ambiguous** (below), because it says nothing about what Google did.
- TikTok answers are sorted by what they prove:
  - **Deferred** (nothing reached TikTok: 503 `paused` / `busy` / `clock_unsynced` /
    `network_before_upload`, 401, 429, 502 `signature_failed`, the sidecar unreachable, or a 200
    `posting_disabled` for a live attempt): **not an attempt**, never runs out. Retried hourly,
    honouring `paused_until` when the sidecar gives one. One Telegram message when the streak
    starts. The refusal keeps its attempt number (the record says `outcome: deferred`, which is not
    counted), so a stale run cannot take the number and call the sidecar before the wait is over; a
    streak keeps only its newest record, with the streak's start in it (`since`).
  - **Deferral ceiling:** a streak older than 48 hours sends a second alert (`TikTok has been refused
    for 48h: <reason>; N clip(s) waiting`), once a day while it lasts, and marks the clip `needs_you`
    (`needsYou` in its newest attempt record, plus a notice). It still burns no attempts and is still
    retried hourly.
  - **Recovery is one clip per run:** when the sidecar comes back and several deferred clips are due,
    Pick Due Clip returns one clip per run, the one that has waited longest first (`since`). The
    sidecar's daily cap stays the hard limit.
  - **Failed** (counts): 502 `publish_rejected`.
  - **Failed for good**: 400, 413, 422. A 422 `unknown_account` alerts that the sidecar does not know
    the account `ascendlore` (add it to `accounts.yaml`).
  - **Posted**: 200 `posted`, and 409 `duplicate` (the sidecar ledger already has it).
  - **Ambiguous**: everything else (timeout, connection reset, 409 `ambiguous`, 500, 504, any status
    not listed).
- A retry re-attempts only the platform that is due, needs no slot, and never takes a new clip's
  slot. So a broken TikTok cannot slow YouTube's one post a day, and the reverse.

## Ambiguous attempts (never retried by n8n)

An attempt is ambiguous when its outcome is unknown: see above, or an attempt record with no
outcome after 60 minutes (the execution died mid-upload; Pick Due Clip marks it `interrupted`).
One Telegram alert says so, with the three ways to resolve it by hand. Check the channel first,
then in the n8n worker pod (`<job>` and `<clip>` are in the alert):

```bash
C='/data/reelsmith-inbox/.ascendlore/state/clips/<job>'
# it IS live: record it as posted
printf '{"resolvedBy":"owner"}\n' > "$C/<clip>.youtube.posted.json"
# it is NOT live and may be retried: delete that attempt's record
rm "$C/<clip>.youtube.attempt-<n>.json"
# give this platform up for this clip
printf '{"resolvedBy":"owner"}\n' > "$C/<clip>.youtube.abandoned.json"
```

For TikTok resolve the sidecar ledger first, in `tiktok-sidecar`:
`make ledger-resolve ACCOUNT=ascendlore KEY='<job>/<clip>' OUTCOME=posted` (or `not_posted`).

**The YouTube ledger** (`.ascendlore/state/youtube-posted/<sha256>.json`) is reserved with an exclusive
create BEFORE the upload (`{"state":"uploading",...}`) and finalised to `posted` with the video id
after it. A reservation nobody finalised (a crashed or timed-out upload) is **ambiguous, never
free**: the same bytes under any name are not uploaded (`sha_reserved`) until you resolve it. A
definite failure releases the reservation. The alert names the exact ledger file. To resolve:

```bash
L='/data/reelsmith-inbox/.ascendlore/state/youtube-posted/<sha256>.json'   # the path is in the alert
# it IS live: the posted record above AND the ledger entry, so the bytes are recorded too
printf '{"state":"posted","videoId":"<the 11-character video id>"}\n' > "$L"
# it is NOT live and may be retried: delete the attempt record above AND the ledger entry
rm "$L"
# give up: leave the ledger entry (the bytes stay blocked) and create the abandoned record
```

The video id may be omitted (`{"state":"posted"}`); then a later duplicate is recorded as posted
without an id.

## File access (the inbox is a synced folder, so anything in it can be planted)

Files are never checked and then opened by path. Every read and write opens the file once with
`O_NOFOLLOW` (a symlink as the last component is refused; `O_NONBLOCK` stops a planted FIFO from
hanging the open) and checks the open descriptor: manifests, state records and the clip are read
through it, the results log is appended through it (`O_APPEND|O_CREAT|O_NOFOLLOW`, then `fstat`),
new files are created with `O_EXCL|O_NOFOLLOW`. Directories the code creates or uses must have a
parent that resolves (realpath) inside the ascendlore folder it belongs to (`.ascendlore` for state,
`ascendlore-inbox` for `processed/`): being inside the PVC root is not enough, it is reelsmith's too. The YouTube clip read also requires
the job folder's realpath to be inside `ascendlore-inbox` (a clip under `reelsmith-inbox`, on the same
volume, is refused), on Linux the descriptor's own real path
(`/proc/self/fd/<fd>`) to be under the real inbox (skipped where `/proc` is absent, e.g. a Mac), and
the descriptor's size (fstat, before any byte is allocated or read) to equal what Pick Due Clip saw
and stay under **150 MiB**; then exactly that many bytes are read (other files are capped at 8 MiB).
A violation ends YouTube for that clip at once (`unsafe_clip` / `clip_changed`) with an alert. A
results-log problem is reported on Finalize but does not stop either platform. The TikTok clip is
read by the sidecar, not n8n.

Text from the manifest is data: links (with a scheme, `www.`, `mailto:`), bare domains (`bit.ly/x`,
`example.com`, anything with a path or a common TLD), @mentions and angle brackets are removed from the
YouTube title and description. The only link is the appended `Source: <url>` credit, and the
`source_url` must be an `https://` link on `youtube.com`, `www.youtube.com`, `m.youtube.com` or
`youtu.be`. Any other non-empty `source_url` refuses the clip for YouTube (`bad_source_url`, no
retry, one clear alert); TikTok is unaffected. An empty `source_url` is fine (no credit).

## Execution data

`saveDataSuccessExecution` is `none`: a successful run's data would hold the clip's bytes (binary is
kept in the database in n8n's default in-memory mode). `saveDataErrorExecution` stays `all`: the
watchdog and the owner read failed executions, and n8n offers only all/none here, so **a failed
run's execution data still holds the clip** (up to 150 MiB, base64). Whether `none` would hide
failures from the watchdog was not checked [UNVERIFIED], so it was not chosen.

## Manifest columns (fixed)

`filename, title, duration_seconds, file_size_mb, description, hashtags, export_path,
thumbnail_path, job_id, broll_credits, source, segment_origin, source_url`

Used: `filename`, `title` (YouTube title, max 100 characters), `description` (YouTube description
body; TikTok caption, falling back to the title), `hashtags` (TikTok), `source_url` (the `Source:`
credit), `source` and `segment_origin` (passed to the sidecar's `clip_source` / `segment_origin` as
written; the account is expected to run with `provenance_mode: off`). The rest are read and ignored.

## Checks (plain node, no dependencies)

```bash
cd projects/ascendlore-social-publish/scripts
node publish-logic.check.js   # 42 checks; exit 0 on pass
node mutation-check.js        # breaks the logic 98 ways in memory; each must turn a check red
node build-workflow.js        # regenerate workflow/ascendlore-social-publish.json (the check fails on drift)
```

The checks run the Code nodes as n8n runs them (async body, `this.helpers`, `$input`, `$(...)`,
`require` limited to `fs`/`path`/`crypto`) against temp copies of the PVC, walking the built
workflow's connections with the two upload nodes stubbed; a stub that throws is turned into the
node's `{error}` output when the built workflow has continue-on-fail on, as n8n does. They cover:
the slot gate and window, exclusive slot and attempt claims, per-platform retries and the
3-attempt cap, deferral that never counts, every sidecar answer class, YouTube error classes, the
YouTube sha256 ledger, ambiguous (explicit and interrupted) never retried and alerted once,
independence (real thrown errors, dead Telegram), state kept out of the synced folder, symlinked
clip / results log / escaped job folder / oversized swap refused, the descriptor's real path, scan
caps, skipped-folder notices, text stripping, the deploy script's `--live` refusal, path
isolation, and the workflow contract (Contract v1 fields, account, YouTube node, credential
placeholder, settings, drift, repo disclosure sweep).

## Why a copy

The reelsmith project must stay byte-identical, and parameterising its `build-workflow.js`
would edit it. Its Code nodes also differ in substance (YouTube-chapters provenance rule, grouped
inbox, three slots, a single TikTok outcome, `Only me` handling), so the ascendlore nodes are new
code that shares only small pieces (CSV reader, caption rule, name rules), kept in
`scripts/common.jsCode.js` and inlined into each node by `build-workflow.js`.
`scripts/deploy-workflow.sh` is a copy of reelsmith's with the workflow name and file changed, plus a
step that keeps the YouTube credential already attached in the live workflow (a PUT of the repo
JSON would otherwise replace it with the placeholder) and makes `--live` refuse while it is still
the placeholder. Its selfcheck was not ported.

## Secrets and credentials the owner must create

| Name | What | Where |
| --- | --- | --- |
| `Ascendlore YouTube OAuth2` | n8n credential, type **YouTube OAuth2 API** (`youTubeOAuth2Api`): Google Cloud OAuth client ID + secret, signed in as the Ascendlore channel; consent screen "In production" | n8n editor, attach to the **YouTube Upload** node (the JSON carries only the placeholder id `REPLACE_ASCENDLORE_YOUTUBE_OAUTH2`) |
| `secret/n8n/live/ascendlore-youtube` (`client_id`, `client_secret`) | optional record of the same client in Vault; n8n does not read it (reelsmith's `reelsmith-youtube` ExternalSecret is likewise unused), so no ExternalSecret is added | Vault |
| `reelsmith-telegram` (`bot_token`, `chat_id`) | **reused, nothing to create**: already projected as `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` (helm `values-live.yaml` `extraEnv`) | existing |
| TikTok cookie for account `ascendlore` | `make refresh-cookies ACCOUNT=ascendlore` in `tiktok-sidecar`, plus its `accounts.yaml` entry (sidecar work, not here) | k8s Secret |
| n8n API key | only for `scripts/deploy-workflow.sh`, read from stdin or a 0600 file | owner |

## YouTube visibility (hidden first week)

Every upload is **`unlisted`** for now: the constant `YOUTUBE_PRIVACY` in `scripts/build-workflow.js`
(allowed values `unlisted` | `public`; anything else fails the build). It sets the YouTube node's
`privacyStatus` and the Record YouTube node. While it is `unlisted`, each successful upload sends a Telegram
notice that says it is **UNLISTED (not public yet)**, with the `youtu.be` link and the Studio page, so
the owner can review it and publish it by hand (Studio > Visibility > Public). Nothing else changes.

**Flip to `public` after the owner has checked the first 7 clips**, together with the sidecar's
`accounts.yaml` visibility for TikTok: set `YOUTUBE_PRIVACY = 'public'`, run `node build-workflow.js`
(the checks and the JSON drift check follow), redeploy the workflow with `scripts/deploy-workflow.sh`.
The unlisted notice stops with it (a public upload is silent on success, as TikTok is).

## Go-live prerequisites (infrastructure outside this project; none is done)

1. **No PVC and no n8n mount to add.** n8n already mounts the Syncthing PVC root at
   `/data/reelsmith-inbox` (`helm/n8n-application/values-live.yaml`, `extraVolumes` /
   `extraVolumeMounts`, both pods), and ascendlore uses that mount: no `values-live.yaml` change.
2. **Mac side.** `~/SyncthingShares/ascendlore-inbox` as a Send Only folder, with a `.stignore` of
   `*.tmp`, `.DS_Store`, `processed/`.
3. **Cluster Syncthing.** The folder `ascendlore-inbox` as Receive Only, on the existing volume at
   `/var/syncthing/ascendlore-inbox` (the Syncthing pod's `/var/syncthing` is the PVC root, which is
   `/data/reelsmith-inbox` for n8n: `ascendlore-inbox/` is a sibling of `reelsmith-inbox/`).
   Never click "Revert Local Changes" there.
4. **Cluster-side `.stignore`** for that folder. Defence in depth only: posting state no longer
   depends on it (state is under `.ascendlore/`, outside the synced folder, and the synced folder
   cannot change a clip's status), but a name that is ignored cannot be synced in from the Mac, so a
   planted `.claims` or `results.log.csv` never arrives at all:
   ```bash
   printf '%s\n' processed .claims results.log.csv \
     | ssh homelab 'microk8s kubectl -n n8n-live exec -i deploy/syncthing -- sh -c "cat > /var/syncthing/ascendlore-inbox/.stignore"'
   ```
   The command is from `ai-market/ascendlore/docs/runbooks/add-tiktok-account.md`; it has not been
   run against the live Syncthing pod [UNVERIFIED].
5. **Sidecar.** The `ascendlore` entry in `accounts.yaml` with its inbox on the same folder,
   `POSTING_ENABLED` still `false` for the first dry runs.
6. **Before the sidecar Deployment change is applied, the Syncthing folder `ascendlore-inbox` must
   already exist on the volume** (steps 2 and 3, folder accepted and the directory present at
   `/var/syncthing/ascendlore-inbox`). The sidecar mounts it as a `subPath` of a read-only PVC volume;
   a missing directory may leave that pod unable to start, which would take reelsmith's posting down
   with it [UNVERIFIED, from review]. Also confirm on the cluster Syncthing that `autoAcceptFolders` is
   off for the Mac device and that no folder is rooted at the volume root (`/var/syncthing`); Pick Due
   Clip refuses to run if it finds a Syncthing marker over the state directory.
7. Import the JSON (`scripts/import-workflows.sh`), attach the YouTube credential, then
   `scripts/deploy-workflow.sh --workflow-id ID --dry-run`, a hand run, `--live` (refused while the
   credential is unbound). Uploads are unlisted until `YOUTUBE_PRIVACY` is flipped ("YouTube visibility"):
   the first week's YouTube clips are not public, and the sidecar's `accounts.yaml` visibility for
   ascendlore stays hidden/private to match until the owner has checked the first 7 clips.
8. Reelsmith's alert rules would pick up ascendlore's series once the multi-account sidecar runs:
   `manifests/PROPOSED-reelsmith-alerts.diff` (not applied). It ships in the **same rollout** as the
   multi-account sidecar image and must be **reverted with it** (rolling the sidecar back without
   reverting the alert rules would leave rules selecting an `account` label the old image does not emit).
9. No CI job runs these checks yet (reelsmith's has `.github/workflows/reelsmith-selfcheck.yaml`).

## UNVERIFIED

Marked so on purpose; none was confirmed against the live system or the n8n 2.39.8 source.

- **YouTube node parameters** were read from `n8n-nodes-base` 2.22.2 (the copy in the local npx
  cache), not 2.39.8, the deployed tag (`values-live.yaml`). Used: type `n8n-nodes-base.youTube`,
  typeVersion 1, credential `youTubeOAuth2Api`, `resource: video`, `operation: upload`, `title`,
  `categoryId` (`22`, no `regionCode`), `binaryProperty`, options `description`, `privacyStatus`,
  `embeddable`, `publicStatsViewable`, `selfDeclaredMadeForKids`, `notifySubscribers`, `license`.
  The video id is read from the output field `uploadId`, and a failure from `{error: <message>}`
  (continue on fail): both from the 2.22.2 source.
- The **IF v2** condition shape (`typeVersion 2`) is from the 2.22.2 source, not 2.39.8.
- `this.helpers.prepareBinaryData` with the whole clip as a Buffer (up to `MAX_CLIP_MB` = 150)
  inside the task runner (it is on the runner's RPC list in 2.22.5). **A real 150 MiB upload on the
  1Gi runner (`--max-old-space-size=768`) is untested**: memory and RPC size are unknown, and the
  clip is held in memory more than once (read buffer, binary, the request). The Read/Write Files
  node was rejected: n8n 2.x restricts it to `~/.n8n-files` unless `N8N_RESTRICT_FILE_ACCESS_TO` is
  set (unset here).
- `Intl` and `Date` inside the Code-node sandbox (V8 builtins; no luxon is used).
- `fs.openSync` / `fs.constants.O_NOFOLLOW` / `readSync` in the deployed Code node: in the n8n task
  runner 2.22.3 source `require('fs')` returns node's real `fs` module (the allowlist is by module
  name, `NODE_FUNCTION_ALLOW_BUILTIN=fs`, the same allowance reelsmith relies on), so they are
  there. The 2.39.8 source was not read. The prelude throws at start if `O_NOFOLLOW` is missing.
- The `/proc/self/fd/<fd>` real-path check runs only on Linux, so it has run against a spy in the
  checks, never against a real descriptor on the runner image.
- YouTube failure classification is a regex on the error message (connection refused / DNS, 401,
  403, quota are definite; timeout / reset and everything unrecognised are ambiguous).
- The sidecar side, read from the unmerged `tiktok-sidecar-multiacct` worktree only: `account=ascendlore`
  accepted, clip read at `<account inbox>/<job>/<file>`, `provenance_mode: off`, answer codes
  (`paused` with an ISO `paused_until`, `unknown_account` 422, `posting_disabled` as a 200 dry run
  for a live request). Whether the deployed sidecar says the same is unknown.
- Whether `saveDataErrorExecution: none` would hide failures from the watchdog (so it stays `all`).
- The architecture doc and `runbooks/add-tiktok-account.md` name per-account `.slots/<account>/` and
  `.state/<account>/` (and a `/data/<account>-inbox` mount); this project keeps everything under
  `.ascendlore/` on reelsmith's volume instead, so those two docs disagree with the code.
- The refresh-token rule for an OAuth consent screen in "Testing" (carried from the ADR).

## Decisions made here (not in the design docs)

- Ascendlore shares reelsmith's volume (the sidecar's account inbox is the subPath `ascendlore-inbox` of
  the same PVC) and keeps all of its state under one folder, `.ascendlore/`, that cannot collide with
  reelsmith's flat `.slots/`, `.state/` and result logs.
- Slot 18:00 SAST; cron and retry window 12:00-20:45.
- Retries are not slot-bound and wait 60 minutes; a failure does not release the slot (the
  architecture text says "slot released, retried at a later slot"). Releasing it would burn a new
  clip every 15 minutes during an outage.
- Ambiguity is never auto-retried on either platform (the architecture proposes retrying TikTok and
  letting the ledger answer 409); this follows reelsmith, where an unknown outcome waits for the
  owner. For YouTube, anything that is not a recognised before-send failure counts as ambiguous.
- A live attempt answered `posting_disabled` is a deferral (not an attempt, retried hourly, one
  message) like every other refusal that never reached TikTok, not a failure.
- Sequential steps with IF nodes instead of two parallel branches: deterministic in n8n and
  Finalize runs exactly once.
- Clips are taken oldest manifest first; reelsmith's rotation across source videos, intro rule and
  YouTube-chapters rule are not carried over.
- The YouTube ledger is keyed by sha256 (the entry also records the clip_key); the per-clip posted
  record is keyed by clip_key. A video recorded as posted by hand is not added to the ledger.
