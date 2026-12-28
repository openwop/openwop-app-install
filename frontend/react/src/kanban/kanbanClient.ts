/**
 * Kanban host-extension client (RFCS/0086 "named workflow agents" demo).
 *
 *   GET    /host/openwop-app/kanban/boards                  → { boards }
 *   POST   /host/openwop-app/kanban/boards                  → board
 *   GET    /host/openwop-app/kanban/boards/:boardId         → { board, cards, workItems }
 *   POST   /host/openwop-app/kanban/boards/:id/work-items/:id/run → normal run
 *   DELETE /host/openwop-app/kanban/boards/:boardId
 *   POST   /host/openwop-app/kanban/boards/:boardId/cards   → card
 *   PATCH  /host/openwop-app/kanban/cards/:cardId           → { card, triggeredRunId }
 *   DELETE /host/openwop-app/kanban/cards/:cardId
 *
 * Tenant scoping is the backend's job (board ownership from the caller's
 * principal); the client never sends a tenantId. A `columnId` change on
 * PATCH MOVES the card — and a move into a trigger column starts a run,
 * whose id comes back as `triggeredRunId`.
 */

import { authedHeaders, config, fetchOpts } from '../client/config.js';
import { directHostSelectionHeaders } from '../client/directHostSelection.js';

export interface KanbanColumn {
  id: string;
  name: string;
  triggerWorkflowId?: string;
  /** ADR 0049 — the board's terminal (Done) lane. A card here is complete. */
  terminal?: boolean;
  /** KB-R2-5 — soft WIP limit: a visual count/limit signal that NEVER blocks. */
  wipLimit?: number;
}

export type KanbanCardSource = 'human' | 'workflow' | 'agent' | 'discord' | 'schedule' | 'api';

export interface KanbanCard {
  id: string;
  boardId: string;
  columnId: string;
  title: string;
  description?: string;
  workflowId?: string;
  lastRunId?: string;
  /** ADR 0774 D3 — the state of `lastRunId`, durable on the card. Absent when
   *  unknown (e.g. a human trigger-lane run that has not reported back). */
  lastRunStatus?: 'running' | 'completed' | 'failed' | 'cancelled';
  source?: KanbanCardSource;
  sourceLabel?: string;
  /** ADR 1138 D1 — where the card's work happens (an app path) and its link label. */
  sourceRef?: { label: string; path: string };
  priority?: 'low' | 'normal' | 'high';
  dueAt?: string;
  /** Who created the task (the source chip says HOW it arrived; this says WHO). */
  createdBy?: string;
  /** Why this task is assigned to the board's agent (the "why Sally?" answer). */
  assignmentReason?: string;
  /** ADR 0829 P4 — the handoff note the assigner wrote for the current assignee
   *  (read it through `runs/handoffNote.ts`; it is untrusted text). */
  handoff?: unknown;
  /** ADR 0829 P4 — who wrote `handoff`, and when. */
  handoffBy?: string;
  handoffAt?: string;
  /** Free-text note on what's blocking the task (lightweight; not a graph). */
  blockerNote?: string;
  /** ADR 0049 — the single accountable assignee (a userId). */
  assigneeId?: string;
  /** ADR 0049 — role-addressed + unclaimed; surfaces in every holder's mirror. */
  assigneeRole?: string;
  /** ADR 0049 — set when the card first entered a terminal column. */
  completedAt?: string;
  /** Optional reusable work-item aggregate behind this card. Legacy cards omit it. */
  workItemId?: string;
  order: number;
  /** ADR 1155 D1 — stable grouping keys (at most 8). */
  facets?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

/** A redacted, board-facing projection of the reusable core WorkItem. It is
 * deliberately source/canvas neutral: an App Builder plan, a CRM playbook, or
 * another canvas type can all use the same board interaction and API shape. */
export interface KanbanWorkItem {
  workItemId: string;
  boardId: string;
  cardId: string;
  /** Safe board projection: extension-defined ids and references remain in the
   * authoritative work item, not every board reader's browser. */
  scope: { kind: string };
  source: { kind: string };
  dependencyCount: number;
  workflowId?: string;
  state: 'proposed' | 'ready' | 'running' | 'blocked' | 'completed' | 'cancelled';
  order: number;
  execution: {
    mode: 'manual' | 'auto';
    maxAttempts: number;
    attempts: number;
    status: 'idle' | 'starting' | 'running' | 'failed' | 'succeeded';
    runId?: string;
    lastError?: string;
  };
  createdAt: string;
  updatedAt: string;
}

/** ADR 0049 — a card on the "assigned to me" mirror, carrying its origin-board
 *  provenance (the card stays in its board; this is a derived view). */
export type AssignedCard = KanbanCard & {
  boardName: string;
  columnName: string;
  terminal: boolean;
  /** ADR 1138 D2 — the board's completion lane, the mirror's Done target. */
  doneColumnId?: string;
};

export interface KanbanBoard {
  id: string;
  tenantId: string;
  name: string;
  columns: KanbanColumn[];
  rosterId?: string;
  /** ADR 0045 — the canonical owner. A board an agent files onto (`kanban.add-todo`,
   *  `ensureSubjectBoard`) carries ONLY this, not the legacy `rosterId`. */
  ownerSubject?: { kind: string; id: string };
  /** ADR 1155 D7 — the facet key the board groups its swimlanes by, by default. */
  groupBy?: string;
  createdAt: string;
  updatedAt: string;
}

const base = `${config.baseUrl}/host/openwop-app/kanban`;
// The board change stream rides the SSE base (direct to Cloud Run), never the
// `/api` Hosting proxy: the proxy buffers `text/event-stream` AND does not pass
// the browser's abort through, so every board visit held a per-tenant SSE slot
// for the full 3600 s request timeout (MEASURED 2026-10-09: 8 of 8 board
// streams ran 3601 s; 20 slots exhausted by one user).
const streamBase = `${config.sseBaseUrl}/host/openwop-app/kanban`;
const jsonHeaders = (): HeadersInit => authedHeaders({ 'content-type': 'application/json' });

export async function listBoards(): Promise<KanbanBoard[]> {
  const res = await fetch(`${base}/boards`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw new Error(`listBoards returned ${res.status}`);
  return ((await res.json()) as { boards: KanbanBoard[] }).boards;
}

export type KanbanBoardWithCards = KanbanBoard & { cards: KanbanCard[] };

/** Boards + their cards in ONE request (`?include=cards`). Lets the agents
 *  dashboard render every agent's lane preview without an N+1 `getBoard`. */
export async function listBoardsWithCards(): Promise<KanbanBoardWithCards[]> {
  const res = await fetch(`${base}/boards?include=cards`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw new Error(`listBoardsWithCards returned ${res.status}`);
  return ((await res.json()) as { boards: KanbanBoardWithCards[] }).boards;
}

export async function createBoard(input: {
  name: string;
  triggerWorkflowId?: string;
  rosterId?: string;
  columns?: KanbanColumn[];
}): Promise<KanbanBoard> {
  const res = await fetch(`${base}/boards`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  if (!res.ok) throw new Error(`createBoard returned ${res.status}`);
  return (await res.json()) as KanbanBoard;
}

/** ADR 1155 D3 — one page of a board: `limit` turns paging on. */
export interface BoardPageParams extends BoardDueRange { limit: number; cursor?: string; column?: string }

/** issue 7224: only cards due from `dueFrom` to `dueTo`, both days included (`YYYY-MM-DD`).
 *  The host applies it on a PAGED read only; an undated card never matches. */
export interface BoardDueRange { dueFrom?: string; dueTo?: string }

/** A board read. `total` and `nextCursor` are present only on a paged read from a
 *  host that pages; an unpaged read, or an older host, returns every card. */
export interface KanbanBoardRead {
  board: KanbanBoard;
  cards: KanbanCard[];
  workItems: KanbanWorkItem[];
  total?: number;
  nextCursor?: string;
}

export async function getBoard(boardId: string, page?: BoardPageParams): Promise<KanbanBoardRead> {
  const query = page
    ? `?${new URLSearchParams({
      limit: String(page.limit),
      ...(page.cursor ? { cursor: page.cursor } : {}),
      ...(page.column ? { column: page.column } : {}),
      ...(page.dueFrom ? { dueFrom: page.dueFrom } : {}),
      ...(page.dueTo ? { dueTo: page.dueTo } : {}),
    }).toString()}`
    : '';
  const res = await fetch(`${base}/boards/${encodeURIComponent(boardId)}${query}`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw new Error(`getBoard returned ${res.status}`);
  return (await res.json()) as KanbanBoardRead;
}

/** ADR 1155 P5b — the most cards a page holds, and so the page size the whole reads use. */
const WHOLE_READ_PAGE = 100;

/** Every card of a board, read a page at a time: a host refuses an unpaged read of a
 *  board above 2,000 cards. An older host ignores `limit` and returns every card in
 *  the first response, with no `nextCursor`. */
export async function getWholeBoard(boardId: string): Promise<Pick<KanbanBoardRead, 'board' | 'cards' | 'workItems'>> {
  const first = await getBoard(boardId, { limit: WHOLE_READ_PAGE });
  const cards = [...first.cards];
  const workItems = [...(first.workItems ?? [])];
  const seen = new Set<string>();
  for (let cursor = first.nextCursor; cursor; ) {
    if (seen.has(cursor)) throw new Error(`getBoard repeated page cursor ${cursor}`);
    seen.add(cursor);
    const page = await getBoard(boardId, { limit: WHOLE_READ_PAGE, cursor });
    cards.push(...page.cards);
    workItems.push(...(page.workItems ?? []));
    cursor = page.nextCursor;
  }
  return { board: first.board, cards, workItems };
}

/** Start a manually-dispatched reusable WorkItem. The selected workflow remains
 * a tenant-owned Builder workflow; the backend reserves and delivers it through
 * the normal run lifecycle instead of creating a Kanban-specific runner. */
export async function runWorkItem(boardId: string, workItemId: string): Promise<{ workItem: KanbanWorkItem; runId: string }> {
  const res = await fetch(
    `${base}/boards/${encodeURIComponent(boardId)}/work-items/${encodeURIComponent(workItemId)}/run`,
    fetchOpts({ method: 'POST', headers: jsonHeaders() }),
  );
  if (!res.ok) throw new Error(`runWorkItem returned ${res.status}`);
  return (await res.json()) as { workItem: KanbanWorkItem; runId: string };
}

/** ADR 0025 — the caller's personal "My Board", ensured server-side (idempotent).
 *  Surfaces the human as a board-owning orchestration principal, mirroring the
 *  agent profile's board. Returns the board + its cards in one round trip. */
export async function getPersonalBoard(): Promise<{ board: KanbanBoard; cards: KanbanCard[] }> {
  const res = await fetch(`${base}/boards/personal`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) throw new Error(`getPersonalBoard returned ${res.status}`);
  return (await res.json()) as { board: KanbanBoard; cards: KanbanCard[] };
}

/** Rename a board — `name` is the only mutable field (owner/columns are
 *  deliberately immutable via PATCH; see the route's architect note). */
export async function patchBoard(boardId: string, input: { name: string }): Promise<KanbanBoard> {
  const res = await fetch(`${base}/boards/${encodeURIComponent(boardId)}`, fetchOpts({
    method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(input),
  }));
  if (!res.ok) throw new Error(`patchBoard returned ${res.status}`);
  return (await res.json()) as KanbanBoard;
}

/** KB-R2-5 — set (1–999) or clear (null) a column's soft WIP limit. The one
 *  mutable column field, on its own narrow route (the board PATCH still
 *  rejects column edits). */
export async function setColumnLimit(boardId: string, columnId: string, wipLimit: number | null): Promise<KanbanBoard> {
  const res = await fetch(`${base}/boards/${encodeURIComponent(boardId)}/columns/${encodeURIComponent(columnId)}/limit`, fetchOpts({
    method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify({ wipLimit }),
  }));
  if (!res.ok) throw new Error(`setColumnLimit returned ${res.status}`);
  return (await res.json()) as KanbanBoard;
}

export async function deleteBoard(boardId: string): Promise<void> {
  const res = await fetch(`${base}/boards/${encodeURIComponent(boardId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) throw new Error(`deleteBoard returned ${res.status}`);
}

export async function createCard(
  boardId: string,
  input: {
    title: string;
    columnId: string;
    description?: string;
    workflowId?: string;
    source?: KanbanCardSource;
    sourceLabel?: string;
    priority?: 'low' | 'normal' | 'high';
    dueAt?: string;
    createdBy?: string;
    assignmentReason?: string;
    blockerNote?: string;
  },
): Promise<KanbanCard> {
  const res = await fetch(
    `${base}/boards/${encodeURIComponent(boardId)}/cards`,
    fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }),
  );
  if (!res.ok) throw new Error(`createCard returned ${res.status}`);
  return (await res.json()) as KanbanCard;
}

/** PATCH a card. A `columnId` change moves it; the response carries the
 *  started run id (or null) when the move lands in a trigger column. */
export async function patchCard(
  cardId: string,
  patch: {
    title?: string;
    description?: string;
    workflowId?: string;
    columnId?: string;
    /** Core relative position. A canvas may use this without owning a second
     * ordered-list implementation; omit both to append to the lane. */
    beforeCardId?: string;
    afterCardId?: string;
    source?: KanbanCardSource;
    sourceLabel?: string;
    priority?: 'low' | 'normal' | 'high';
    dueAt?: string;
    createdBy?: string;
    assignmentReason?: string;
    blockerNote?: string;
    /** ADR 0963 — apply `blockerNote` only if the stored note is still this one (409 otherwise). */
    ifBlockerNote?: string;
    /** ADR 1155 D1 — merged; a key set to `null` clears it, `null` clears the map. */
    facets?: Record<string, string | null> | null;
  },
): Promise<{ card: KanbanCard; triggeredRunId: string | null }> {
  const res = await fetch(
    `${base}/cards/${encodeURIComponent(cardId)}`,
    fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch) }),
  );
  // `status` rides the error so a caller can tell a 409 (the card changed under a
  // conditional write, ADR 0963) from a failure.
  if (!res.ok) throw Object.assign(new Error(`patchCard returned ${res.status}`), { status: res.status });
  return (await res.json()) as { card: KanbanCard; triggeredRunId: string | null };
}

/**
 * Subscribe to a board's live-change stream (SSE). Calls `onChange` whenever
 * the board's cards/columns change (from this or another client), so the page
 * can refetch. Uses a fetch-based reader (not native EventSource) so the
 * bearer Authorization header is sent; cookie mode works via credentials.
 * Returns an unsubscribe fn (aborts the stream and stops reconnecting).
 *
 * The server ends each stream after a bounded lifetime (routes/kanban.ts
 * `KANBAN_STREAM_MAX_AGE_MS`), because an in-page abort never reached the
 * container in prod and every stream held a cap slot for the full hour. So a
 * stream that ENDS while still subscribed reconnects: after 1 s on a clean
 * end, with backoff (5 s → 60 s) on a refusal or network error. The caller's
 * 5 s poll covers the gap.
 */
export function subscribeBoardEvents(boardId: string, onChange: () => void): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const wait = (ms: number) => new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
  void (async () => {
    let backoffMs = 5_000;
    while (!signal.aborted) {
      let clean = false;
      try {
        const res = await fetch(
          `${streamBase}/boards/${encodeURIComponent(boardId)}/events`,
          // ADR 1158 — the direct host never sees this origin's cookie, so the
          // active workspace rides the selection header (a non-org board's
          // access is decided by the resolved tenant).
          fetchOpts({ headers: { ...authedHeaders({ accept: 'text/event-stream' }), ...(await directHostSelectionHeaders()) }, signal }),
        );
        if (res.ok && res.body) {
          backoffMs = 5_000;
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            // A `board.changed` event line is enough to trigger a refetch; we
            // don't parse the data payload (the client re-reads the board).
            if (buf.includes('event: board.changed')) {
              buf = '';
              onChange();
            } else if (buf.length > 8192) {
              buf = buf.slice(-1024); // bound the buffer between events/heartbeats
            }
          }
          clean = true;
        }
      } catch {
        /* aborted (the loop exits) or network drop (back off and retry) */
      }
      if (signal.aborted) return;
      if (clean) {
        await wait(1_000);
      } else {
        await wait(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 60_000);
      }
    }
  })();
  return () => controller.abort();
}

export async function deleteCard(cardId: string): Promise<void> {
  const res = await fetch(`${base}/cards/${encodeURIComponent(cardId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) throw new Error(`deleteCard returned ${res.status}`);
}

/** ADR 0049 — the caller's "assigned to me" live mirror: every card across the
 *  active workspace addressed to them (direct or via a role they hold), grouped
 *  with its origin-board name. A derived view — these are the same records the
 *  origin boards render. */
export async function listAssignedToMe(): Promise<AssignedCard[]> {
  // ADR 1155 P5b — read a page at a time; the host refuses an unpaged read above
  // 2,000 cards. An older host ignores `limit` and answers with every card at once.
  const cards: AssignedCard[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ limit: String(WHOLE_READ_PAGE), ...(cursor ? { cursor } : {}) });
    const res = await fetch(`${base}/assigned?${query.toString()}`, fetchOpts({ headers: authedHeaders() }));
    if (!res.ok) throw new Error(`listAssignedToMe returned ${res.status}`);
    const body = (await res.json()) as { cards: AssignedCard[]; nextCursor?: string };
    cards.push(...body.cards);
    cursor = body.nextCursor;
    if (cursor !== undefined && seen.has(cursor)) throw new Error(`listAssignedToMe repeated page cursor ${cursor}`);
    if (cursor !== undefined) seen.add(cursor);
  } while (cursor);
  return cards;
}

/** ADR 0049 — assign a card to a person, address it to a role, or unassign
 *  (`assigneeId: null`). The card never leaves its origin board. */
export async function assignCard(
  cardId: string,
  input: { assigneeId?: string | null; assigneeRole?: string; comment?: string; notifyAssignee?: boolean; handoff?: HandoffNoteDraft },
): Promise<{ card: KanbanCard }> {
  const res = await fetch(
    `${base}/cards/${encodeURIComponent(cardId)}/assign`,
    fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }),
  );
  if (!res.ok) throw new Error(`assignCard returned ${res.status}`);
  return (await res.json()) as { card: KanbanCard };
}

/** ADR 0049 — claim a role-addressed (unclaimed) card; the caller becomes the
 *  accountable assignee. */
export async function claimCard(cardId: string): Promise<{ card: KanbanCard }> {
  const res = await fetch(
    `${base}/cards/${encodeURIComponent(cardId)}/claim`,
    fetchOpts({ method: 'POST', headers: jsonHeaders() }),
  );
  if (!res.ok) throw new Error(`claimCard returned ${res.status}`);
  return (await res.json()) as { card: KanbanCard };
}

/** ADR 0829 P4 — the note a person writes when handing a card on. The server
 *  normalizes it (caps, `producedBy: 'human'`) and rejects one with no intent. */
export interface HandoffNoteDraft {
  intent: string;
  decisions?: { summary: string }[];
  openQuestions?: string[];
  tried?: { approach: string }[];
  /** A person's own judgement, picked as low / medium / high (see `HANDOFF_CONFIDENCE`). */
  confidence?: { value: number; basis?: string };
}

/** issue 5965 — is this the agent's own board? The backend's `boardSubject` rule: the
 *  canonical `ownerSubject` wins, the legacy `rosterId` is read as `{kind:'agent'}`.
 *  Matching `rosterId` alone missed every board `kanban.add-todo` created, so the
 *  agent's cards never showed. */
export function isAgentBoard(board: Pick<KanbanBoard, 'rosterId' | 'ownerSubject'>, rosterId: string): boolean {
  if (board.ownerSubject) return board.ownerSubject.kind === 'agent' && board.ownerSubject.id === rosterId;
  return board.rosterId === rosterId;
}
