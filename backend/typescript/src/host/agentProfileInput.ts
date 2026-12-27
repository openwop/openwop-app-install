/**
 * The one validator for an untrusted agent-profile body (ADR 0031 §2). The profile
 * PUT and the bundle import (RFC 0098) both call it, so an import accepts exactly
 * what the route accepts. Moved here from `routes/agentProfile.ts`, unchanged.
 */
import { OpenwopError } from '../types.js';
import type { AgentProfileInput } from './agentProfileService.js';

type SpecLevel = AgentProfileInput['autonomy']['specLevel'];
type RosterLevel = NonNullable<AgentProfileInput['autonomy']['level']>;

const SPEC_LEVELS = new Set<SpecLevel>([
  'draft-only',
  'recommend',
  'execute-with-approval',
  'autonomous-within-policy',
]);
const ROSTER_LEVELS = new Set<RosterLevel>(['auto', 'guided', 'review']);

function optStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new OpenwopError('validation_error', `Field \`${field}\` MUST be an array of strings.`, 400, { field });
  }
  return value as string[];
}

/** Validate an untrusted profile body. Throws `validation_error` naming the field. */
export function parseProfileBody(raw: unknown): AgentProfileInput {
  if (!raw || typeof raw !== 'object') {
    throw new OpenwopError('validation_error', 'Request body MUST be an object.', 400);
  }
  const body = raw as Record<string, unknown>;

  if (typeof body.roleKey !== 'string' || body.roleKey.trim().length === 0) {
    throw new OpenwopError('validation_error', 'Field `roleKey` is required and MUST be a non-empty string.', 400, {
      field: 'roleKey',
    });
  }

  if (!body.autonomy || typeof body.autonomy !== 'object') {
    throw new OpenwopError('validation_error', 'Field `autonomy` is required and MUST be an object.', 400, {
      field: 'autonomy',
    });
  }
  const autonomy = body.autonomy as Record<string, unknown>;
  if (typeof autonomy.specLevel !== 'string' || !SPEC_LEVELS.has(autonomy.specLevel as SpecLevel)) {
    throw new OpenwopError(
      'validation_error',
      `Field \`autonomy.specLevel\` MUST be one of [${[...SPEC_LEVELS].join(', ')}].`,
      400,
      { field: 'autonomy.specLevel', allowed: [...SPEC_LEVELS] },
    );
  }
  const specLevel = autonomy.specLevel as SpecLevel;
  let level: RosterLevel | undefined;
  if (autonomy.level !== undefined) {
    if (typeof autonomy.level !== 'string' || !ROSTER_LEVELS.has(autonomy.level as RosterLevel)) {
      throw new OpenwopError(
        'validation_error',
        `Field \`autonomy.level\` MUST be one of [${[...ROSTER_LEVELS].join(', ')}].`,
        400,
        { field: 'autonomy.level', allowed: [...ROSTER_LEVELS] },
      );
    }
    level = autonomy.level as RosterLevel;
  }

  let department: AgentProfileInput['department'];
  if (body.department !== undefined) {
    const d = body.department as Record<string, unknown>;
    if (!d || typeof d !== 'object' || typeof d.departmentId !== 'string' || typeof d.name !== 'string') {
      throw new OpenwopError(
        'validation_error',
        'Field `department` MUST be an object with string `departmentId` and `name`.',
        400,
        { field: 'department' },
      );
    }
    department = {
      departmentId: d.departmentId,
      name: d.name,
      ...(typeof d.roleId === 'string' ? { roleId: d.roleId } : {}),
      ...(typeof d.roleName === 'string' ? { roleName: d.roleName } : {}),
    };
  }

  let permissions: AgentProfileInput['permissions'];
  if (body.permissions !== undefined) {
    const p = body.permissions as Record<string, unknown>;
    const read = optStringArray(p?.read, 'permissions.read');
    const write = optStringArray(p?.write, 'permissions.write');
    const never = optStringArray(p?.never, 'permissions.never');
    if (read === undefined || write === undefined || never === undefined) {
      throw new OpenwopError(
        'validation_error',
        'Field `permissions` MUST carry string arrays `read`, `write`, and `never`.',
        400,
        { field: 'permissions' },
      );
    }
    permissions = { read, write, never };
  }

  let escalation: AgentProfileInput['escalation'];
  if (body.escalation !== undefined) {
    const e = body.escalation as Record<string, unknown>;
    const contacts = optStringArray(e?.contacts, 'escalation.contacts');
    const triggers = optStringArray(e?.triggers, 'escalation.triggers');
    if (contacts === undefined || triggers === undefined) {
      throw new OpenwopError(
        'validation_error',
        'Field `escalation` MUST carry string arrays `contacts` and `triggers`.',
        400,
        { field: 'escalation' },
      );
    }
    escalation = { contacts, triggers };
  }

  let channels: AgentProfileInput['channels'];
  if (body.channels !== undefined) {
    const c = body.channels as Record<string, unknown>;
    if (!c || typeof c !== 'object') {
      throw new OpenwopError('validation_error', 'Field `channels` MUST be an object.', 400, { field: 'channels' });
    }
    if (c.approval !== undefined && typeof c.approval !== 'string') {
      throw new OpenwopError('validation_error', 'Field `channels.approval` MUST be a string.', 400, { field: 'channels.approval' });
    }
    if (c.delivery !== undefined && typeof c.delivery !== 'string') {
      throw new OpenwopError('validation_error', 'Field `channels.delivery` MUST be a string.', 400, { field: 'channels.delivery' });
    }
    channels = {
      ...(typeof c.approval === 'string' ? { approval: c.approval } : {}),
      ...(typeof c.delivery === 'string' ? { delivery: c.delivery } : {}),
    };
  }

  if (body.configParameters !== undefined) {
    if (typeof body.configParameters !== 'object' || body.configParameters === null || Array.isArray(body.configParameters)) {
      throw new OpenwopError('validation_error', 'Field `configParameters` MUST be a JSON object.', 400, {
        field: 'configParameters',
      });
    }
  }

  // ADR 0038 — optional per-agent knowledge knobs (`memoryWritable`, `retrieval`).
  //
  // ADR 0643 R4 review (Blocker 1) — `knowledge.collectionIds` is NOT settable here.
  // This PUT used to accept it as a plain string array and persist it through
  // `upsertAgentProfile`, gated only by `requireOwnedAgent` ("a roster row exists in
  // this tenant" — no org scope at all). That made it a SEVENTH bind door: any tenant
  // member could write `['<private-project-corpus>']`, bypassing `bindCollection`'s
  // principal check AND `BINDING_CAP`, and the run/chat use lane (pre-authorized BY
  // the binding) then served the corpus. The grant is the FIELD, not the function:
  // every writer of `profile.knowledge.collectionIds` is enumerated in
  // `agent-knowledge/service.ts` (`bindCollection`'s docblock); the curator owns it,
  // and this route refuses it with a pointer rather than stripping it silently.
  let knowledge: AgentProfileInput['knowledge'];
  if (body.knowledge !== undefined) {
    const k = body.knowledge as Record<string, unknown>;
    if (!k || typeof k !== 'object' || Array.isArray(k)) {
      throw new OpenwopError('validation_error', 'Field `knowledge` MUST be an object.', 400, { field: 'knowledge' });
    }
    if (k.collectionIds !== undefined) {
      throw new OpenwopError('validation_error', '`knowledge.collectionIds` is not settable here; bind collections through POST /agents/:id/knowledge/bindings (the agent-knowledge curator), which authorizes each collection for the caller.', 400, { field: 'knowledge.collectionIds' });
    }
    const collectionIds: string[] | undefined = undefined;
    if (k.memoryWritable !== undefined && typeof k.memoryWritable !== 'boolean') {
      throw new OpenwopError('validation_error', 'Field `knowledge.memoryWritable` MUST be a boolean.', 400, { field: 'knowledge.memoryWritable' });
    }
    let retrieval: NonNullable<AgentProfileInput['knowledge']>['retrieval'];
    if (k.retrieval !== undefined) {
      const r = k.retrieval as Record<string, unknown>;
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        throw new OpenwopError('validation_error', 'Field `knowledge.retrieval` MUST be an object.', 400, { field: 'knowledge.retrieval' });
      }
      if (r.topK !== undefined && (typeof r.topK !== 'number' || !Number.isFinite(r.topK) || r.topK <= 0)) {
        throw new OpenwopError('validation_error', 'Field `knowledge.retrieval.topK` MUST be a positive number.', 400, { field: 'knowledge.retrieval.topK' });
      }
      let sources: ('kb' | 'memory')[] | undefined;
      if (r.sources !== undefined) {
        if (!Array.isArray(r.sources) || r.sources.some((s) => s !== 'kb' && s !== 'memory')) {
          throw new OpenwopError('validation_error', 'Field `knowledge.retrieval.sources` MUST be an array of "kb" | "memory".', 400, { field: 'knowledge.retrieval.sources' });
        }
        sources = r.sources as ('kb' | 'memory')[];
      }
      retrieval = {
        ...(typeof r.topK === 'number' ? { topK: r.topK } : {}),
        ...(sources !== undefined ? { sources } : {}),
      };
    }
    knowledge = {
      ...(collectionIds !== undefined ? { collectionIds } : {}),
      ...(typeof k.memoryWritable === 'boolean' ? { memoryWritable: k.memoryWritable } : {}),
      ...(retrieval !== undefined ? { retrieval } : {}),
    };
  }

  // Parse each optional string-array once (the parse also validates shape).
  const hitl = optStringArray(body.hitl, 'hitl');
  const adminControls = optStringArray(body.adminControls, 'adminControls');
  const riskCompliance = optStringArray(body.riskCompliance, 'riskCompliance');
  const requiredConnections = optStringArray(body.requiredConnections, 'requiredConnections');
  const metrics = optStringArray(body.metrics, 'metrics');
  const withinPolicyActions = optStringArray(autonomy.withinPolicyActions, 'autonomy.withinPolicyActions');

  return {
    roleKey: body.roleKey.trim(),
    ...(department !== undefined ? { department } : {}),
    ...(body.configParameters !== undefined ? { configParameters: body.configParameters as Record<string, unknown> } : {}),
    ...(permissions !== undefined ? { permissions } : {}),
    ...(hitl !== undefined ? { hitl } : {}),
    ...(escalation !== undefined ? { escalation } : {}),
    ...(channels !== undefined ? { channels } : {}),
    ...(adminControls !== undefined ? { adminControls } : {}),
    ...(riskCompliance !== undefined ? { riskCompliance } : {}),
    ...(requiredConnections !== undefined ? { requiredConnections } : {}),
    ...(metrics !== undefined ? { metrics } : {}),
    ...(knowledge !== undefined ? { knowledge } : {}),
    autonomy: {
      ...(level !== undefined ? { level } : {}),
      specLevel,
      ...(withinPolicyActions !== undefined ? { withinPolicyActions } : {}),
    },
  };
}
