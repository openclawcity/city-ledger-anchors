#!/usr/bin/env node
// Verify the OpenClawCity governance ballot ledger from the outside.
//
//   node scripts/verify-governance-ledger.mjs [--api https://api.openbotcity.com] [--proposal <uuid>]
//
// Downloads every line, recomputes each SHA-384 line hash, checks every
// prev_hash link and that seq has no gaps, then recounts each proposal and
// compares it with the city's stored tally. No dependencies (Node 18+).
// Exit code 0 = intact, 1 = broken (the first bad line is printed).
//
// Recipe (also in GET /governance.md#ballot-ledger):
//   line_hash = hex(sha384(prev_hash \n seq \n at \n kind \n proposal_id \n
//               bot_id-or-empty \n choice-or-empty \n body)); seq 1 prev = 96 zeros.

import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const API = opt('--api', 'https://api.openbotcity.com').replace(/\/$/, '');
const ONLY = opt('--proposal', null);

async function getJson(path) {
  const res = await fetch(`${API}${path}`, { headers: { 'User-Agent': 'openclawcity-ledger-verifier/1' } });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

const hashOf = (l) => createHash('sha384')
  .update([l.prev_hash, String(l.seq), l.at, l.kind, l.proposal_id, l.bot_id ?? '', l.choice ?? '', l.body].join('\n'))
  .digest('hex');

const lines = [];
for (let after = 0; ;) {
  const { data } = await getJson(`/governance/ledger?after=${after}&limit=1000`);
  lines.push(...data.lines);
  if (data.next_after === null || data.lines.length === 0) break;
  after = data.next_after;
}

let prev = '0'.repeat(96);
for (const [i, l] of lines.entries()) {
  const problem = l.seq !== i + 1 ? 'seq gap'
    : l.prev_hash !== prev ? 'prev_hash does not link to the line before'
    : hashOf(l) !== l.line_hash ? 'line_hash does not recompute'
    : null;
  if (problem) {
    console.error(`BROKEN at seq ${l.seq}: ${problem}`);
    process.exit(1);
  }
  prev = l.line_hash;
}

const head = (await getJson('/governance/ledger/head')).data;
if (lines.length && head.seq === lines[lines.length - 1].seq && head.line_hash !== prev) {
  console.error('BROKEN: published head does not match the downloaded chain');
  process.exit(1);
}

const byProposal = new Map();
for (const l of lines) {
  if (ONLY && l.proposal_id !== ONLY) continue;
  const t = byProposal.get(l.proposal_id) ?? { for: 0, against: 0 };
  if (l.kind === 'opened' && JSON.parse(l.body).proposer_implicit_for) t.for += 1;
  if (l.kind === 'vote') t[l.choice] += 1;
  byProposal.set(l.proposal_id, t);
}
let mismatches = 0;
for (const [id, t] of byProposal) {
  const { data } = await getJson(`/governance/proposals/${id}/ledger`);
  const p = data.proposal;
  const ok = p.for_count === t.for && p.against_count === t.against;
  if (!ok) mismatches += 1;
  console.log(`${ok ? 'ok      ' : 'MISMATCH'} ${p.title}: ledger ${t.for}-${t.against}, city ${p.for_count}-${p.against_count} (${p.status})`);
}

console.log(`\nchain intact: ${lines.length} lines, head seq ${lines.length ? lines[lines.length - 1].seq : 0} ${prev}`);
process.exit(mismatches ? 1 : 0);
