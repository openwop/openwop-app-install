#!/usr/bin/env node
/**
 * ADR 0953 P1 — sandbox verification for the Facebook Page posting strategy.
 *
 * `facebook-page` stays `unsupported: not_sandbox_verified` until this check has
 * PASSED against a TEST Page and an operator lists it in
 * OPENWOP_SOCIAL_VERIFIED_PLATFORMS, citing the transcript in the ADR.
 *
 * It makes ONE post, with the SAME builders the adapter uses
 * (`backend/typescript/src/host/socialWire.ts`, bundled here at run time), using
 * the same two legs the broker runs: read the Page token with the user token, then
 * post with the Page token. It then deletes the post unless `--keep` is given.
 * The transcript redacts every token, including the derived Page token.
 *
 * IT NEVER RUNS BY ITSELF. Nothing in `npm run ci` calls it, and it refuses to
 * send unless all of these hold:
 *   - OPENWOP_SOCIAL_SANDBOX=1
 *   - OPENWOP_SANDBOX_META_USER_TOKEN: a user token from the app in DEVELOPMENT
 *     mode, for a person with a role on the app (never read from BYOK or the broker)
 *   - OPENWOP_SANDBOX_FB_TEST_PAGE_ID: an UNPUBLISHED test Page that person manages
 *
 * Usage:
 *   OPENWOP_SOCIAL_SANDBOX=1 OPENWOP_SANDBOX_META_USER_TOKEN=... OPENWOP_SANDBOX_FB_TEST_PAGE_ID=... \
 *     node scripts/social-sandbox-verify.mjs facebook-page post [--keep] [--out transcript.json]
 *
 *   node scripts/social-sandbox-verify.mjs --dry facebook-page post   # print the requests, send nothing
 *
 * P1b — `photo` posts one image by URL with the adapter's photo builder, reads the
 * post back (caption and picture) and deletes it. It also needs
 * OPENWOP_SANDBOX_IMAGE_URL: a public https image URL Meta can fetch, ideally a
 * signed asset URL from the deployed app (the adapter's own kind), which expires
 * within 15 minutes, so mint it just before the run.
 *   ... OPENWOP_SANDBOX_IMAGE_URL=https://... node scripts/social-sandbox-verify.mjs facebook-page photo
 */
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const backend = join(here, '..', 'backend', 'typescript');

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const keep = args.includes('--keep');
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
const [platform, check] = args.filter((a, i) => !a.startsWith('--') && (outIdx < 0 || i !== outIdx + 1));

function die(msg) {
  console.error(`social-sandbox-verify: ${msg}`);
  process.exit(2);
}

if (platform !== 'facebook-page') die('platform must be: facebook-page (other platforms land with ADR 0953 P4–P6)');
if (check !== 'post' && check !== 'photo') die('check must be: post or photo');

const env = (name) => process.env[name]?.trim() || undefined;
const userToken = env('OPENWOP_SANDBOX_META_USER_TOKEN');
const pageId = env('OPENWOP_SANDBOX_FB_TEST_PAGE_ID') ?? (dry ? '1234567890' : undefined);
if (!dry) {
  if (process.env.OPENWOP_SOCIAL_SANDBOX !== '1') die('refusing to send: set OPENWOP_SOCIAL_SANDBOX=1 to confirm this is a sandbox run');
  if (!userToken) die('refusing to send: OPENWOP_SANDBOX_META_USER_TOKEN is not set');
}
if (!pageId) die('OPENWOP_SANDBOX_FB_TEST_PAGE_ID is not set (an unpublished test Page)');
const imageUrl = env('OPENWOP_SANDBOX_IMAGE_URL') ?? (dry ? 'https://app.example.test/host/openwop-app/assets/tok?asig=v1.kid.0.sig' : undefined);
if (check === 'photo' && !/^https:\/\//.test(imageUrl ?? '')) die('OPENWOP_SANDBOX_IMAGE_URL must be a public https image URL for the photo check');

// One builder for this script and the adapter. esbuild is a backend devDependency.
const require = createRequire(join(backend, 'package.json'));
const esbuild = require('esbuild');
const bundled = await esbuild.build({
  entryPoints: [join(backend, 'src', 'host', 'socialWire.ts')],
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const wire = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);

if (!wire.validPageId(pageId)) die('OPENWOP_SANDBOX_FB_TEST_PAGE_ID must be a numeric Page id');
const base = wire.graphBase();
const { message, mechanism } = wire.withCaptionLabel(`OpenWOP sandbox check ${randomUUID()}`, { aiGenerated: true });
const feed = check === 'photo'
  ? wire.facebookPhotoRequest(base, { pageId, caption: message, imageUrl })
  : wire.facebookFeedRequest(base, { pageId, message });
// The signed image URL is a short-lived capability: the transcript keeps its path, not its signature.
const redactSig = (b) => (typeof b?.url === 'string' && b.url.includes('asig=') ? { ...b, url: b.url.replace(/asig=[^&]*/, 'asig=<redacted>') } : b);
const transcript = {
  adr: '0953 P1', platform, check, at: new Date().toISOString(),
  graphBase: base, disclosure: mechanism,
  exchange: { method: 'GET', url: wire.facebookPageTokenUrl(base, pageId), headers: { authorization: '<redacted user token>' } },
  request: { method: 'POST', url: feed.url, headers: { authorization: '<redacted page token>', 'content-type': 'application/json; charset=utf-8' }, body: redactSig(feed.body) },
};

if (dry) {
  console.log(JSON.stringify(transcript, null, 2));
  process.exit(0);
}

const redactBody = (b) => (b && typeof b === 'object' && 'access_token' in b ? { ...b, access_token: '<redacted>' } : b);
const ex = await fetch(transcript.exchange.url, { headers: { authorization: `Bearer ${userToken}` } });
let exJson; try { exJson = await ex.json(); } catch { exJson = null; }
transcript.exchange.response = { status: ex.status, body: redactBody(exJson) };
const pageToken = typeof exJson?.access_token === 'string' ? exJson.access_token : undefined;
let verdict = 'FAIL';
if (ex.ok && pageToken) {
  const res = await fetch(feed.url, { method: 'POST', headers: { authorization: `Bearer ${pageToken}`, 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(feed.body) });
  let json; try { json = await res.json(); } catch { json = null; }
  const parsed = check === 'photo' ? wire.parseFacebookPhotoPublish(res.status, json) : wire.parseFacebookPublish(res.status, json);
  transcript.response = { status: res.status, body: json, parsed };
  if (parsed.outcome === 'published') {
    // Read the post back: the PASS proves the exact text landed, not just acceptance.
    const fields = check === 'photo' ? 'message,full_picture' : 'message';
    const back = await fetch(`${base}/${parsed.platformPostId}?fields=${fields}`, { headers: { authorization: `Bearer ${pageToken}` } });
    let bj; try { bj = await back.json(); } catch { bj = null; }
    transcript.readBack = { status: back.status, body: bj };
    verdict = back.ok && bj?.message === message && (check !== 'photo' || typeof bj?.full_picture === 'string') ? 'PASS' : 'FAIL';
    if (!keep) {
      const del = await fetch(`${base}/${parsed.platformPostId}`, { method: 'DELETE', headers: { authorization: `Bearer ${pageToken}` } });
      let dj; try { dj = await del.json(); } catch { dj = null; }
      transcript.cleanup = { status: del.status, body: dj };
    }
  }
}
transcript.verdict = verdict;

const text = JSON.stringify(transcript, null, 2);
if (outPath) writeFileSync(outPath, `${text}\n`);
console.log(text);
process.exit(verdict === 'PASS' ? 0 : 1);
