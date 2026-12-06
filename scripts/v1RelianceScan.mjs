/**
 * The scanner behind `check-v1-reliance.mjs` (ADR 0642), split out so its reach
 * can be pinned by a test (`backend/typescript/test/check-v1-reliance.test.ts`)
 * instead of trusted.
 *
 * ADR 0786 — ONE third-party exemption, and its reach is deliberate:
 *   - Stripe's REST API is versioned `/v1/…`. Those paths are STRIPE's, not the
 *     OpenWOP wire, and no OpenWOP cutover moves them. Stripe HTTP has ONE owner
 *     (`features/billing/stripeApi.ts`) and ONE choke (`stripeRequest(`), so a line
 *     is exempt only when it is IN that file AND calls `stripeRequest(` on the same
 *     line. Keying on the choke beats a path allowlist that drifts.
 *   - The scan is LINE-based, so a multi-line call whose `/v1/…` argument sits on
 *     its own line is COUNTED. Stated, pinned by a test, and conservative: the
 *     exemption can only ever under-reach.
 *   - `stripeChokeViolations` makes the exemption unable to hide an OpenWOP path:
 *     `stripeRequest(` anywhere else is a violation (a same-named wrapper could
 *     carry an OpenWOP call), and so is `stripeApiBase()` no longer defaulting to
 *     `https://api.stripe.com` (a path sent through the choke must only ever reach
 *     Stripe).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const STRIPE_CHOKE_FILE = 'features/billing/stripeApi.ts';
export const V1_PATH = '/v1/[a-zA-Z0-9._{}$/-]*';

/**
 * ADR 0812 P4 slice 2b — a line carrying this marker is a DELIBERATE `/v1`
 * spelling that is not a call on the v1 wire (a persisted idempotency-key
 * namespace, a recogniser for links already sent in email). It is skipped by
 * `scanMatches` and counted separately by `keptLines`, which the ratchet holds,
 * so a new KEEP is a stated, reviewable change and never a silent one.
 */
export const KEEP_MARKER = 'ADR 0812 KEEP';

/**
 * The `/v1/…` spelling of one of THIS host's own paths: `host/…`, or a path
 * whose first segment is a v2 protocol root (`segments`, derived by the caller
 * from schemas/v2/path-manifest.json). A third-party API that happens to be
 * versioned `/v1` (OpenAI, Gmail, GCS, the pack registry's `/v1/packs`) is not
 * v1 reliance and does not match.
 */
export function ownV1Pattern(segments) {
  const esc = segments.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return `/v1/(host/|(${esc.join('|')})([/?:'"\`]|$))`;
}

/**
 * Third-party hosts whose `/v1/` paths are THEIR API version, not the OpenWOP
 * wire. Reviewed: each entry is an EXACT host (no wildcard, no subdomain) plus
 * the reason, and adding one is a stated change in this file. A `/v1/` match is
 * exempt only when it sits inside a literal `https://<host>/…` URL on the same
 * line (`isThirdPartyHostMatch`); a host built from parts (`${base}/v1/…`) is
 * never exempt, so like the Stripe choke this can only ever under-reach.
 *
 * Why it exists: CasaVoga's QuickBooks test asserted Intuit's token endpoint and
 * the test-corpus ratchet read it as OpenWOP v1 reliance (284 -> 285). The
 * workaround (building the URL from parts) hid it from the scanner rather than
 * explaining it; this names it instead.
 */
export const THIRD_PARTY_V1_HOSTS = Object.freeze([
  Object.freeze({ host: 'oauth.platform.intuit.com', reason: "Intuit's OAuth 2.0 token endpoint (/oauth2/v1/tokens/bearer): QuickBooks' API version, not OpenWOP's" }),
]);

const THIRD_PARTY_HOST_SET = new Set(THIRD_PARTY_V1_HOSTS.map((h) => h.host.toLowerCase()));
const LITERAL_URL = /https?:\/\/([A-Za-z0-9.-]+)(?::\d+)?[^\s'"`]*/g;

/** Is the match at `index` in `text` inside a literal URL on an allowlisted third-party host? */
export function isThirdPartyHostMatch(text, index) {
  for (const u of text.matchAll(LITERAL_URL)) {
    const start = u.index ?? 0;
    if (index >= start && index < start + u[0].length) return THIRD_PARTY_HOST_SET.has(u[1].toLowerCase());
  }
  return false;
}

/** Is this code line an exempt Stripe call? `file` is the path as grep printed it. */
export function isThirdPartyApiCall(file, line) {
  return file.replace(/\\/g, '/').endsWith(STRIPE_CHOKE_FILE) && /\bstripeRequest\(/.test(line);
}

/**
 * Every CODE-line match of `pattern` under `dir` (relative to `root`) — comments,
 * test files (via `excludes`) and exempt third-party calls excluded.
 *
 * #4484 — scans the git INDEX (`git grep`), not the filesystem. `grep -r` counted
 * untracked files, so a concurrent vitest run's transient `.ts` under `test/` read
 * as new reliance (+2, 936 → 938, gone on a clean tree, twice). `includes` are
 * filename globs and `excludes` keep their grep spelling (`--exclude=<glob>`,
 * `--exclude-dir=<name>`); both become pathspecs under `dir`.
 */
export function scanMatches(root, dir, pattern, includes, excludes = []) {
  return scanSites(root, dir, pattern, includes, excludes).map((x) => x.match);
}

/**
 * `git grep -n<flags>` under `dir` — the #4484 index scan shared by every reader
 * here. `includes` are filename globs, `excludes` keep their grep spelling.
 */
function gitGrepLines(root, flags, pattern, dir, includes, excludes = []) {
  const d = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  const specs = includes.map((inc) => `:(glob)${d}/**/${inc}`);
  for (const ex of excludes) {
    const file = /^--exclude=(.+)$/.exec(ex)?.[1];
    const sub = /^--exclude-dir=(.+)$/.exec(ex)?.[1];
    if (file) specs.push(`:(glob,exclude)${d}/**/${file}`);
    else if (sub) specs.push(`:(glob,exclude)${d}/**/${sub}/**`);
    else throw new Error(`scanMatches: unsupported exclude ${ex}`);
  }
  try {
    return execFileSync('git', ['grep', '--no-color', `-n${flags}`, pattern, '--', ...specs], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n');
  } catch (err) {
    if (err?.status === 1) return [];   // git grep exits 1 on no match
    throw err;                          // not a repo, bad pattern: fail, never read as zero
  }
}

/** `scanMatches` with locations: `{ file, line, match }` per match, for error output. */
export function scanSites(root, dir, pattern, includes, excludes = []) {
  const lines = gitGrepLines(root, 'E', pattern, dir, includes, excludes);
  const re = new RegExp(pattern, 'g');
  const out = [];
  for (const raw of lines) {
    if (!raw) continue;
    const loc = /^([^:]+):(\d+):/.exec(raw);
    const file = loc?.[1] ?? '';
    const text = raw.replace(/^[^:]+:\d+:/, '');          // strip `path:line:`
    const t = text.trimStart();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
    if (text.includes(KEEP_MARKER)) continue;
    if (isThirdPartyApiCall(file, text)) continue;
    for (const m of text.matchAll(re)) {
      if (isThirdPartyHostMatch(text, m.index ?? 0)) continue;
      out.push({ file, line: Number(loc?.[2] ?? 0), match: m[0] });
    }
  }
  return out;
}

/**
 * `/v1` as a whole path segment: followed by `/`, a quote, `$`, whitespace or
 * the end of the line, never by a word character (`/v10`, `/v1beta` are not it).
 */
export const KEPT_V1_SPELLING = /\/v1(?!\w)/;

/**
 * Lines under `dirs` carrying `KEEP_MARKER` that also spell `/v1` — the ratcheted
 * KEEP set.
 *
 * ADR 1194 (accepted answer 8): this used to match only `/v1/`, so a marked line
 * spelling `'/v1'` (the OAuth redirect twin) or `` `/v1${VENDOR_ROOT}` `` (the A2A
 * inbound path) was skipped by the scan AND invisible to the ratchet. Every KEEP
 * line that spells `/v1` now counts.
 */
export function keptLines(root, dirs, includes) {
  const out = [];
  for (const dir of dirs) {
    if (!existsSync(join(root, dir))) continue;
    const lines = gitGrepLines(root, 'F', KEEP_MARKER, dir, includes);
    for (const line of lines) if (line && KEPT_V1_SPELLING.test(line.replace(/^[^:]+:\d+:/, ''))) out.push(line.replace(/:\d+:.*/, ''));
  }
  return out;
}

/** Reasons the Stripe exemption would be unsafe in the tree at `root` (empty = safe). */
export function stripeChokeViolations(root, srcDir = 'backend/typescript/src') {
  const out = [];
  let hits = [];
  try {
    hits = execFileSync('grep', ['-rlE', '\\bstripeRequest\\(', srcDir, '--include=*.ts'], { cwd: root, encoding: 'utf8' })
      .split('\n').filter(Boolean);
  } catch { hits = []; }
  for (const f of hits) {
    if (!f.replace(/\\/g, '/').endsWith(STRIPE_CHOKE_FILE)) {
      out.push(`stripeRequest( appears outside ${STRIPE_CHOKE_FILE}: ${f} — the v1 exemption is keyed on the ONE Stripe choke`);
    }
  }
  const choke = join(root, srcDir, STRIPE_CHOKE_FILE);
  if (existsSync(choke)) {
    const src = readFileSync(choke, 'utf8');
    if (!/function stripeApiBase\(\)[\s\S]{0,200}\?\?\s*'https:\/\/api\.stripe\.com'/.test(src)) {
      out.push(`${STRIPE_CHOKE_FILE}: stripeApiBase() no longer defaults to 'https://api.stripe.com' — a path sent through stripeRequest( might not be Stripe's`);
    }
  }
  return out;
}
