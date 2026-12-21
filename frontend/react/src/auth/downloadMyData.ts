/**
 * ADR 1170 — "Download my data": the self-serve right of access.
 *
 * `GET /host/openwop-app/account/data-export` returns one JSON document with
 * the caller's own data in their personal workspace and every shared workspace
 * they belong to. This saves it as a file. The backend allows one export a
 * minute per person and answers 429 with `Retry-After` inside that window.
 *
 * ADR 1170 P3: when the operator stores exports behind a link
 * (`OPENWOP_SUBJECT_EXPORT_DELIVERY`), the answer is a small `{ delivery: 'link' }`
 * body instead. This then asks for the link's short-lived signed URL and opens it,
 * which downloads a zip holding the same JSON document. Opening it is a
 * navigation, not a fetch, so the storage host never needs to be in the CSP.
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
  let link: string | null = null;
  try {
    const parsed = JSON.parse(await blob.text()) as { ok?: unknown; delivery?: unknown; download?: unknown };
    complete = parsed.ok === true;
    if (parsed.delivery === 'link' && typeof parsed.download === 'string') link = parsed.download;
  } catch { /* the file is saved as sent either way */ }
  if (link !== null) return openStoredExport(link, complete);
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

/** ADR 1170 P3 — fetch a stored export's signed URL (only its owner gets one) and
 *  open it. The browser saves the zip under the storage host's name. */
async function openStoredExport(download: string, complete: boolean): Promise<DownloadMyDataResult> {
  if (!download.startsWith('/host/openwop-app/account/data-export?link=')) return { ok: false, reason: 'failed', status: 0 };
  const r = await followStoredExportLink(download);
  return r.ok ? { ok: true, complete } : { ok: false, reason: 'failed', status: r.status };
}

/**
 * ADR 1170 P3/P3b — the shared second step for both doors: ask the API for the
 * stored copy's short-lived signed URL and open it as a navigation (so the
 * storage host never needs to be in the CSP). The CALLER checks `download` is
 * its own door's same-origin path before calling. Accepts only an `https://`
 * URL or a same-origin path (never `//host`); a path gets the API base.
 */
export async function followStoredExportLink(download: string): Promise<{ ok: true } | { ok: false; status: number }> {
  const res = await fetch(`${config.baseUrl}${download}`, fetchOpts({ headers: authedHeaders({ accept: 'application/json' }) }));
  if (!res.ok) return { ok: false, status: res.status };
  const body = (await res.json().catch(() => null)) as { url?: unknown } | null;
  if (!body || typeof body.url !== 'string' || !/^(https:\/\/|\/(?!\/))/.test(body.url)) return { ok: false, status: res.status };
  const a = document.createElement('a');
  // A real backend signs an absolute storage URL; the memory backend answers an
  // API path, which needs the API base (`/api` behind Hosting) like any call.
  a.href = body.url.startsWith('/') ? `${config.baseUrl}${body.url}` : body.url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  return { ok: true };
}
