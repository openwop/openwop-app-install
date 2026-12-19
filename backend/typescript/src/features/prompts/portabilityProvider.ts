/**
 * Core-shrink Wave 2 (ADR 1241 P5) — the RFC 0098 `prompt-template` kind, provided
 * to portability through the host seam (`host/portabilityKindSeam.ts`) instead of
 * portability importing this feature's service. Moved VERBATIM from
 * `features/portability/portabilityService.ts` (ADR 0993 D7 read door, ADR 0694
 * D3a/D3b owner and visibility rules, the per-importer claim), with two changes:
 *  - the dedup claim is portability's, lent through `ctx.claimImport`;
 *  - the library's toggle is resolved for the workspace (ADR 1106 D3.5): while it
 *    is off, export carries no prompts and import skips each one, saying why.
 * A build without this feature registers no provider, so portability exports no
 * prompts and skips each imported one.
 */
import { resolveOne } from '../../host/featureToggles/service.js';
import { getToggleDefault } from '../../host/featureToggles/registry.js';
import { assertRunOrgScope, listOrgs, runOrgScopeFilter } from '../../host/accessControlService.js';
import { registerPortabilityKindProvider, type PortableItem, type PortabilityKindProvider } from '../../host/portabilityKindSeam.js';
import { listEntriesUnfiltered, createEntry, canonicalPromptActor, readableBy as promptReadableBy, publishedBodyOf, VALID_VISIBILITY as VALID_PROMPT_VISIBILITY } from './promptLibraryService.js';
import { PROMPTS_TOGGLE } from './routes.js';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** The library's toggle (tenant-bucketed, default ON) for this workspace. A toggle with no
 *  registered default is not a switch that can be off (the `host/featureSurfaces.ts`
 *  rule): the feature registers it with this provider at boot, so only a caller that
 *  registered the provider without booting the registry sees that. */
async function promptsOnFor(tenantId: string): Promise<boolean> {
  if (!getToggleDefault(PROMPTS_TOGGLE)) return true;
  return (await resolveOne(PROMPTS_TOGGLE, { tenantId }))?.enabled === true;
}

export const promptTemplatePortabilityProvider: PortabilityKindProvider = {
  async exportItems(tenantId, caller) {
    // ADR 0993 D7 (`CPC-16` for prompts) — the export is a READ door, so it
    // answers what the exporter may READ: orgs they are a member of, and in them
    // only entries `readableBy` grants. It used to hand any exporter every
    // member's private entries in every org.
    //
    // No caller, no rows — checked BEFORE `runOrgScopeFilter`, which lets every
    // org through for an undefined actor. Two identity spaces: membership is the
    // raw request subject (what members are keyed on), ownership is the
    // canonical `createdBy` space (`canonicalPromptActor`).
    if (!caller) return [];
    if (!(await promptsOnFor(tenantId))) return [];
    const owner = canonicalPromptActor(tenantId, caller);
    const orgs = await listOrgs(tenantId);
    const member = await runOrgScopeFilter(tenantId, caller, orgs.map((o) => o.orgId), 'workspace:read');
    const items: PortableItem[] = [];
    for (const org of orgs.filter((o) => member.has(o.orgId))) {
      for (const e of (await listEntriesUnfiltered(tenantId, org.orgId)).filter((x) => promptReadableBy(x, owner))) {
        // `/architect` H4 — a published body is the library's own, and no other
        // tenant can resolve it, so the bundle carries the text itself.
        const body = await publishedBodyOf(e);
        items.push({
          kind: 'prompt-template',
          ref: `pt:${e.entryId}`,
          // The wire has no org concept — carry the org INSIDE the payload.
          payload: {
            name: e.name,
            orgId: org.orgId,
            ...(e.description ? { description: e.description } : {}),
            ...(e.tags?.length ? { tags: e.tags } : {}),
            ...(e.promptRef ? { promptRef: e.promptRef } : {}),
            ...(body ? { template: body } : {}),
            // ADR 0694 D3b — carry `visibility`, so a round trip preserves intent.
            visibility: e.visibility,
          },
        });
      }
    }
    return items;
  },
  async importItem(tenantId, actor, item, ctx) {
    const name = str(item.payload.name);
    if (!name) return { status: 'skipped', message: 'payload.name missing' };
    const orgId = str(item.payload.orgId) || 'default';
    const promptRef = str(item.payload.promptRef);
    const template = item.payload.template && typeof item.payload.template === 'object' ? item.payload.template : undefined;
    if (!promptRef && !template) return { status: 'skipped', message: 'payload.promptRef or payload.template is required by the prompt library' };
    if (!actor || actor === 'import') {
      return { status: 'skipped', message: `prompt '${name}' needs an authenticated importer (no subject on the request)` };
    }
    // Core-shrink W2 (ADR 1106 D3.5) — the library's toggle, for the importing
    // workspace: off means the import writes no entry, and says why.
    if (!(await promptsOnFor(tenantId))) {
      return { status: 'skipped', message: `prompt '${name}' was not imported: the prompt library is off for this workspace` };
    }
    // ADR 0993 D7 (`/architect` H4) — writing an entry into an org takes the
    // same `workspace:write` the create route asks for.
    try {
      await assertRunOrgScope(tenantId, actor, orgId, 'workspace:write');
    } catch {
      return { status: 'skipped', message: `prompt '${name}' needs write access to org ${orgId}` };
    }
    const owner = canonicalPromptActor(tenantId, actor);
    // Idempotency: dedupe by (org, name) — among the entries the importer may
    // READ, so a co-member's private name is not an existence oracle (D7).
    const existing = (await listEntriesUnfiltered(tenantId, orgId)).find((e) => e.name === name && promptReadableBy(e, owner));
    if (existing) return { status: 'skipped', message: `prompt '${name}' already present in org ${orgId}` };
    // The claim is per IMPORTER for a private item (grade-code P61CD-5): a
    // tenant-wide (org, name) claim told member B that member A had imported a
    // private prompt of that name, and blocked B's import of it for good.
    const importedVisibility = VALID_PROMPT_VISIBILITY.has(str(item.payload.visibility)) ? str(item.payload.visibility) : 'private';
    const claimKey = importedVisibility === 'private' ? `${orgId}:${owner}:${name}` : `${orgId}:${name}`;
    if (!(await ctx.claimImport(tenantId, 'prompt', claimKey, importedVisibility === 'private' ? owner : undefined))) {
      return { status: 'skipped', message: `prompt '${name}' was already imported` };
    }
    // PLC-7 (ADR 0694 D3a/D3c) — `actor` here is the RAW request subject
    // (`routes.ts` → `callerSubject(req) ?? 'import'` → `req.userId ??
    // principalId`), but `createdBy` is compared against the CANONICAL
    // `user.userId` on every read (`features/prompts/routes.ts:22` →
    // `readableBy`). Stamping the raw id mints a row whose owner no read can
    // ever produce — and combined with the `private` default below that row is
    // readable by NOBODY, while still being re-exported by
    // `listEntriesUnfiltered`. `promptSurface.ts:28-29` documents and fixes this
    // exact hazard for the workflow surface; the fix had never been transferred
    // here. Same rule, deliberately character-for-character.
    // D3c — the subject-less refusal above runs BEFORE stamping. The `'import'`
    // sentinel would canonicalize to a perfectly real-looking id, which is exactly
    // why it must be rejected: a subject-less import has no owner to attribute the
    // row to, and a row nobody can read is worse than an import that says it skipped.
    await createEntry(tenantId, orgId, owner, {
      name,
      // A published body is REPUBLISHED (D4); only a binding is re-bound.
      ...(template ? { template } : { promptRef }),
      // ADR 0694 D3b, CORRECTED — an earlier draft defaulted an unspecified import
      // to `org`, reasoning that "an import is an org-scoped act". That was WRONG
      // and would have shipped a privacy DOWNGRADE: the exporter did not carry
      // `visibility` at all, so EVERY round-tripped `private` prompt would have
      // come back `org`-visible. My own fix would have created a fresh instance of
      // the class it closes.
      //
      // The owner fix (D3a) is what actually closes `PLC-7`: with `createdBy` in the
      // id space reads compare against, an imported `private` entry is readable by
      // its importer instead of by nobody. Preserving the bundle's stated visibility
      // — and defaulting to the conservative `private` when a foreign bundle names
      // none — is therefore both sufficient and safe.
      visibility: importedVisibility,
      ...(str(item.payload.description) ? { description: str(item.payload.description) } : {}),
      ...(Array.isArray(item.payload.tags) ? { tags: strArr(item.payload.tags) } : {}),
    });
    return { status: 'imported', message: `prompt '${name}' created in org ${orgId}` };
  },
};

/** Register the `prompt-template` provider (idempotent). */
export function registerPromptsPortabilityProvider(): void {
  registerPortabilityKindProvider('prompt-template', promptTemplatePortabilityProvider);
}
