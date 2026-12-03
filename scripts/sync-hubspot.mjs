#!/usr/bin/env node
/**
 * Pulls every custom code action out of every HubSpot workflow and writes it
 * to this repo, along with a generated CATALOG.md.
 *
 *   HUBSPOT_TOKEN=pat-... node scripts/sync-hubspot.mjs
 *
 * Direction is HubSpot -> repo only. This script NEVER writes to HubSpot.
 * Needs Node 18+ (global fetch). No npm packages.
 *
 * Files it OWNS (overwritten every run):  workflows/**, CATALOG.md, catalog.json
 * Files it never overwrites:              descriptions/*.md  (written by humans)
 */
import { mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = process.env.HUBSPOT_API_BASE || 'https://api.hubapi.com';
const TOKEN = process.env.HUBSPOT_TOKEN;
const PORTAL = process.env.HUBSPOT_PORTAL_ID || '50463701';
const OUT = process.env.SYNC_OUT_DIR ? path.resolve(process.env.SYNC_OUT_DIR) : ROOT;

if (!TOKEN) {
  console.error('HUBSPOT_TOKEN is not set. See README.md > One-time setup.');
  process.exit(1);
}

// ---------- helpers ----------
const slug = (s) =>
  String(s || 'untitled').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'untitled';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exists = async (p) => readFile(p).then(() => true, () => false);

async function api(pathAndQuery, attempt = 1) {
  const res = await fetch(`${API}${pathAndQuery}`, {
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' },
  });
  const maxAttempts = res.status === 429 ? 5 : 3; // a persistent 500 is unlikely to clear up
  if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
    await sleep(1000 * 2 ** attempt);
    return api(pathAndQuery, attempt + 1);
  }
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    const hint = res.status === 401 || res.status === 403
      ? '\n  -> Token invalid or missing the workflows read scope. See README > One-time setup.'
      : '';
    throw new Error(`HubSpot ${res.status} on GET ${pathAndQuery}: ${body}${hint}`);
  }
  return res.json();
}

async function listFlows() {
  const flows = [];
  let after;
  do {
    const q = `/automation/v4/flows?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const page = await api(q);
    flows.push(...(page.results || []));
    after = page.paging?.next?.after;
  } while (after);
  return flows;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        results[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return results;
}

// Find the code inside an action. HubSpot's docs don't spell out the field name, so look for
// `sourceCode` first, then fall back to any text field that looks like a HubSpot custom code
// function (Node: exports.main, Python: def main(event)).
const LOOKS_LIKE_CODE = /exports\.main\s*=|def\s+main\s*\(\s*event/;
function codeOf(a) {
  const f = a?.fields;
  if (!f || typeof f !== 'object') return null;
  if (typeof f.sourceCode === 'string') return { key: 'sourceCode', code: f.sourceCode };
  for (const [key, v] of Object.entries(f)) {
    if (typeof v === 'string' && LOOKS_LIKE_CODE.test(v)) return { key, code: v };
  }
  return null;
}
const isCustomCode = (a) => codeOf(a) !== null;
const extFor = (runtime) => (String(runtime || '').toUpperCase().startsWith('PYTHON') ? 'py' : 'js');

// ---------- main ----------
console.log('Listing workflows...');
let summaries;
try {
  summaries = await listFlows();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
if (summaries.length === 0) {
  // Safety: never wipe the repo because of an empty/odd API answer.
  console.error('HubSpot returned 0 workflows. Aborting without changing anything.');
  process.exit(1);
}
console.log(`Found ${summaries.length} workflows. Reading details...`);

// One workflow that HubSpot can't serve must not block the rest: skip it, report it.
const failures = [];
const details = (
  await mapLimit(summaries, 5, async (f) => {
    try {
      return await api(`/automation/v4/flows/${f.id}`);
    } catch (e) {
      failures.push({ id: String(f.id), name: f.name || '(unnamed)', error: e.message.slice(0, 200) });
      console.warn(`Skipping workflow ${f.id}: ${e.message.slice(0, 200)}`);
      return null;
    }
  })
).filter(Boolean);
failures.sort((a, b) => Number(a.id) - Number(b.id));
if (failures.length > summaries.length / 2) {
  // Looks like a token problem or HubSpot outage, not one bad workflow. Don't touch the repo.
  console.error(`${failures.length} of ${summaries.length} workflows failed. Aborting without changing anything.`);
  process.exit(1);
}

// Diagnostic: which kinds of actions exist, and what fields they expose (names only, no values).
{
  const stats = new Map();
  for (const flow of details) {
    for (const a of flow.actions || []) {
      const k = `${a.type || '?'} / ${a.actionTypeId || '?'}`;
      const s = stats.get(k) || { count: 0, fields: new Set() };
      s.count++;
      for (const name of Object.keys(a.fields || {})) s.fields.add(name);
      stats.set(k, s);
    }
  }
  console.log('Action types seen (type / actionTypeId: count - field names):');
  for (const [k, s] of [...stats].sort((x, y) => y[1].count - x[1].count).slice(0, 40)) {
    console.log(`  ${k}: ${s.count} - ${[...s.fields].sort().join(', ')}`);
  }
}

const workflows = [];
for (const flow of details) {
  const codeActions = (flow.actions || []).filter(isCustomCode);
  if (codeActions.length === 0) continue;
  const dir = `${flow.id}-${slug(flow.name)}`;
  workflows.push({
    id: String(flow.id),
    dir,
    name: flow.name || '(unnamed)',
    enabled: flow.isEnabled === true,
    flowType: flow.type || flow.flowType || null,
    objectTypeId: flow.objectTypeId || null,
    updatedAt: flow.updatedAt || null,
    url: `https://app.hubspot.com/workflows/${PORTAL}/platform/flow/${flow.id}/edit`,
    actions: codeActions.map((a, n) => {
      const found = codeOf(a);
      const { [found.key]: sourceCode, ...settings } = a.fields;
      const ext = found.code.includes('def main') && !found.code.includes('exports.main') ? 'py' : extFor(settings.runtime);
      return {
        actionId: String(a.actionId),
        actionTypeId: a.actionTypeId || null,
        codeField: found.key,
        position: n + 1,
        file: `action-${a.actionId}.${ext}`,
        runtime: settings.runtime || null,
        secretNames: settings.secretNames || [],
        settings,
        code: sourceCode,
        codeHash: sha(sourceCode),
        lines: sourceCode.split('\n').length,
      };
    }),
  });
}
workflows.sort((a, b) => Number(a.id) - Number(b.id));
console.log(`${workflows.length} workflows contain custom code (${workflows.reduce((n, w) => n + w.actions.length, 0)} actions).`);

// ---------- write workflows/ (fully regenerated so deleted workflows disappear) ----------
const wfRoot = path.join(OUT, 'workflows');
// Keep the previous copy of any workflow we failed to read this time, so a HubSpot hiccup
// doesn't look like "code deleted" in git history.
const failedIds = new Set(failures.map((f) => f.id));
for (const d of await readdir(wfRoot).catch(() => [])) {
  if (!failedIds.has(d.split('-')[0])) await rm(path.join(wfRoot, d), { recursive: true, force: true });
}
await mkdir(wfRoot, { recursive: true });
for (const w of workflows) {
  const d = path.join(wfRoot, w.dir);
  await mkdir(d, { recursive: true });
  for (const a of w.actions) await writeFile(path.join(d, a.file), a.code.endsWith('\n') ? a.code : a.code + '\n');
  const meta = {
    id: w.id, name: w.name, enabled: w.enabled, flowType: w.flowType, objectTypeId: w.objectTypeId,
    updatedAt: w.updatedAt, url: w.url,
    customCodeActions: w.actions.map(({ code, ...rest }) => rest),
  };
  await writeFile(path.join(d, 'workflow.json'), JSON.stringify(meta, null, 2) + '\n');
}

// ---------- descriptions (create stubs, never overwrite) ----------
const descDir = path.join(OUT, 'descriptions');
await mkdir(descDir, { recursive: true });
const descPath = (w, a) => path.join(descDir, `${w.id}_${a.actionId}.md`);
const STUB = `<!-- Plain-English notes for this custom code action. The sync never overwrites this file. -->
**What it does:** TODO
**When it runs / trigger:** TODO
**Inputs (properties passed in):** TODO
**Outputs / what it changes:** TODO
**Secrets & external systems:** TODO
**Owner:** TODO
**Gotchas:**
`;
const field = (md, label) => {
  const m = md.match(new RegExp(`\\*\\*${label}:\\*\\*[ \\t]*(.*)`, 'i'));
  const v = m?.[1]?.trim();
  return v && v.toUpperCase() !== 'TODO' ? v : '';
};
for (const w of workflows) {
  for (const a of w.actions) {
    const p = descPath(w, a);
    a.description = (await exists(p)) ? await readFile(p, 'utf8') : (await writeFile(p, STUB), STUB);
    a.summary = field(a.description, 'What it does');
    a.owner = field(a.description, 'Owner');
  }
}

// ---------- catalog ----------
const cell = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const rows = workflows.flatMap((w) => w.actions.map((a) => ({ w, a })));
const byHash = new Map();
for (const r of rows) byHash.set(r.a.codeHash, [...(byHash.get(r.a.codeHash) || []), r]);

let md = `# Custom code action catalog

_Generated by \`scripts/sync-hubspot.mjs\` - do not edit by hand. Edit the files in \`descriptions/\` instead._

**${rows.length}** custom code actions across **${workflows.length}** workflows (portal ${PORTAL}).
**${rows.filter((r) => !r.a.summary).length}** still need a description.

| Workflow | On? | Object | Runtime | What it does | Owner | Code |
|---|---|---|---|---|---|---|
`;
for (const { w, a } of rows) {
  md += `| [${cell(w.name)}](${w.url}) | ${w.enabled ? 'Yes' : 'No'} | ${cell(w.objectTypeId)} | ${cell(a.runtime)} | ${
    a.summary ? cell(a.summary) : '**needs description**'
  } | ${cell(a.owner)} | [${a.file}](workflows/${w.dir}/${a.file}) ([notes](descriptions/${w.id}_${a.actionId}.md)) |\n`;
}
const shared = [...byHash.values()].filter((g) => g.length > 1);
if (shared.length) {
  md += `\n## Same code used in more than one workflow\n\nA fix to one copy probably needs to be made in all of them.\n\n`;
  for (const g of shared) {
    md += `- \`${g[0].a.codeHash}\` (${g[0].a.lines} lines): ${g.map((r) => `[${cell(r.w.name)}](${r.w.url})`).join(', ')}\n`;
  }
}
const secrets = new Map();
for (const { w, a } of rows) for (const s of a.secretNames) secrets.set(s, [...(secrets.get(s) || []), w.name]);
if (secrets.size) {
  md += `\n## Secrets referenced (names only)\n\n`;
  for (const [s, names] of [...secrets].sort()) md += `- \`${s}\`: ${[...new Set(names)].map(cell).join(', ')}\n`;
}
if (failures.length) {
  md += `\n## Could not be read on the last sync\n\nHubSpot returned an error for these workflows, so any custom code in them is missing from the table above (an older copy may still be in \`workflows/\`). Open them in HubSpot to check.\n\n`;
  for (const f of failures) {
    md += `- [${cell(f.name)}](https://app.hubspot.com/workflows/${PORTAL}/platform/flow/${f.id}/edit) (id ${f.id}): ${cell(f.error)}\n`;
  }
}
await writeFile(path.join(OUT, 'CATALOG.md'), md);

await writeFile(
  path.join(OUT, 'catalog.json'),
  JSON.stringify(
    workflows.map((w) => ({
      workflow: w.name, workflowId: w.id, enabled: w.enabled, url: w.url,
      actions: w.actions.map((a) => ({ actionId: a.actionId, runtime: a.runtime, codeHash: a.codeHash, summary: a.summary, owner: a.owner, file: `workflows/${w.dir}/${a.file}` })),
    })),
    null, 2,
  ) + '\n',
);

// Orphaned description files (workflow/action deleted in HubSpot) are kept but reported.
const live = new Set(rows.map(({ w, a }) => `${w.id}_${a.actionId}.md`));
const orphans = (await readdir(descDir)).filter((f) => f.endsWith('.md') && !live.has(f));
if (orphans.length) console.log(`Note: ${orphans.length} description file(s) no longer match a live action: ${orphans.join(', ')}`);
console.log('Done.');
