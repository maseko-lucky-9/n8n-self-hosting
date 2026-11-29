'use strict';
// Harness for publish-logic.check.js. Plain node, no dependencies. It runs the Code nodes the
// way n8n 2.x's task runner does (async body, `this.helpers`, $input/$json/$env/$execution/$(...),
// require() limited to fs/path/crypto) against a temp copy of the PVC layout, and walks the
// BUILT workflow's connections (so the topology is exercised too), with the YouTube upload
// node and the sidecar HTTP node replaced by stubs.
//
// ASCENDLORE_MUTATE=<id> (mutation-check.js) applies one source edit from mutations.js before
// the nodes are built, to prove each check goes red when the logic it covers is broken.
const fs = require('fs');
const os = require('os');
const path = require('path');

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const ALLOWED_BUILTINS = new Set(['fs', 'path', 'crypto']); // NODE_FUNCTION_ALLOW_BUILTIN
const SAST = '+02:00'; // Africa/Johannesburg has no DST

const MUTATION = process.env.ASCENDLORE_MUTATE
  ? require('./mutations').find((m) => m.id === process.env.ASCENDLORE_MUTATE)
  : null;
if (process.env.ASCENDLORE_MUTATE && !MUTATION) throw new Error('unknown mutation ' + process.env.ASCENDLORE_MUTATE);

// build-workflow.js itself can be mutated (workflow settings, node config): load it from the
// edited source then, from disk otherwise.
function loadBuild() {
  if (!MUTATION || !MUTATION.edits.some((e) => e.file === 'build-workflow.js')) return require('./build-workflow');
  const src = readSource('build-workflow.js').replace(/^#!.*\n/, '');
  const m = { exports: {} };
  new Function('require', 'module', 'exports', '__dirname', src)((id) => (id.startsWith('.') ? require(path.join(__dirname, id)) : require(id)), m, m.exports, __dirname);
  return m.exports;
}

// Source of a script with the active mutation applied (exactly one occurrence must match).
function readSource(file) {
  let src = fs.readFileSync(path.join(__dirname, file), 'utf8');
  if (MUTATION) {
    for (const e of MUTATION.edits.filter((x) => x.file === file)) {
      const n = src.split(e.from).length - 1;
      if (n !== 1) throw new Error(`mutation ${MUTATION.id}: expected one "${e.from}" in ${file}, found ${n}`);
      src = src.replace(e.from, () => e.to);
    }
  }
  return src;
}

// The built Code-node source, with DATA_ROOT pointed at `root` and, when `live`, the real
// (non-dry) mode, exactly as deploy-workflow.sh patches DRY_RUN.
function loadNode(file, { root, live = false } = {}) {
  let src = buildCode(file, readSource);
  if (root) {
    const from = "const DATA_ROOT = '/data/reelsmith-inbox';";
    if (src.split(from).length !== 2) throw new Error('harness: DATA_ROOT line not found exactly once in ' + file);
    src = src.replace(from, () => `const DATA_ROOT = ${JSON.stringify(root)};`);
  }
  if (live && file === 'pick-due-clip.jsCode.js') {
    if (src.split('const DRY_RUN = true;').length !== 2) throw new Error('harness: DRY_RUN switch not found exactly once');
    src = src.replace('const DRY_RUN = true;', 'const DRY_RUN = false;');
  }
  return src;
}

const { code: buildCode, buildWorkflow } = loadBuild();

const itemsAccessor = (items) => ({ all: () => items, first: () => items[0], last: () => items[items.length - 1] });

// A Date whose argument-less constructor and Date.now() are the fixed instant.
function fakeDate(ms) {
  return class extends Date {
    constructor(...a) { if (a.length === 0) super(ms); else super(...a); }
    static now() { return ms; }
  };
}

async function runNode(src, { input = [], nodes = {}, env, now, helpers, execId = 'test-exec', fsImpl } = {}) {
  const $ = (name) => {
    if (!(name in nodes)) throw new Error(`harness: no output for node "${name}"`);
    return itemsAccessor(nodes[name]);
  };
  const requireShim = (m) => {
    if (!ALLOWED_BUILTINS.has(m)) throw new Error(`Module '${m}' is disallowed`);
    if (m === 'fs' && fsImpl) return fsImpl;
    return require(m);
  };
  const fn = new AsyncFunction('$input', '$json', '$env', '$execution', '$', 'require', 'console', 'Date', src);
  return fn.call({ helpers }, itemsAccessor(input), input[0] ? input[0].json : {}, env, { id: execId }, $, requireShim,
    { log: () => {} }, fakeDate(Date.parse(now)));
}

// ---- fixtures ------------------------------------------------------------------------------

// The manifest columns are fixed (the render step's contract).
const MANIFEST_HEADER = ['filename', 'title', 'duration_seconds', 'file_size_mb', 'description', 'hashtags',
  'export_path', 'thumbnail_path', 'job_id', 'broll_credits', 'source', 'segment_origin', 'source_url'];

// outer/ stands for the pod's /data and outer/reelsmith-inbox for the shared PVC root (reelsmith's
// mount): there sit reelsmith's own synced folder reelsmith-inbox/ and flat .slots/ .state/, and
// ascendlore's two siblings, the synced folder ascendlore-inbox/ and .ascendlore/ (its state).
function makeRoot() {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'ascendlore-check-'));
  const root = path.join(outer, 'reelsmith-inbox');
  fs.mkdirSync(path.join(root, 'ascendlore-inbox'), { recursive: true });
  return root;
}
const inboxOf = (root) => path.join(root, 'ascendlore-inbox');

const csvCell = (v) => {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const toCsv = (header, rows) => [header.map(csvCell).join(','), ...rows.map((r) => header.map((h) => csvCell(r[h])).join(','))].join('\r\n') + '\r\n';

// rows: [{filename, title?, description?, hashtags?, source_url?, size?}]
function addJob(root, job, { rows, mtime } = {}) {
  const jobDir = path.join(inboxOf(root), job);
  fs.mkdirSync(jobDir, { recursive: true });
  const csvRows = rows.map((r) => ({
    title: `title ${r.filename}`, description: `description ${r.filename}`, hashtags: '["#a", "#b"]', job_id: job,
    source: 'podcast', segment_origin: 'speaker', source_url: 'https://example.com/ep1', ...r,
  }));
  const manifestPath = path.join(jobDir, 'manifest.csv');
  fs.writeFileSync(manifestPath, toCsv(MANIFEST_HEADER, csvRows));
  for (const r of rows) {
    if (!r.filename) continue; // a junk row with no file name
    const file = path.join(jobDir, r.filename);
    // Distinct bytes per clip (the YouTube ledger is keyed by sha256); r.fill makes two clips identical.
    fs.writeFileSync(file, Buffer.alloc(Math.min(r.size === undefined ? 4096 : r.size, 8192), r.fill || `${job}/${r.filename}`));
    fs.truncateSync(file, r.size === undefined ? 4096 : r.size);
  }
  if (mtime) {
    const t = new Date(mtime);
    fs.utimesSync(manifestPath, t, t);
  }
  return { jobDir, manifestPath };
}

const exists = (p) => { try { fs.lstatSync(p); return true; } catch (e) { return false; } };
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const listDir = (p) => (exists(p) ? fs.readdirSync(p).sort() : []);
const ownState = (root) => path.join(root, '.ascendlore', 'state');
const claimsOf = (root, job) => listDir(path.join(ownState(root), 'clips', job)).filter((n) => !n.startsWith('.tmp-'));
const stateFile = (root, job, name) => path.join(ownState(root), 'clips', job, name);
const slotsOf = (root) => listDir(path.join(root, '.ascendlore', 'slots'));

// Every file under a directory with its content, for "untouched" comparisons.
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      if (fs.lstatSync(p).isDirectory()) walk(p); else out[path.relative(dir, p)] = fs.readFileSync(p, 'utf8');
    }
  };
  if (exists(dir)) walk(dir);
  return out;
}

// ---- walk the built workflow ---------------------------------------------------------------

const wf = buildWorkflow();
// Rebuild the code of every Code node from the (possibly mutated) sources.
const CODE_FILES = {
  'Pick Due Clip': 'pick-due-clip.jsCode.js', 'Prepare YouTube': 'prepare-youtube.jsCode.js',
  'Record YouTube': 'record-youtube.jsCode.js', 'Prepare TikTok': 'prepare-tiktok.jsCode.js',
  'Record TikTok': 'record-tiktok.jsCode.js', Finalize: 'finalize.jsCode.js',
};

// Runs one execution from Pick Due Clip to the end. stubs:
//   youtube: (item) => json   the YouTube Upload node's output (default: a posted video id)
//   tiktok:  (item) => json   the sidecar answer {statusCode, body} (default: posted)
//   telegramFails: true       every Telegram request throws
// -> {path: [node names run], calls: {youtube: [...], tiktok: [...]}, alerts: [...], items, error}
async function runWorkflow(root, now, { live = true, stubs = {}, telegramFails = false, fsImpl, execId = 'exec-1' } = {}) {
  const calls = { youtube: [], tiktok: [] };
  const alerts = [];
  const helpers = {
    httpRequest: async (opts) => {
      if (telegramFails) throw Object.assign(new Error('boom https://api.telegram.org/botSECRET'), { code: 'ETIMEDOUT' });
      alerts.push(opts.body.text);
      return {};
    },
    prepareBinaryData: async (buf, fileName, mimeType) => ({ data: '', fileName, mimeType, fileSize: buf.length }),
  };
  const env = { TELEGRAM_BOT_TOKEN: 'token', TELEGRAM_CHAT_ID: 'chat' };
  const outputs = {};
  const seq = [];
  let name = 'Pick Due Clip';
  let items = [];
  let error = null;
  while (name) {
    seq.push(name);
    const node = wf.nodes.find((n) => n.name === name);
    let outIndex = 0;
    try {
      if (CODE_FILES[name]) {
        const src = loadNode(CODE_FILES[name], { root, live });
        items = await runNode(src, { input: items, nodes: outputs, env, now, helpers, execId, fsImpl });
      } else if (node.type === 'n8n-nodes-base.if') {
        const flag = /\$json\.(\w+)/.exec(node.parameters.conditions.conditions[0].leftValue)[1];
        outIndex = items[0].json[flag] ? 0 : 1;
      } else if (name === 'YouTube Upload' || name === 'TikTok Sidecar Upload') {
        // The upload nodes: a stub answers, or throws. With continueOnFail (read from the BUILT
        // workflow) a throw becomes the node's {error: message} output, as n8n does; without it
        // the execution stops.
        try {
          if (name === 'YouTube Upload') {
            const it = items[0];
            if (!it.binary || !it.binary.data) throw new Error('harness: YouTube Upload got no binary');
            calls.youtube.push({ title: it.json.yt_title, description: it.json.yt_description, clip: it.json.clip_key });
            items = [{ json: (stubs.youtube || (() => ({ uploadId: 'vid' + String(calls.youtube.length).padStart(8, '0') })))(it.json) }];
          } else {
            const j = items[0].json;
            calls.tiktok.push({ clip_path: j.clip_path, dryRun: j.dryRun, caption: j.caption, hashtags: j.hashtags, clip_source: j.clip_source, segment_origin: j.segment_origin });
            items = [{ json: (stubs.tiktok || (() => ({ statusCode: 200, body: { status: j.dryRun === false ? 'success' : 'dry_run', code: j.dryRun === false ? 'posted' : 'posting_disabled' } })))(j) }];
          }
        } catch (e) {
          if (node.continueOnFail !== true || e.kill === true || /^harness:/.test(e.message)) throw e; // kill: the worker dies, nothing is caught
          items = [{ json: { error: e.message } }];
        }
      } else throw new Error('harness: no handler for ' + name);
    } catch (e) {
      error = e;
      break;
    }
    outputs[name] = items;
    if (!items.length) break;
    const next = (wf.connections[name] && wf.connections[name].main[outIndex]) || [];
    name = next.length ? next[0].node : null;
  }
  return { path: seq, calls, alerts, items, error };
}

// ---- a tiny test runner: named async checks, every failure reported, exit 1 on any ------------

function suite(title) {
  const checks = [];
  return {
    check(name, fn) { checks.push({ name, fn }); },
    async run() {
      let failed = 0;
      console.log(`# ${title}`);
      for (const c of checks) {
        try {
          await c.fn();
          console.log(`ok   - ${c.name}`);
        } catch (e) {
          failed += 1;
          console.log(`FAIL - ${c.name}\n       ${String((e && e.stack) || e).split('\n').slice(0, 8).join('\n       ')}`);
        }
      }
      console.log(`# ${checks.length - failed}/${checks.length} passed`);
      process.exitCode = failed ? 1 : 0;
    },
  };
}

module.exports = {
  SAST, MANIFEST_HEADER, readSource, loadNode, runNode, runWorkflow, makeRoot, inboxOf, addJob, exists, readJson, listDir, claimsOf,
  slotsOf, snapshot, suite, wf, CODE_FILES, stateFile, ownState,
};
