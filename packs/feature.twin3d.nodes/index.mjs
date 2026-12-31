/**
 * feature.twin3d.nodes — producer for `community.openflow3d.canvas.twin3d` artifacts (ADR 1251). The
 * `render` node checks an openflow3d scenario and emits the typed `{ artifact }` envelope;
 * the vendor.openwop.openflow3d-twin3d-viewer plugin renders it in a sandboxed frame.
 * The artifact type validates against openflow3d's own twin schema, vendored into
 * feature.twin3d.canvas-twin3d; this node's fail-fast checks use the node kinds and view
 * keys derived from that same schema (twinSchemaFacts.mjs, generated with it by
 * scripts/vendor-openflow3d-twin.mjs). Pure-JS, Node-20, no dependencies.
 */
import { ARTIFACT_TYPES, NODE_KINDS, VIEW_KEYS as SCHEMA_VIEW_KEYS } from './twinSchemaFacts.mjs';

// Node kinds are the vendored schema's, so the node refuses what the artifact type would
// refuse, with a path, instead of letting the host store the output untyped.
const KINDS = new Set(NODE_KINDS);
const VIEW_KEYS = new Set(SCHEMA_VIEW_KEYS);
const ARTIFACT_TYPE = ARTIFACT_TYPES[0];
const MAX_NODES = 2000;

function fail(message) { return Object.assign(new Error(message), { code: 'validation_error' }); }
function safeParse(s) { if (typeof s !== 'string') return null; try { return JSON.parse(s); } catch { return null; } }
function str(v, max) { if (typeof v !== 'string') return undefined; const t = v.trim(); if (!t) return undefined; return max && t.length > max ? t.slice(0, max) : t; }

/** Structural checks with the path of each problem; throws on the first few. */
export function checkScenario(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw fail('scenario must be an object');
  if (s.version !== 1) throw fail('scenario.version must be 1');
  if (!Array.isArray(s.nodes) || !s.nodes.length) throw fail('scenario.nodes must be a non-empty list');
  if (s.nodes.length > MAX_NODES) throw fail(`scenario.nodes has ${s.nodes.length} nodes; at most ${MAX_NODES}`);
  const ids = new Set();
  const problems = [];
  s.nodes.forEach((n, i) => {
    if (!n || typeof n !== 'object') return problems.push(`nodes[${i}] must be an object`);
    if (typeof n.type !== 'string' || !KINDS.has(n.type)) problems.push(`nodes[${i}].type must be an openflow3d node kind (${NODE_KINDS.join(', ')})`);
    if (typeof n.id !== 'string' || !n.id || n.id.includes('/')) problems.push(`nodes[${i}].id must be a non-empty string without "/"`);
    else if (ids.has(n.id)) problems.push(`nodes[${i}].id duplicates "${n.id}"`);
    else ids.add(n.id);
  });
  s.nodes.forEach((n, i) => {
    if (!n || typeof n !== 'object') return;
    for (const [k, v] of [['exits', n.exits], ['output', n.output]]) {
      const refs = Array.isArray(v) ? v : v === undefined ? [] : [v];
      refs.forEach((r, j) => { if (!ids.has(r)) problems.push(`nodes[${i}].${k}${Array.isArray(v) ? `[${j}]` : ''} names unknown node "${r}"`); });
    }
  });
  if (problems.length) throw fail(problems.slice(0, 5).join('; ') + (problems.length > 5 ? ` (+${problems.length - 5} more)` : ''));
}

function normalizeView(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw fail('view must be an object');
  const out = {};
  for (const [k, val] of Object.entries(v)) if (VIEW_KEYS.has(k)) out[k] = val;
  return Object.keys(out).length ? out : undefined;
}

export async function render(ctx) {
  const inputs = ctx?.inputs ?? {};
  const config = ctx?.config ?? {};
  const scenario = inputs.scenario ?? safeParse(inputs.source) ?? config.scenario ?? safeParse(config.source);
  checkScenario(scenario);
  const payload = { scenario };
  const title = str(inputs.title ?? config.title ?? scenario.name, 200);
  if (title) payload.title = title;
  const view = normalizeView(inputs.view ?? config.view);
  if (view) payload.view = view;
  return { status: 'success', outputs: { artifact: { artifactTypeId: ARTIFACT_TYPE, payload, ...(title ? { title } : {}) } } };
}

export const nodes = { 'feature.twin3d.nodes.render': render };
