/**
 * ADR 1170 — "Download my data": the self-serve right of access.
 *
 * `GET /host/openwop-app/account/data-export` returns one JSON document with
 * the caller's own data in their personal workspace and every shared workspace
 * they belong to. This saves it as a file. The backend allows one export a
 * minute per person and answers 429 with `Retry-After` inside that window.
 */
import { config, authedHeaders, fetchOpts } from '../client/config.js';

export type DownloadMyDataResult =
  | { ok: true; complete: boolean }
  | { ok: false; reason: 'throttled'; retryAfterS: number }
  | { ok: false; reason: 'failed'; status: number };

export async function downloadMyData(): Promise<DownloadMyDataResult> {
  const res = await fetch(
    `${config.baseUrl}/host/openwop-app/account/data-export`,
    fetchOpts({ headers: authedHeaders({ accept: 'application/json' }) }),
  );
  if (res.status === 429) {
    return { ok: false, reason: 'throttled', retryAfterS: Math.max(1, Number(res.headers.get('retry-after')) || 60) };
  }
  if (!res.ok) return { ok: false, reason: 'failed', status: res.status };
  const blob = await res.blob();
  // The body says whether every store answered; a partial export still saves.
  let complete = true;
  try {
    const parsed = JSON.parse(await blob.text()) as { ok?: unknown };
    complete = parsed.ok === true;
  } catch { /* the file is saved as sent either way */ }
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'data-export.json';
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // Deferred: some Safari versions cancel a download whose object URL is
    // revoked in the same task as the click (review).
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return { ok: true, complete };
}
