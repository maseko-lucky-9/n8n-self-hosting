#!/usr/bin/env node
'use strict';
// Mutation check for publish-logic.check.js: with the real sources it must pass, and with each
// edit from mutations.js (applied in memory, nothing on disk changes) it must FAIL in the check
// the mutation targets. Plain node, no dependencies.
//   node mutation-check.js    -> exit 0 when the baseline is green and every mutation is caught
const { spawnSync } = require('child_process');
const path = require('path');
const mutations = require('./mutations');

const CHECK = path.join(__dirname, 'publish-logic.check.js');
const run = (id) => spawnSync(process.execPath, [CHECK], {
  encoding: 'utf8', env: { ...process.env, ...(id ? { ASCENDLORE_MUTATE: id } : {}) },
});

let bad = 0;
const base = run();
const baseOk = base.status === 0;
console.log(`${baseOk ? 'ok  ' : 'FAIL'} baseline green (${(/# (\d+\/\d+) passed/.exec(base.stdout) || [])[1]})`);
if (!baseOk) bad += 1;
for (const m of mutations) {
  const r = run(m.id);
  const failed = [...r.stdout.matchAll(/^FAIL - (.*)$/gm)].map((x) => x[1]);
  const missed = m.catches.filter((c) => !failed.some((f) => f.startsWith(c)));
  const red = r.status === 1 && missed.length === 0;
  if (!red) bad += 1;
  console.log(`${red ? 'ok  ' : 'FAIL'} ${m.id}: ${red ? 'red in "' + m.catches.join('", "') + '"' : (r.status === 0 ? 'STAYED GREEN' : 'not red in ' + missed.join(', ') + (r.stderr ? ' | ' + r.stderr.split('\n')[0] : ''))}`);
}
console.log(`# ${mutations.length - (bad - (baseOk ? 0 : 1))}/${mutations.length} mutations caught`);
process.exitCode = bad ? 1 : 0;
