/**
 * Kanban boards — host-extension routes (non-normative).
 *
 * Surface under `/v1/host/openwop-app/kanban/*`:
 *   GET    /boards                       list the caller's boards
 *   POST   /boards                       create a board (default To Do/Doing/Done lanes)
 *   GET    /boards/:boardId              board + cards + redacted core work items
 *   POST   /boards/:boardId/work-items/:workItemId/run
 *                                        manually starts an eligible core work item
 *   DELETE /boards/:boardId              delete a board (cascades cards)
 *   POST   /boards/:boardId/cards        create a card in a column
 *   PATCH  /cards/:cardId                update a card; a `columnId` change MOVES it,
 *                                        and a move INTO a trigger column starts a run
 *   DELETE /cards/:cardId                delete a card
 *
 * The card→run trigger is the "named workflow agents" demo (RFCS/0086 §D):
 * when a card lands in a column that names a workflow (or the card carries
 * its own `workflowId`), the host starts a normal run for it — reusing the
 * exact `POST /v1/runs` recipe (workflowCatalog.getWorkflow → insertRun →
 * executeRun) so replay/fork/observability are inherited. The run records
 * a `kanban` attribution block in its metadata + emits a content-free
 * `kanban.card.moved` event on its stream (the proto-`roster.run.initiated`
 * attribution RFC 0086 §C standardizes). Tenant-scoped per board ownership
 * (the RFC 0074 carry-forward): a caller only sees + mutates its own boards.
 *
 * @see src/host/kanbanService.ts — the durable store + core move logic
 * @see RFCS/0086-standing-agent-roster-and-workflow-portfolio.md §C/§D/§E
 */

import { resolveSubjectOrg } from '../host/subjectOrgScope.js';
import { callerCanLinkCrm, parseCrmLink, sameCrmLink, type CrmLink } from '../host/crmLinks.js';
import { normalizeHandoffRecord } from '../host/handoff/handoffRecord.js';
import { notifyHandoffRecorded } from '../host/handoff/handoffObservers.js';
import { randomUUID } from 'node:crypto';
import type { Express, Request } from 'express';
import { OpenwopError } from '../types.js';
import type { HostAdapterSuite } from '../host/index.js';
import type { Storage } from '../storage/storage.js';
import {
  applyBoardCommand,
  createBoard,
  createCard,
  claimEligibleWorkItemExecution,
  deleteBoard,
  deleteCard,
  ensurePersonalBoard,
  getBoard,
  getCard,
  getWorkItem,
  listBoards,
  listBoardsWithCards,
  isTerminalColumn,
  isPreconditionFailure,
  listCards,
  listCardsAssignedToUser,
  assertAssigneeRoleFits,
  listWorkItemProjectionsForBoard,
  notifyBoardChanged,
  renameBoard,
  setCardLastRun,
  setColumnWipLimit,
  subscribeBoardChanges,
  updateCardFields,
  boardSubject,
  boardDeleteClaim,
  KANBAN_CARD_SOURCES,
  type KanbanBoard,
  type KanbanCard,
  type KanbanCardSource,
  toKanbanWorkItemProjection,
  listBoardCardsPage,
  pageAssignedCards,
  setBoardGroupBy,
  FACET_KEY_RE,
  KANBAN_PAGE_DEFAULT,
  KANBAN_PAGE_MAX,
  KANBAN_UNPAGED_MAX,
  type KanbanBoardPageQuery,
} from '../host/kanbanService.js';
import { getRosterEntry } from '../host/rosterService.js';
import { openSseChannel } from '../host/sseChannel.js';
import { tenantOf } from '../host/tenantGuard.js';
import { callerSubject, personalTenantOf, isDurableCaller, isOwnPersonalWorkspace, isPersonalTenantId } from '../host/requestSubject.js';
import { keyDeclarationPermits } from '../host/protocolAuthorization.js';
import { callerHoldsTenantScope, callerSubjectSpellings } from '../features/featureRoute.js';
import { resolveCallerUser } from '../features/users/usersGuards.js';
import { isWorkspaceMember, listMembers, type Scope } from '../host/accessControlService.js';
import { resolveSubjectAccess, levelSatisfies } from '../host/subjectAccess.js';
import {
  emitAssignmentNotification,
  withdrawAssignmentNotification,
} from '../host/kanbanAssignmentNotify.js';
import { startKanbanTriggerRun } from '../host/kanbanTriggerDelivery.js';
import { deliverReservedWorkItem } from '../host/kanbanWorkItemDelivery.js';
import { recordKanbanWorkItemDelivery } from '../observability/metricSeams.js';
import { assertWorkflowClientAccess } from '../host/workflowClientAccess.js';

interface Deps {
  storage: Storage;
  hostSuite: HostAdapterSuite;
}

/** One legacy v1 route root while the protocol overlap remains active. Keeping
 * it centralized means Kanban has one migration point on the v1 retirement
 * date, rather than every operation carrying an independent path dependency. */
const KANBAN_ROUTE_ROOT = '/host/openwop-app/kanban';

// tenantOf moved to the shared host/tenantGuard (DATA-2).

/** Validate an optional card `source` against the known taxonomy. Unknown
 *  strings fall back to `undefined` (the service then defaults to `human`)
 *  rather than 400 — a forgiving demo surface. */
function parseCardSource(input: unknown): KanbanCardSource | undefined {
  return typeof input === 'string' && (KANBAN_CARD_SOURCES as readonly string[]).includes(input)
    ? (input as KanbanCardSource)
    : undefined;
}

function parseCardPriority(input: unknown): 'low' | 'normal' | 'high' | undefined {
  return input === 'low' || input === 'normal' || input === 'high' ? input : undefined;
}

/** Translate the deliberately transport-agnostic core command errors at the
 * one HTTP boundary. Keeping these codes out of the service lets canvases use
 * the same command without inheriting REST-shaped exceptions. */
function rethrowCardCommandError(err: unknown): never {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (code === 'kanban_card_invalid' || code === 'kanban_command_invalid' || code === 'kanban_column_not_found' || code === 'kanban_assignee_invalid') {
    throw new OpenwopError('validation_error', err instanceof Error ? err.message : 'Invalid card update.', 400);
  }
  if (code === 'kanban_card_not_found') throw new OpenwopError('not_found', 'Card not found.', 404);
  if (code === 'kanban_card_conflict') throw new OpenwopError('conflict', err instanceof Error ? err.message : 'Card changed concurrently.', 409);
  throw err;
}

/** ADR 1155 OQ-2 / P5b — an unpaged read of more than `KANBAN_UNPAGED_MAX` cards is a
 *  typed 400 with no cards. A truncated 200 would let an old client render part of a
 *  board as the whole of it. */
function pageRequired(what: string, total: number): OpenwopError {
  return new OpenwopError(
    'validation_error',
    `${what} has ${total} cards, more than ${KANBAN_UNPAGED_MAX} can be read in one response. Read it in pages with limit and cursor.`,
    400,
    { reason: 'kanban_board_page_required', total, cap: KANBAN_UNPAGED_MAX },
  );
}

/** ADR 1155 D3 — the paged board read's query, or null when the caller did not ask for
 *  a page (no `limit`): the unpaged response stays exactly as it was. Bad input is a 400. */
function parseBoardPageQuery(req: Request): KanbanBoardPageQuery | null {
  const q = req.query;
  if (q.limit === undefined) return null;
  const bad = (what: string): never => { throw new OpenwopError('validation_error', what, 400); };
  const one = (name: string): string | undefined => {
    const v = q[name];
    if (v === undefined) return undefined;
    if (typeof v !== 'string') return bad(`${name} may be given once.`);
    return v;
  };
  const many = (name: string): string[] => {
    const v = q[name];
    const arr = v === undefined ? [] : Array.isArray(v) ? v : [v];
    if (!arr.every((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 200)) bad(`${name} must be non-empty text.`);
    return arr as string[];
  };
  const isoBound = (name: string, endOfDay: boolean): string | undefined => {
    const v = one(name);
    if (v === undefined) return undefined;
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return `${v}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`;
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : bad(`${name} must be an ISO date.`);
  };
  const rawLimit = one('limit');
  const limit = rawLimit === '' ? KANBAN_PAGE_DEFAULT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > KANBAN_PAGE_MAX) bad(`limit must be a whole number from 1 to ${KANBAN_PAGE_MAX}.`);
  const sort = one('sort') ?? 'order';
  if (sort !== 'order' && sort !== 'dueAt') bad('sort must be order or dueAt.');
  const overdueRaw = one('overdue');
  if (overdueRaw !== undefined && overdueRaw !== 'true' && overdueRaw !== 'false') bad('overdue must be true or false.');
  let assignee = one('assignee');
  if (assignee === 'me') {
    const subject = callerSubject(req);
    assignee = subject ?? bad('assignee=me needs a signed-in caller.');
  } else if (assignee !== undefined && (assignee.length === 0 || assignee.length > 200 || assignee === 'role:')) {
    bad('assignee must be a user id, me, none or role:<key>.');
  }
  const cursor = one('cursor');
  const facets: Record<string, string> = {};
  for (const name of Object.keys(q)) {
    if (!name.startsWith('facet.')) continue;
    const key = name.slice('facet.'.length);
    if (!FACET_KEY_RE.test(key)) bad(`${name} names an invalid facet key.`);
    const value = one(name) ?? '';
    if (value.length > 64) bad(`${name} is longer than 64 characters.`);
    facets[key] = value;
  }
  const groupBy = one('groupBy');
  if (groupBy !== undefined && groupBy !== 'column' && groupBy !== 'assignee' && !FACET_KEY_RE.test(groupBy)) bad('groupBy must be column, assignee or a facet key.');
  const columns = many('column');
  const labels = many('label');
  const dueFrom = isoBound('dueFrom', false);
  const dueTo = isoBound('dueTo', true);
  return {
    limit,
    sort: sort as 'order' | 'dueAt',
    ...(cursor ? { cursor } : {}),
    ...(columns.length ? { columns } : {}),
    ...(labels.length ? { labels } : {}),
    ...(dueFrom ? { dueFrom } : {}),
    ...(dueTo ? { dueTo } : {}),
    ...(overdueRaw === 'true' ? { overdue: true } : {}),
    ...(assignee !== undefined ? { assignee } : {}),
    ...(Object.keys(facets).length > 0 ? { facets } : {}),
    ...(groupBy !== undefined ? { groupBy } : {}),
  };
}

/** The caller's RESOLVED access level for a board's owning subject, or null when
 *  it isn't a membership/org-scoped board (an agent/personal board). For a PROJECT
 *  board this composes org authority with the project's visibility + members
 *  (ADR 0054 D5 `subjectAccess` seam) — so a `private` project's board is gated to
 *  its members, exactly like its other surfaces. */
async function boardAccess(req: Request, board: KanbanBoard): Promise<'none' | 'read' | 'write' | null> {
  const subject = boardSubject(board);
  return subject ? resolveSubjectAccess(board.tenantId, subject, callerSubject(req)) : null;
}

/** Drop membership/org-scoped boards the caller can't read (ADR 0046/0054) — keeps
 *  non-org (agent/personal) boards visible per the legacy rule. Bounded list. */
async function filterReadableBoards<T extends KanbanBoard>(req: Request, boards: T[]): Promise<T[]> {
  const out: T[] = [];
  for (const b of boards) {
    const lvl = await boardAccess(req, b);
    if (lvl === null || lvl !== 'none') out.push(b); // legacy (null) OR readable
  }
  return out;
}

/** Resolve a board AND authorize the caller for it — the single source of truth
 *  for board access (replaces the copy-pasted `board.tenantId !== tenantOf(req)`
 *  guard so the rule can't drift across handlers). A caller reaches a board when:
 *   - ORG-SCOPED board (e.g. a project's board, ADR 0046): the caller holds `need`
 *     IN the owning org. Closes the read-privacy gap — a project's cards were
 *     visible to ANY tenant member; now only org members with the scope see them.
 *   - otherwise it belongs to the active workspace (the shared/standard case), OR
 *   - the caller is the board's personal OWNER (ADR 0025): a human's personal
 *     board is reachable from ANY active workspace, exactly as an agent surfaces
 *     its board on the agent profile regardless of the viewer's active tenant.
 *  Returns null (→ uniform 404, no existence leak) when the board is missing or
 *  the caller lacks `need`. `need` defaults to read; mutation routes pass write.
 *  Fail-closed. (Returning null — not 403 — on insufficient scope lets
 *  `authorizeCard` fall through to the assignee carve-out, ADR 0049 D4.) */
async function authorizeBoard(req: Request, boardId: string, need: Scope = 'workspace:read'): Promise<KanbanBoard | null> {
  const board = await getBoard(boardId);
  if (!board) return null;
  const lvl = await boardAccess(req, board);
  if (lvl !== null) return levelSatisfies(lvl, need === 'workspace:write' ? 'write' : 'read') ? board : null;
  // Legacy (non-org) boards — agent + personal — keep their tenant/owner visibility.
  // ADR 0774 D5 — visibility, not authority: a WRITE additionally needs the
  // tenant's `workspace:write`. The board stays readable, so a refusal is a 403
  // (`BoardWriteRefused`), never a 404 that would lie about its existence.
  if (board.tenantId === tenantOf(req)) {
    if (need === 'workspace:write') await assertBoardTenantWrite(req, board.tenantId);
    return board;
  }
  const subject = callerSubject(req);
  if (board.ownerUserId && subject && board.ownerUserId === subject) return board;
  return null;
}

/** Issue 7217 — a card's CRM link, from someone who may link that record. A project board's
 *  card belongs to the project's org; any other board's to the workspace itself. */
async function linkableCrmRef(req: Request, board: KanbanBoard, raw: unknown, current?: CrmLink): Promise<CrmLink> {
  const link = parseCrmLink(raw);
  if (!link) throw new OpenwopError('validation_error', 'Field `crmRef` needs a `kind` (contact, company or deal) and an `id`.', 400, { field: 'crmRef' });
  if (current && sameCrmLink(current, link)) return current;
  const orgId = (board.ownerSubject ? await resolveSubjectOrg(board.tenantId, board.ownerSubject) : null) ?? board.tenantId;
  if (!(await callerCanLinkCrm(req, board.tenantId, orgId, link))) {
    throw new OpenwopError('validation_error', `Field \`crmRef\` does not name a ${link.kind} this card can link.`, 400, { field: 'crmRef' });
  }
  return link;
}

/** ADR 0774 D5 — the refusal `authorizeBoard` throws for a caller who can SEE a
 *  legacy board but may not write it. A distinct class so `authorizeCard` can
 *  try the ADR 0049 assignee carve-out before surfacing it. */
class BoardWriteRefused extends OpenwopError {
  constructor() {
    super('forbidden_scope', 'Missing required scope: workspace:write', 403, { requiredScope: 'workspace:write' });
  }
}

/**
 * ADR 0774 D5 — may this caller WRITE a legacy (agent / personal / unowned)
 * board in `tenantId`, the caller's active tenant? Before this, any caller in
 * the tenant could, so a read-only member of a shared workspace could delete
 * boards or bind a workflow and start a run.
 *
 *  - the wildcard operator principal: yes (the trusted escape hatch every
 *    authority gate honours);
 *  - an `owk_` key that DECLARES scopes without `workspace:write`: no, always —
 *    a key narrowing its own delegation can only remove authority;
 *  - the caller's OWN personal workspace (`isOwnPersonalWorkspace`): yes — its
 *    implicit owner. Grade-code KSCD-3: the first cut tested the tenant's SHAPE
 *    (`user:`/`anon:`), but a member invited into someone else's personal
 *    workspace also acts in a `user:` tenant, and must not inherit its owner's
 *    authority. Ownership is the test, as in `assertTenantScope`;
 *  - otherwise the credential's scopes in the tenant, read by provenance
 *    (`credentialScopesIn`): an env key is the tenant's own principal, an
 *    `owk_` key holds its issuer's current scopes, a person holds their own.
 */
async function assertBoardTenantWrite(req: Request, tenantId: string): Promise<void> {
  // ADR 0775 D1 — the ONE predicate, shared with the agent-area write routes.
  if (!(await callerHoldsTenantScope(req, tenantId, 'workspace:write'))) throw new BoardWriteRefused();
}

/** ADR 0049 D4 — authorize a caller for a specific CARD. Board members get full
 *  `board` scope. The card's ASSIGNEE gets card-scoped `assignment` access even
 *  without origin-board membership (assignment confers the right to read / move /
 *  complete the work routed to them) — but NOT access to the rest of the board.
 *  Returns null → uniform 404. Fail-closed. */
async function authorizeCard(
  req: Request,
  card: KanbanCard,
  need: Scope = 'workspace:read',
): Promise<{ board: KanbanBoard; scope: 'board' | 'assignment' } | null> {
  let refused: BoardWriteRefused | null = null;
  let board: KanbanBoard | null = null;
  try {
    board = await authorizeBoard(req, card.boardId, need);
  } catch (err) {
    if (!(err instanceof BoardWriteRefused)) throw err;
    refused = err;
  }
  if (board) return { board, scope: 'board' };
  // The assignee carve-out (ADR 0049 D4): a card's assignee may act on THAT card
  // even without board membership. This is reached when board-scope access is
  // insufficient (incl. an org board where the caller lacks `need`).
  const subject = callerSubject(req);
  if (subject && card.assigneeId === subject) {
    const b = await getBoard(card.boardId);
    if (b) return { board: b, scope: 'assignment' };
  }
  // Not the assignee: a caller who can see the board but not write it gets the
  // honest 403, not the "not found" the null return maps to.
  if (refused) throw refused;
  return null;
}

/** The caller's ADR 0006 RBAC roles in a workspace — the role-source for
 *  role-addressed cards (ADR 0049 D2; resolves the ADR's open question in favor
 *  of RBAC workspace roles). Empty when the caller is not a member. */
async function callerRolesIn(workspaceId: string, subject: string | undefined): Promise<string[]> {
  if (!subject) return [];
  const members = await listMembers(workspaceId, workspaceId);
  return members.find((m) => m.subject === subject)?.roles ?? [];
}

/** Server-side lifetime of one board change stream (see the route). */
export const KANBAN_STREAM_MAX_AGE_MS = 120_000;

export function registerKanbanRoutes(app: Express, deps: Deps): void {
  // Live board refresh (SSE): clients subscribe to a board's change stream
  // and refetch on `board.changed`. Tenant-scoped at subscribe time. A plain
  // text/event-stream with heartbeats; the payload is just the boardId — the
  // client refetches GET /boards/:id (no card bodies on the wire here).
  app.get(`${KANBAN_ROUTE_ROOT}/boards/:boardId/events`, async (req, res, next) => {
    try {
      const board = await authorizeBoard(req, req.params.boardId);
      if (!board) {
        throw new OpenwopError('not_found', 'Board not found.', 404, { boardId: req.params.boardId });
      }
      // Shared SSE lifecycle (host/sseChannel): canonical headers — including
      // X-Accel-Buffering: no, which this feed previously lacked (frames could
      // be held by the Cloud Run / Firebase proxy) — heartbeat, per-tenant
      // connection cap, and teardown.
      // maxAgeMs: the server ends the stream after 2 min and the client
      // reconnects while the board is still open. An in-page abort (switching
      // boards) never reached the container in prod, so each stream held a cap
      // slot for the full 3600 s request timeout (MEASURED 2026-10-10: five
      // boards opened in 35 s, five 3601 s streams). The 5 s poll covers the
      // reconnect gap.
      const channel = openSseChannel(req, res, { maxAgeMs: KANBAN_STREAM_MAX_AGE_MS });
      let unsubscribe: (() => Promise<void>) | null = null;
      channel.onClose(() => { if (unsubscribe) void unsubscribe(); });
      // subscribe is async (it may open a LISTEN connection); if the client
      // already disconnected mid-subscribe, tear it down immediately (the
      // onClose hook above only fires if `unsubscribe` was already assigned).
      unsubscribe = await subscribeBoardChanges((changedBoardId) => {
        if (channel.closed) return;
        if (changedBoardId === board.id) {
          res.write(`event: board.changed\ndata: ${JSON.stringify({ boardId: board.id })}\n\n`);
        }
      });
      if (channel.closed) void unsubscribe();
    } catch (err) {
      next(err);
    }
  });

  // --- boards ---

  app.get(`${KANBAN_ROUTE_ROOT}/boards`, async (req, res, next) => {
    try {
      // `?include=cards` returns each board with its cards attached in a single
      // round trip — lets the agents dashboard render lane previews without an
      // N+1 `getBoard` per agent (which trips the per-IP read rate limit).
      // ADR 0046 — drop ORG-SCOPED boards (a project's) the caller can't read, so
      // the list can't leak a board (name/cards) a `GET /boards/:id` would 404.
      if (req.query.include === 'cards') {
        res.json({ boards: await filterReadableBoards(req, await listBoardsWithCards(tenantOf(req))) });
        return;
      }
      res.json({ boards: await filterReadableBoards(req, await listBoards(tenantOf(req))) });
    } catch (err) {
      next(err);
    }
  });

  app.post(`${KANBAN_ROUTE_ROOT}/boards`, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        name?: unknown;
        columns?: unknown;
        triggerWorkflowId?: unknown;
        rosterId?: unknown;
      };
      // ADR 0774 D5 — creating a board in the active tenant is a tenant write.
      await assertBoardTenantWrite(req, tenantOf(req));
      if (typeof body.name !== 'string' || body.name.trim().length === 0) {
        throw new OpenwopError('validation_error', 'Field `name` is required and MUST be a non-empty string.', 400, {
          field: 'name',
        });
      }
      if (body.triggerWorkflowId !== undefined && typeof body.triggerWorkflowId !== 'string') {
        throw new OpenwopError('validation_error', 'Field `triggerWorkflowId` MUST be a string when present.', 400, {
          field: 'triggerWorkflowId',
        });
      }
      // ADR 1132 D5 — a board whose column launches a client's workflow needs launch authority there.
      if (typeof body.triggerWorkflowId === 'string') await assertWorkflowClientAccess(req, body.triggerWorkflowId, 'runs:create');
      // Optional RFCS/0086 roster binding: the named agent that owns this
      // board. When bound and no explicit trigger workflow is given, the
      // To Do column defaults to the member's first portfolio workflow —
      // "Sally's board fires Sally's workflow".
      let rosterId: string | undefined;
      let triggerWorkflowId = typeof body.triggerWorkflowId === 'string' ? body.triggerWorkflowId : undefined;
      if (body.rosterId !== undefined) {
        if (typeof body.rosterId !== 'string') {
          throw new OpenwopError('validation_error', 'Field `rosterId` MUST be a string when present.', 400, {
            field: 'rosterId',
          });
        }
        const entry = await getRosterEntry(tenantOf(req), body.rosterId);
        if (!entry) {
          throw new OpenwopError('validation_error', 'Field `rosterId` does not name a roster entry in this tenant.', 400, {
            field: 'rosterId',
          });
        }
        rosterId = entry.rosterId;
        if (!triggerWorkflowId && entry.workflows.length > 0) {
          triggerWorkflowId = entry.workflows[0];
        }
      }
      const board = await createBoard({
        tenantId: tenantOf(req),
        name: body.name,
        triggerWorkflowId,
        rosterId,
        columns: Array.isArray(body.columns) ? (body.columns as never) : undefined,
      });
      res.status(201).json(board);
    } catch (err) {
      next(err);
    }
  });

  // ADR 0025 — the caller's personal "My Board", ensured idempotently. MUST be
  // registered before `/boards/:boardId` (Express first-match) or `personal`
  // would be parsed as a boardId. The board lives in the caller's PERSONAL
  // tenant — the same idempotent choke point that provisions it on workspace
  // listing (`routes/workspaces.ts`) — and is owned by the caller's subject, so
  // it is the human's own board regardless of which workspace is active. This
  // makes a human a board-owning orchestration principal, mirroring how an agent
  // board is surfaced on the agent profile.
  app.get(`${KANBAN_ROUTE_ROOT}/boards/personal`, async (req, res, next) => {
    try {
      const subject = callerSubject(req);
      const personal = personalTenantOf(req);
      // Durable accounts only (ADR 0025 / ADR 0015): a personal board is never
      // auto-provisioned for an ephemeral `anon:<sid>` sandbox session — the
      // same rule the workspace choke point enforces.
      if (!subject || !personal || !isDurableCaller(req)) {
        throw new OpenwopError('unauthenticated', 'A durable signed-in account is required for a personal board.', 401, {});
      }
      // ADR 0003 — own the board by the caller's ONE canonical durable user, not
      // the raw `callerSubject` (which is the volatile channel principal —
      // `oidc:<sub>` / `session:<sid>` — when the session isn't bound). Keying the
      // board id on the subject mints a SEPARATE "My Board" per auth channel; the
      // canonical userId is stable, so this matches the workspace choke point.
      const ownerId = (await resolveCallerUser(req)).userId;
      const board = await ensurePersonalBoard(personal, ownerId);
      res.json({ board, cards: await listCards(board.id) });
    } catch (err) {
      next(err);
    }
  });

  // ADR 0049 — the "assigned to me" live mirror: every card across the ACTIVE
  // workspace addressed to the caller (direct `assigneeId` or a role they hold),
  // grouped by board. A derived view over the SAME card records the origin
  // boards render — no copies — so edits/completion sync both ways for free.
  // Private to the caller (and admins via their own membership). MUST be
  // registered before `/boards/:boardId` so `assigned` isn't parsed as a boardId.
  app.get(`${KANBAN_ROUTE_ROOT}/assigned`, async (req, res, next) => {
    try {
      const subject = callerSubject(req);
      if (!subject || !isDurableCaller(req)) {
        throw new OpenwopError('unauthenticated', 'A durable signed-in account is required.', 401, {});
      }
      const tenantId = tenantOf(req);
      const roles = await callerRolesIn(tenantId, subject);
      const cards = await listCardsAssignedToUser(tenantId, subject, roles);
      // ADR 0046/0054 × ADR 0049: a DIRECT assignee always sees their card (the D4
      // carve-out). A ROLE-addressed card on a membership/org-scoped board (a
      // project's), however, must not reach a non-reader via the inbox — gate those
      // on the caller's resolved read access (org + project visibility/members).
      const visible: typeof cards = [];
      // ADR 1155 P3c-2 — one board read and one access check per board, not per card.
      const accessByBoard = new Map<string, Promise<Awaited<ReturnType<typeof boardAccess>> | null>>();
      const accessOf = (boardId: string) => {
        let p = accessByBoard.get(boardId);
        if (!p) { p = getBoard(boardId).then((board) => (board ? boardAccess(req, board) : null)); accessByBoard.set(boardId, p); }
        return p;
      };
      for (const card of cards) {
        if (card.assigneeId === subject) { visible.push(card); continue; } // direct assignee
        const lvl = await accessOf(card.boardId);
        if (lvl === null) { visible.push(card); continue; } // legacy (non-org) board
        if (lvl !== 'none') visible.push(card);             // readable membership/org board
      }
      // ADR 1155 D3 — `limit` pages the list; without it the response is unchanged.
      if (req.query.limit === undefined) {
        if (visible.length > KANBAN_UNPAGED_MAX) throw pageRequired('Your assigned list', visible.length);
        res.json({ cards: visible });
        return;
      }
      const rawLimit = typeof req.query.limit === 'string' ? req.query.limit : undefined;
      const limit = rawLimit === '' ? KANBAN_PAGE_DEFAULT : Number(rawLimit);
      const cursor = typeof req.query.cursor === 'string' && req.query.cursor.length > 0 ? req.query.cursor : undefined;
      try {
        res.json(pageAssignedCards(visible, { limit, ...(cursor ? { cursor } : {}) }));
      } catch (err) {
        const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        if (code === 'kanban_cursor_invalid' || code === 'kanban_command_invalid') {
          throw new OpenwopError('validation_error', err instanceof Error ? err.message : 'Invalid page.', 400, { reason: code });
        }
        throw err;
      }
    } catch (err) {
      next(err);
    }
  });

  app.get(`${KANBAN_ROUTE_ROOT}/boards/:boardId`, async (req, res, next) => {
    try {
      const board = await authorizeBoard(req, req.params.boardId);
      if (!board) {
        throw new OpenwopError('not_found', 'Board not found.', 404, { boardId: req.params.boardId });
      }
      const pageQuery = parseBoardPageQuery(req);
      if (!pageQuery) {
        // ADR 1155 P5b — a one-card page counts the board before reading it whole.
        const { total } = await listBoardCardsPage(board, { limit: 1, sort: 'order' });
        if (total > KANBAN_UNPAGED_MAX) throw pageRequired('This board', total);
        res.json({
          board,
          cards: await listCards(board.id),
          workItems: await listWorkItemProjectionsForBoard(board.tenantId, board.id),
        });
        return;
      }
      // ADR 1155 D3 — one page. Work items ride along only for the page's cards.
      let page;
      try {
        page = await listBoardCardsPage(board, pageQuery);
      } catch (err) {
        const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        if (code === 'kanban_cursor_invalid') {
          throw new OpenwopError('validation_error', err instanceof Error ? err.message : 'Invalid cursor.', 400, { reason: 'kanban_cursor_invalid' });
        }
        throw err;
      }
      const onPage = new Set(page.cards.filter((c) => c.workItemId).map((c) => c.id));
      res.json({
        board,
        cards: page.cards,
        workItems: onPage.size === 0 ? [] : (await listWorkItemProjectionsForBoard(board.tenantId, board.id)).filter((w) => onPage.has(w.cardId)),
        total: page.total,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        ...(page.groupCounts ? { groupCounts: page.groupCounts } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  /** Explicit human dispatch for a generic WorkItem. The board, authorization,
   * readiness claim, and dynamic workflow lookup all remain core Kanban
   * concerns; a producer/canvas only supplied the original work proposal. */
  app.post(`${KANBAN_ROUTE_ROOT}/boards/:boardId/work-items/:workItemId/run`, async (req, res, next) => {
    try {
      const board = await authorizeBoard(req, req.params.boardId, 'workspace:write');
      if (!board) {
        throw new OpenwopError('not_found', 'Board not found.', 404, { boardId: req.params.boardId });
      }
      const workItem = await getWorkItem(req.params.workItemId);
      if (!workItem || workItem.tenantId !== board.tenantId || workItem.boardId !== board.id) {
        // The board boundary is already authorized; retain a uniform local 404
        // rather than allowing a direct aggregate id to cross board/tenant scope.
        throw new OpenwopError('not_found', 'Work item not found.', 404, { workItemId: req.params.workItemId });
      }
      const reservation = await claimEligibleWorkItemExecution(
        board.tenantId,
        workItem.workItemId,
        `kanban-manual-${randomUUID()}`,
        'manual',
      );
      if (reservation.kind === 'skip') {
        recordKanbanWorkItemDelivery('manual', 'not-eligible');
        throw new OpenwopError('conflict', 'This work item is not ready to run.', 409, { workItemId: workItem.workItemId });
      }
      if (reservation.kind === 'defer') {
        recordKanbanWorkItemDelivery('manual', 'deferred');
        throw new OpenwopError('conflict', 'This work item is already being started. Try again shortly.', 409, {
          workItemId: workItem.workItemId,
          retryAt: reservation.availableAt,
        });
      }
      let runId: string | null;
      try {
        const startedByOwner = isPersonalTenantId(board.tenantId) && personalTenantOf(req) === board.tenantId;
        runId = await deliverReservedWorkItem(deps, reservation, Date.now(), callerSubject(req), startedByOwner);
      } catch (err) {
        recordKanbanWorkItemDelivery('manual', 'failed');
        throw err;
      }
      if (!runId) {
        recordKanbanWorkItemDelivery('manual', 'workflow-unresolved');
        throw new OpenwopError('conflict', 'The selected workflow is no longer available. Choose another workflow in the Workflow Builder, then try again.', 409, {
          workItemId: workItem.workItemId,
          workflowId: workItem.workflowId,
        });
      }
      recordKanbanWorkItemDelivery('manual', 'started');
      const updated = await getWorkItem(workItem.workItemId);
      res.status(202).json({
        workItem: toKanbanWorkItemProjection(updated ?? reservation.item),
        runId,
      });
    } catch (err) {
      next(err);
    }
  });

  // Rename only (architect memo 2026-06-05): `rosterId` rebinding and column
  // edits are deliberately rejected — owner changes alter run attribution
  // (RFC 0086 §C) and column changes alter trigger semantics.
  app.patch(`${KANBAN_ROUTE_ROOT}/boards/:boardId`, async (req, res, next) => {
    try {
      const board = await authorizeBoard(req, req.params.boardId, 'workspace:write');
      if (!board) {
        throw new OpenwopError('not_found', 'Board not found.', 404, { boardId: req.params.boardId });
      }
      const body = (req.body ?? {}) as { name?: unknown; groupBy?: unknown } & Record<string, unknown>;
      const extra = Object.keys(body).filter((k) => k !== 'name' && k !== 'groupBy');
      if (extra.length > 0) {
        throw new OpenwopError('validation_error', 'Only `name` and `groupBy` are mutable on a board.', 400, { fields: extra });
      }
      if (body.name === undefined && body.groupBy === undefined) {
        throw new OpenwopError('validation_error', 'Send `name`, `groupBy`, or both.', 400, {});
      }
      if (body.name !== undefined && (typeof body.name !== 'string' || body.name.trim().length === 0)) {
        throw new OpenwopError('validation_error', 'Field `name` MUST be a non-empty string.', 400, { field: 'name' });
      }
      // ADR 1155 D7 — a facet key, or null to clear.
      if (body.groupBy !== undefined && body.groupBy !== null && (typeof body.groupBy !== 'string' || !FACET_KEY_RE.test(body.groupBy))) {
        throw new OpenwopError('validation_error', 'Field `groupBy` MUST be a facet key or null.', 400, { field: 'groupBy' });
      }
      let updated: KanbanBoard | null = board;
      if (typeof body.name === 'string') updated = await renameBoard(board.id, body.name.trim());
      if (body.groupBy !== undefined) updated = await setBoardGroupBy(board.id, body.groupBy as string | null);
      notifyBoardChanged(board.id);
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete(`${KANBAN_ROUTE_ROOT}/boards/:boardId`, async (req, res, next) => {
    try {
      const board = await authorizeBoard(req, req.params.boardId, 'workspace:write');
      if (!board) {
        throw new OpenwopError('not_found', 'Board not found.', 404, { boardId: req.params.boardId });
      }
      // ADR 0667 D5(b) (PMXWF-10) — a board can BE another feature's aggregate (a
      // priority-matrix idea IS a card, ADR 0058). This route needs only
      // `workspace:write`, while that feature's own delete door needs creator-or-org-admin
      // authority — so without this, an editor who cannot delete a priority list could
      // delete the board underneath it and the list would render empty, with every score,
      // vote, intake and evidence row intact and no signal anywhere.
      //
      // Refuse HERE, at the route, and ONLY here: `deleteBoard` itself is what tenant
      // teardown, the roster cascade, projects and the owning feature's own delete all
      // call, and a refusal inside it would be a gate with no exit.
      //
      // The predicate arrives through a registry, so this core route never imports a
      // feature package (ADR 0001).
      const claim = await boardDeleteClaim(board.id);
      if (claim) {
        throw new OpenwopError('conflict', `This board belongs to ${claim.feature} ("${claim.ownerLabel}"). Delete it from that feature, which applies its own ownership rules.`, 409, { boardId: board.id, ownedBy: claim.feature });
      }
      await deleteBoard(board.id);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // KB-R2-5 — the ONE mutable column field: the soft WIP limit. A dedicated
  // narrow route (NOT the board PATCH, which deliberately rejects column
  // edits — trigger/terminal semantics stay immutable per the 2026-06-05
  // memo). The limit is a visual signal only; nothing anywhere blocks on it.
  app.patch(`${KANBAN_ROUTE_ROOT}/boards/:boardId/columns/:columnId/limit`, async (req, res, next) => {
    try {
      const board = await authorizeBoard(req, req.params.boardId, 'workspace:write');
      if (!board) {
        throw new OpenwopError('not_found', 'Board not found.', 404, { boardId: req.params.boardId });
      }
      const body = (req.body ?? {}) as { wipLimit?: unknown };
      const raw = body.wipLimit;
      let wipLimit: number | null;
      if (raw === null || raw === undefined) wipLimit = null;
      else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 999) wipLimit = raw;
      else {
        throw new OpenwopError('validation_error', '`wipLimit` must be an integer 1–999, or null to clear.', 400, { wipLimit: raw });
      }
      const updated = await setColumnWipLimit(board.id, req.params.columnId, wipLimit);
      if (!updated) {
        throw new OpenwopError('not_found', 'Column not found.', 404, { columnId: req.params.columnId });
      }
      notifyBoardChanged(board.id);
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // --- cards ---

  app.post(`${KANBAN_ROUTE_ROOT}/boards/:boardId/cards`, async (req, res, next) => {
    try {
      const board = await authorizeBoard(req, req.params.boardId, 'workspace:write');
      if (!board) {
        throw new OpenwopError('not_found', 'Board not found.', 404, { boardId: req.params.boardId });
      }
      const body = (req.body ?? {}) as {
        title?: unknown;
        columnId?: unknown;
        description?: unknown;
        workflowId?: unknown;
        source?: unknown;
        sourceLabel?: unknown;
        priority?: unknown;
        dueAt?: unknown;
        createdBy?: unknown;
        assignmentReason?: unknown;
        blockerNote?: unknown;
        facets?: unknown;
        crmRef?: unknown;
      };
      if (typeof body.title !== 'string' || body.title.trim().length === 0) {
        throw new OpenwopError('validation_error', 'Field `title` is required and MUST be a non-empty string.', 400, {
          field: 'title',
        });
      }
      const columnId = typeof body.columnId === 'string' ? body.columnId : board.columns[0]?.id;
      if (!columnId || !board.columns.some((c) => c.id === columnId)) {
        throw new OpenwopError('validation_error', 'Field `columnId` MUST name a column on this board.', 400, {
          field: 'columnId',
        });
      }
      // ADR 1132 D5 — a card that launches a client's workflow needs launch authority there.
      if (typeof body.workflowId === 'string') await assertWorkflowClientAccess(req, body.workflowId, 'runs:create');
      const crmRef = body.crmRef === undefined || body.crmRef === null ? undefined : await linkableCrmRef(req, board, body.crmRef);
      let card;
      try {
        card = await createCard({
          boardId: board.id,
          columnId,
          title: body.title,
          description: typeof body.description === 'string' ? body.description : undefined,
          workflowId: typeof body.workflowId === 'string' ? body.workflowId : undefined,
          source: parseCardSource(body.source),
          sourceLabel: typeof body.sourceLabel === 'string' ? body.sourceLabel : undefined,
          priority: parseCardPriority(body.priority),
          dueAt: typeof body.dueAt === 'string' ? body.dueAt : undefined,
          createdBy: typeof body.createdBy === 'string' ? body.createdBy : undefined,
          assignmentReason: typeof body.assignmentReason === 'string' ? body.assignmentReason : undefined,
          blockerNote: typeof body.blockerNote === 'string' ? body.blockerNote : undefined,
          // ADR 1155 D1 — validated by the service (400 on a bad map).
          ...(body.facets !== undefined ? { facets: body.facets as Record<string, string> } : {}),
          ...(crmRef ? { crmRef } : {}),
        });
      } catch (err) {
        rethrowCardCommandError(err);
      }
      notifyBoardChanged(board.id);
      res.status(201).json(card);
    } catch (err) {
      next(err);
    }
  });

  app.patch(`${KANBAN_ROUTE_ROOT}/cards/:cardId`, async (req, res, next) => {
    try {
      const cardId = req.params.cardId;
      const existing = await getCard(cardId);
      if (!existing) {
        throw new OpenwopError('not_found', 'Card not found.', 404, { cardId });
      }
      const access = await authorizeCard(req, existing, 'workspace:write');
      if (!access) {
        throw new OpenwopError('not_found', 'Card not found.', 404, { cardId });
      }
      const { board, scope } = access;
      const body = (req.body ?? {}) as {
        title?: unknown;
        description?: unknown;
        workflowId?: unknown;
        columnId?: unknown;
        beforeCardId?: unknown;
        afterCardId?: unknown;
        source?: unknown;
        sourceLabel?: unknown;
        priority?: unknown;
        dueAt?: unknown;
        createdBy?: unknown;
        assignmentReason?: unknown;
        blockerNote?: unknown;
        /** ADR 0963 — apply `blockerNote` only if the card's note is still this one. */
        ifBlockerNote?: unknown;
        /** ADR 1155 D1 — `null` clears; a key set to `null` clears that key. */
        facets?: unknown;
        /** Issue 7217 — `null` clears it. */
        crmRef?: unknown;
      };

      // ADR 0049 D4 — a caller with only card-scoped (assignment) access may
      // PROGRESS the work (move/complete via `columnId`) but not edit the card's
      // content/config — that belongs to the origin board's members.
      if (scope === 'assignment') {
        const contentFields = Object.keys(body).filter((k) => k !== 'columnId' && k !== 'beforeCardId' && k !== 'afterCardId');
        if (contentFields.length > 0) {
          throw new OpenwopError(
            'forbidden',
            'As the assignee you can move this card, but only the board members can edit its content.',
            403,
            { fields: contentFields },
          );
        }
      }

      const requestedColumnId = typeof body.columnId === 'string' && body.columnId !== existing.columnId
        ? body.columnId
        : undefined;
      if (requestedColumnId && !board.columns.some((column) => column.id === requestedColumnId)) {
        throw new OpenwopError('validation_error', 'Field `columnId` MUST name a column on this board.', 400, {
          field: 'columnId',
        });
      }

      // One CAS-backed command validates the whole intent BEFORE persisting it:
      // a bad lane can no longer leave a valid title/metadata edit behind.
      if (typeof body.workflowId === 'string') await assertWorkflowClientAccess(req, body.workflowId, 'runs:create'); // ADR 1132 D5
      const crmRef = body.crmRef === undefined || body.crmRef === null ? body.crmRef : await linkableCrmRef(req, board, body.crmRef, existing.crmRef);
      let mutation;
      try {
        mutation = await applyBoardCommand({
          type: 'card.patch', tenantId: board.tenantId, boardId: board.id, cardId,
          ...(requestedColumnId ? { columnId: requestedColumnId } : {}),
          ...(typeof body.beforeCardId === 'string' ? { beforeCardId: body.beforeCardId } : {}),
          ...(typeof body.afterCardId === 'string' ? { afterCardId: body.afterCardId } : {}),
          patch: {
            title: typeof body.title === 'string' ? body.title : undefined,
            description: typeof body.description === 'string' ? body.description : undefined,
            workflowId: typeof body.workflowId === 'string' ? body.workflowId : undefined,
            source: parseCardSource(body.source),
            sourceLabel: typeof body.sourceLabel === 'string' ? body.sourceLabel : undefined,
            priority: parseCardPriority(body.priority),
            // ADR 1155 D6 — `null` clears the due date.
            dueAt: body.dueAt === null ? null : typeof body.dueAt === 'string' ? body.dueAt : undefined,
            createdBy: typeof body.createdBy === 'string' ? body.createdBy : undefined,
            assignmentReason: typeof body.assignmentReason === 'string' ? body.assignmentReason : undefined,
            blockerNote: typeof body.blockerNote === 'string' ? body.blockerNote : undefined,
            // ADR 1155 D1 — validated by the command (400 on a bad map).
            ...(body.facets !== undefined ? { facets: body.facets as Record<string, string | null> | null } : {}),
            ...(crmRef !== undefined ? { crmRef } : {}),
          },
          // ADR 0963 (grade-code) — a release or note edit built from a stale copy
          // of the card must not clear a hold the loop wrote since (a retried
          // run that failed again). The caller names the note it saw; a mismatch
          // is a 409, never a silent overwrite.
          ...(typeof body.ifBlockerNote === 'string'
            ? { precondition: (fresh: KanbanCard) => (fresh.blockerNote ?? '') === body.ifBlockerNote }
            : {}),
        });
      } catch (err) {
        if (isPreconditionFailure(err)) {
          throw new OpenwopError('conflict', 'This card changed since you loaded it. Reload and try again.', 409, { reason: 'stale_card' });
        }
        rethrowCardCommandError(err);
      }

      // A columnId change is a move — and a move into a trigger column
      // starts a run.
      let triggeredRunId: string | null = null;
      let attribution: Record<string, unknown> | null = null;
      if (requestedColumnId) {
        const destColumn = board.columns.find((column) => column.id === requestedColumnId);
        // ADR 0049 — completing the work resolves the inbox item: moving the
        // card into a terminal lane withdraws the assignee's assignment notice.
        if (destColumn && isTerminalColumn(board, destColumn.id) && existing.assigneeId) {
          await withdrawAssignmentNotification({
            tenantId: board.tenantId,
            cardId,
            recipientUserId: existing.assigneeId,
          });
        }
        if (mutation.trigger) {
          // Attribute the run to the BOARD's tenant, not the caller's active
          // workspace — so a personal board's card→run fires into the owner's
          // personal tenant even when accessed from another workspace.
          const started = await startKanbanTriggerRun(deps, board.tenantId, mutation.trigger);
          if (started) {
            triggeredRunId = started.runId;
            attribution = started.attribution;
            await setCardLastRun(cardId, started.runId);
          }
        }
      }

      res.json({ card: mutation.card, triggeredRunId, attribution });
    } catch (err) {
      next(err);
    }
  });

  // ADR 0049 — assign a card to a person (or address it to a role), or unassign.
  // ADR 0829 P4 — with `structured-handoffs` ON, an assignment may carry
  // `handoff` (intent / decisions / openQuestions / tried / confidence), written
  // by the caller and stored on the card for the new assignee. Every assignment
  // REPLACES the note (absent ⇒ cleared), so it always describes the current
  // handoff; unassign clears it. Toggle OFF ⇒ the field is ignored.
  // Body: { assigneeId: "<userId>", comment?, notifyAssignee? } to assign a
  //       person; { assigneeId: null } to unassign; { assigneeRole: "<role>" }
  //       to address an unclaimed role. The card NEVER leaves its origin board —
  //       assignment is a reference. Only a board member may assign (write).
  app.post(`${KANBAN_ROUTE_ROOT}/cards/:cardId/assign`, async (req, res, next) => {
    try {
      const cardId = req.params.cardId;
      const existing = await getCard(cardId);
      if (!existing) throw new OpenwopError('not_found', 'Card not found.', 404, { cardId });
      const board = await authorizeBoard(req, existing.boardId, 'workspace:write');
      if (!board) throw new OpenwopError('not_found', 'Card not found.', 404, { cardId });

      const body = (req.body ?? {}) as {
        assigneeId?: unknown;
        assigneeRole?: unknown;
        comment?: unknown;
        notifyAssignee?: unknown;
        handoff?: unknown;
      };
      const comment = typeof body.comment === 'string' ? body.comment : undefined;
      // ADR 0829 P4 — the note travels with the assignment. A note that is sent
      // but has no intent is a client error, not a silent drop.
      const handoffsOn = body.handoff !== undefined && body.handoff !== null;
      const note = handoffsOn ? normalizeHandoffRecord(body.handoff, 'human') : null;
      if (handoffsOn && !note) {
        throw new OpenwopError('validation_error', 'A handoff note needs an `intent`.', 400, { field: 'handoff.intent' });
      }
      const handoffPatch = note
        ? { handoff: note, handoffBy: callerSubject(req) ?? 'unknown', handoffAt: new Date().toISOString() }
        : { handoff: null };
      const notify = body.notifyAssignee !== false;
      const prev = existing.assigneeId;
      // ADR 0831 P3 — once the note is stored, announce it (fail-soft; one ref per note).
      const announceNote = async (): Promise<void> => {
        if (!note || !('handoffAt' in handoffPatch)) return;
        await notifyHandoffRecorded({
          tenantId: board.tenantId,
          record: note,
          origin: { kind: 'card', cardId, boardId: board.id, ref: `card:${cardId}:${handoffPatch.handoffAt}`, by: handoffPatch.handoffBy ?? 'unknown' },
        });
      };

      // Unassign — clear the assignee and withdraw their inbox item.
      if (body.assigneeId === null) {
        await updateCardFields(cardId, { assigneeId: null, assignmentReason: comment ?? '', handoff: null });
        if (prev) await withdrawAssignmentNotification({ tenantId: board.tenantId, cardId, recipientUserId: prev });
        notifyBoardChanged(board.id);
        res.json({ card: await getCard(cardId) });
        return;
      }

      // Role-addressed (unclaimed) — surfaces in every role-holder's mirror;
      // the first to claim becomes the accountable assignee (ADR 0049 D2).
      if (typeof body.assigneeRole === 'string' && body.assigneeRole.trim().length > 0) {
        // ADR 1137 D4 — a project role addresses only its own project's board.
        try { assertAssigneeRoleFits(board, body.assigneeRole); } catch (err) { rethrowCardCommandError(err); }
        await updateCardFields(cardId, { assigneeId: null, assigneeRole: body.assigneeRole.trim(), assignmentReason: comment, ...handoffPatch });
        await announceNote();
        if (prev) await withdrawAssignmentNotification({ tenantId: board.tenantId, cardId, recipientUserId: prev });
        notifyBoardChanged(board.id);
        res.json({ card: await getCard(cardId) });
        return;
      }

      // Assign a person.
      if (typeof body.assigneeId !== 'string' || body.assigneeId.trim().length === 0) {
        throw new OpenwopError('validation_error', 'Provide `assigneeId` (a workspace member), `assigneeRole`, or `assigneeId: null` to unassign.', 400, {});
      }
      const assigneeId = body.assigneeId.trim();
      // Tenant isolation (ADR 0006/0015): the assignee MUST be a member of the
      // board's workspace. Fail-closed — never assign across tenants. Exception:
      // self-assignment on your OWN personal workspace, whose implicit owner has
      // no explicit member row until the workspace surface seeds one (and the
      // single-principal `default`/dev tenant never seeds members at all).
      const selfOnOwnWorkspace = isOwnPersonalWorkspace(req) && assigneeId === callerSubject(req);
      if (!selfOnOwnWorkspace && !(await isWorkspaceMember(assigneeId, board.tenantId))) {
        throw new OpenwopError('validation_error', 'Assignee must be a member of this workspace.', 400, { field: 'assigneeId' });
      }
      await updateCardFields(cardId, { assigneeId, assigneeRole: null, ...(comment ? { assignmentReason: comment } : {}), ...handoffPatch });
      await announceNote();
      if (notify && assigneeId !== prev) {
        const card = await getCard(cardId);
        if (card) {
          // ADR 0829 P4 — no comment ⇒ the note's intent is the notification text.
          const message = comment ?? note?.intent;
          await emitAssignmentNotification({ tenantId: board.tenantId, card, assigneeId, ...(message ? { comment: message } : {}), boardName: board.name });
          if (prev) await withdrawAssignmentNotification({ tenantId: board.tenantId, cardId, recipientUserId: prev });
        }
      }
      notifyBoardChanged(board.id);
      res.json({ card: await getCard(cardId) });
    } catch (err) {
      next(err);
    }
  });

  // ADR 0049 D2 — claim a role-addressed (unclaimed) card: the caller becomes
  // the single accountable assignee. Open to any workspace member (a board
  // member need not be); claiming requires only workspace membership + the card
  // being role-addressed. No origin-board membership is required (the claimer
  // gains card-scoped access as the assignee).
  app.post(`${KANBAN_ROUTE_ROOT}/cards/:cardId/claim`, async (req, res, next) => {
    try {
      const cardId = req.params.cardId;
      const subject = callerSubject(req);
      if (!subject) throw new OpenwopError('unauthenticated', 'Sign in to claim a task.', 401, {});
      const existing = await getCard(cardId);
      if (!existing) throw new OpenwopError('not_found', 'Card not found.', 404, { cardId });
      const board = await getBoard(existing.boardId);
      // Claiming a role-addressed card is a WRITE (you become its assignee), so it
      // must respect the same gate as every other board mutation (ADR 0046/0054):
      // a membership/org-scoped board (a project's) needs `write` access; a legacy
      // (non-org) board keeps the cross-workspace tenant-member check.
      const claimLvl = board ? await boardAccess(req, board) : null;
      const claimAllowed = !!board && (claimLvl !== null
        ? claimLvl === 'write'
        : await isWorkspaceMember(subject, board.tenantId));
      if (!claimAllowed) {
        throw new OpenwopError('not_found', 'Card not found.', 404, { cardId });
      }
      if (!existing.assigneeRole || existing.assigneeId) {
        throw new OpenwopError('validation_error', 'This card is not available to claim.', 400, {});
      }
      // Grade-code KSCD-4 — a claim makes the caller the assignee, whose
      // carve-out may move the card into a trigger lane. Before this, any
      // workspace member (a viewer included) could claim a role card on a
      // legacy board and so reach the one write path ADR 0774 D5 leaves an
      // assignee. An `owk_` key that declared scopes without `workspace:write`
      // cannot claim either.
      const principalAuth = req.principal?.auth;
      if (principalAuth?.kind === 'api-key' && !keyDeclarationPermits(principalAuth.scopes, 'workspace:write')) {
        throw new BoardWriteRefused();
      }
      // On an org/project board `claimLvl === 'write'` already proved board
      // write access above. On a legacy board, membership alone is not enough:
      // the caller holds the addressed role, or already has the tenant's
      // `workspace:write` (they could have assigned it to themselves anyway).
      const heldRoles = (await Promise.all((await callerSubjectSpellings(req)).map((s) => callerRolesIn(board.tenantId, s)))).flat();
      if (claimLvl === null && !heldRoles.includes(existing.assigneeRole)) {
        try {
          await assertBoardTenantWrite(req, board.tenantId);
        } catch (err) {
          if (!(err instanceof BoardWriteRefused)) throw err;
          throw new OpenwopError('forbidden', 'Only a holder of the role this task is addressed to can claim it.', 403, {
            role: existing.assigneeRole,
          });
        }
      }
      // ADR 0774 D4 — the check above read a snapshot; two claimers both pass
      // it. The precondition re-checks on the fresh read INSIDE the CAS, so
      // exactly one claim lands and the other gets a 409, not a silent overwrite.
      let claimed: KanbanCard;
      try {
        claimed = (await applyBoardCommand({
          type: 'card.patch',
          tenantId: board.tenantId,
          boardId: board.id,
          cardId,
          patch: { assigneeId: subject, assigneeRole: null },
          precondition: (fresh) => Boolean(fresh.assigneeRole) && !fresh.assigneeId,
        })).card;
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === 'kanban_card_precondition_failed') {
          throw new OpenwopError('conflict', 'Someone else claimed this task first.', 409, { cardId });
        }
        rethrowCardCommandError(err);
      }
      notifyBoardChanged(board.id);
      res.json({ card: claimed });
    } catch (err) {
      next(err);
    }
  });

  app.delete(`${KANBAN_ROUTE_ROOT}/cards/:cardId`, async (req, res, next) => {
    try {
      const card = await getCard(req.params.cardId);
      if (!card) {
        throw new OpenwopError('not_found', 'Card not found.', 404, { cardId: req.params.cardId });
      }
      const board = await authorizeBoard(req, card.boardId, 'workspace:write');
      if (!board) {
        throw new OpenwopError('not_found', 'Card not found.', 404, { cardId: req.params.cardId });
      }
      await deleteCard(card.id);
      // ADR 0049 — a deleted card's inbox item is withdrawn (the mirror drops it
      // automatically, being a derived view).
      if (card.assigneeId) {
        await withdrawAssignmentNotification({ tenantId: board.tenantId, cardId: card.id, recipientUserId: card.assigneeId });
      }
      notifyBoardChanged(card.boardId);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });
}
