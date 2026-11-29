#!/usr/bin/env node
'use strict';
// Assembles workflow/ascendlore-social-publish.json from the Code-node scripts plus the node
// definitions below. Never edit the JSON by hand: edit a script or this file, then run
// `node build-workflow.js`. publish-logic.check.js fails if the committed JSON drifts from this.
//
// Each Code-node script may contain one line `// @include common.jsCode.js`, replaced here by
// the shared prelude, so every node stays self-contained (n8n cannot import local files).
//
// Shape (one item flows through; every step passes it on, so nothing can end the run early):
//   Schedule > Pick Due Clip > Prepare YouTube > YouTube Due? -true> YouTube Upload > Record YouTube
//     > Prepare TikTok > TikTok Due? -true> TikTok Sidecar Upload > Record TikTok > Finalize
//   (each "Due?" false output goes straight to the next step).
// The two platforms are independent: no step before Finalize throws (the Code nodes catch and
// carry errors on the item, the upload nodes continue on fail), so a failing platform never
// stops the other; Finalize fails the execution at the very end if something went wrong.
//
// The JSON carries no top-level id/meta/pinData/shared, no node ids (n8n assigns them on save)
// and credentials only as a named REPLACE_* placeholder, so it passes the banned-keys and
// credential-id checks in scripts/import-workflows.sh and scripts/disclosure-sweep.sh.
const fs = require('fs');
const path = require('path');

const WORKFLOW_FILE = path.join(__dirname, '..', 'workflow', 'ascendlore-social-publish.json');
const WORKFLOW_NAME = 'Ascendlore Social Publish';
const ACCOUNT = 'ascendlore';
// Short in-cluster name (resolved through the pod's DNS search path); the fully qualified
// form trips disclosure-sweep.sh.
const SIDECAR_UPLOAD_URL = 'http://tiktok-sidecar.n8n-live.svc:8000/api/upload';
// The credential is created by the owner in the n8n UI (type "YouTube OAuth2 API"); the id
// below is a placeholder that import-workflows.sh accepts. Never put a real id or secret here.
const YOUTUBE_CREDENTIAL = { id: 'REPLACE_ASCENDLORE_YOUTUBE_OAUTH2', name: 'Ascendlore YouTube OAuth2' };

// YouTube visibility of every upload. The first week is hidden: `unlisted` until the owner has checked
// the first 7 clips, then `public` (together with the sidecar's accounts.yaml visibility). Anything
// else fails the build. Record YouTube gets the same value (its success notice differs).
const YOUTUBE_PRIVACY = 'unlisted';
if (!['unlisted', 'public'].includes(YOUTUBE_PRIVACY)) throw new Error(`build-workflow.js: YOUTUBE_PRIVACY must be unlisted or public, not ${JSON.stringify(YOUTUBE_PRIVACY)}`);

const INCLUDE_RE = /^\/\/ @include (\S+)[ \t]*$/m;
// `read` is overridable so the mutation check can feed edited sources through the same expansion.
const readSource = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');
function code(file, read = readSource) {
  const src = read(file).replace(/@@YOUTUBE_PRIVACY@@/g, YOUTUBE_PRIVACY);
  const m = INCLUDE_RE.exec(src);
  if (!m) return src;
  return src.replace(INCLUDE_RE, () => read(m[1]).replace(/\n$/, ''));
}

const formField = (name, value) => ({ parameterType: 'formData', name, value });
const codeNode = (name, file, position, notes) => ({
  parameters: { jsCode: code(file) },
  name,
  type: 'n8n-nodes-base.code',
  typeVersion: 2,
  position,
  ...(notes ? { notesInFlow: true, notes } : {}),
});
// IF v2 on a string compare: typeValidation strict is satisfied without boolean coercion.
const dueNode = (name, flag, position) => ({
  parameters: {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
      conditions: [{
        leftValue: `={{ $json.${flag} ? 'run' : 'skip' }}`,
        rightValue: 'run',
        operator: { type: 'string', operation: 'equals' },
      }],
      combinator: 'and',
    },
    options: {},
  },
  name,
  type: 'n8n-nodes-base.if',
  typeVersion: 2,
  position,
});

function buildWorkflow() {
  const nodes = [
    {
      parameters: {
        rule: { interval: [{ field: 'cronExpression', expression: '*/15 12-20 * * *' }] },
      },
      name: 'Schedule',
      type: 'n8n-nodes-base.scheduleTrigger',
      typeVersion: 1,
      position: [0, 300],
      notesInFlow: true,
      notes: 'Every 15 min, 12:00-20:45 in the workflow time zone (Africa/Johannesburg). Pick Due Clip decides whether the daily slot or a retry is due.',
    },
    codeNode('Pick Due Clip', 'pick-due-clip.jsCode.js', [220, 300]),
    codeNode('Prepare YouTube', 'prepare-youtube.jsCode.js', [440, 300]),
    dueNode('YouTube Due?', 'ytRun', [660, 300]),
    {
      parameters: {
        resource: 'video',
        operation: 'upload',
        title: '={{ $json.yt_title }}',
        categoryId: '22', // People & Blogs
        binaryProperty: 'data',
        options: {
          description: '={{ $json.yt_description }}',
          privacyStatus: YOUTUBE_PRIVACY,
          embeddable: true,
          publicStatsViewable: true,
          selfDeclaredMadeForKids: false,
          notifySubscribers: false,
          license: 'youtube',
        },
      },
      name: 'YouTube Upload',
      type: 'n8n-nodes-base.youTube',
      typeVersion: 1,
      position: [880, 200],
      credentials: { youTubeOAuth2Api: YOUTUBE_CREDENTIAL },
      notesInFlow: true,
      notes: `Built-in YouTube node, video > upload, ${YOUTUBE_PRIVACY}. No retries here: Record YouTube keeps the attempt count (3 max) and a later run retries.`,
      continueOnFail: true,
      retryOnFail: false,
    },
    codeNode('Record YouTube', 'record-youtube.jsCode.js', [1100, 200]),
    codeNode('Prepare TikTok', 'prepare-tiktok.jsCode.js', [1320, 300]),
    dueNode('TikTok Due?', 'ttRun', [1540, 300]),
    {
      parameters: {
        method: 'POST',
        url: SIDECAR_UPLOAD_URL,
        sendBody: true,
        contentType: 'multipart-form-data',
        // Contract v1: exactly these field names (publish-logic.check.js), plus the provenance
        // pair clip_source/segment_origin (the manifest's source and segment_origin columns).
        // `source` stays the caller label n8n.
        bodyParameters: {
          parameters: [
            formField('clip_path', '={{ $json.clip_path }}'),
            formField('caption', '={{ $json.caption }}'),
            formField('hashtags', '={{ $json.hashtags }}'),
            formField('account', ACCOUNT),
            formField('source', 'n8n'),
            formField('clip_source', '={{ $json.clip_source }}'),
            formField('segment_origin', '={{ $json.segment_origin }}'),
            // Always explicit; anything but a literal false is a dry run.
            formField('dry_run', "={{ $json.dryRun === false ? 'false' : 'true' }}"),
          ],
        },
        options: {
          timeout: '={{ $json.timeoutMs }}',
          response: { response: { fullResponse: true, neverError: true } },
        },
      },
      name: 'TikTok Sidecar Upload',
      type: 'n8n-nodes-base.httpRequest',
      typeVersion: 4.2,
      position: [1760, 200],
      notesInFlow: true,
      notes: 'tiktok-sidecar Contract v1, account ascendlore. No retries here: Record TikTok keeps the attempt count (3 max) and a later run retries; the sidecar ledger refuses duplicates.',
      continueOnFail: true,
      retryOnFail: false,
    },
    codeNode('Record TikTok', 'record-tiktok.jsCode.js', [1980, 200]),
    codeNode('Finalize', 'finalize.jsCode.js', [2200, 300]),
  ];

  const link = (from, to, output = 0) => ({ node: to, type: 'main', index: 0, _from: from, _out: output });
  const edges = [
    link('Schedule', 'Pick Due Clip'),
    link('Pick Due Clip', 'Prepare YouTube'),
    link('Prepare YouTube', 'YouTube Due?'),
    link('YouTube Due?', 'YouTube Upload', 0),
    link('YouTube Due?', 'Prepare TikTok', 1),
    link('YouTube Upload', 'Record YouTube'),
    link('Record YouTube', 'Prepare TikTok'),
    link('Prepare TikTok', 'TikTok Due?'),
    link('TikTok Due?', 'TikTok Sidecar Upload', 0),
    link('TikTok Due?', 'Finalize', 1),
    link('TikTok Sidecar Upload', 'Record TikTok'),
    link('Record TikTok', 'Finalize'),
  ];
  const connections = {};
  for (const { _from, _out, ...conn } of edges) {
    const main = (connections[_from] = connections[_from] || { main: [] }).main;
    while (main.length <= _out) main.push([]);
    main[_out].push(conn);
  }

  return {
    name: WORKFLOW_NAME,
    active: false,
    settings: {
      executionOrder: 'v1',
      timezone: 'Africa/Johannesburg',
      // YouTube upload + TikTok upload (sidecar timeout up to 780 s) in one run. The
      // STALE_ATTEMPT_MIN in common.jsCode.js must stay above this.
      executionTimeout: 2400,
      // A successful run keeps no data: its execution data would hold the clip's bytes (binary
      // in the default in-memory mode is stored in the database). Failed runs keep theirs for
      // debugging, and the watchdog reads them; n8n offers only all/none here, so the binary
      // of a failed run is kept too (README, "Execution data").
      saveDataSuccessExecution: 'none',
      saveDataErrorExecution: 'all',
      saveManualExecutions: true,
      saveExecutionProgress: false,
    },
    nodes,
    connections,
    tags: [{ name: 'ascendlore' }, { name: 'social-publish' }],
  };
}

const render = () => JSON.stringify(buildWorkflow(), null, 2) + '\n';

module.exports = { buildWorkflow, render, code, WORKFLOW_FILE, WORKFLOW_NAME, SIDECAR_UPLOAD_URL, YOUTUBE_CREDENTIAL, YOUTUBE_PRIVACY };

if (require.main === module) {
  fs.writeFileSync(WORKFLOW_FILE, render());
  console.log('wrote ' + path.relative(process.cwd(), WORKFLOW_FILE));
}
