/**
 * core.openwop.hitl — human-in-the-loop primitives.
 *
 * Each node suspends the run via the existing interrupt mechanism
 * (interrupt.md / interrupt-profiles.md) and resumes when input arrives.
 */

function requireSuspend(ctx) {
  if (typeof ctx.suspend !== 'function') {
    throw Object.assign(new Error('host does not support suspend'), { code: 'HOST_CAPABILITY_MISSING' });
  }
}

const FLAT_TYPES = new Set(['string','number','integer','boolean']);
const FLAT_FORMATS = new Set(['email','uri','date','date-time']);

function assertFlatSchema(schema) {
  if (!schema || schema.type !== 'object' || !schema.properties) {
    throw Object.assign(new Error('form schema must be an object with properties[]'), { code: 'CONFIG_INVALID' });
  }
  for (const [k, prop] of Object.entries(schema.properties)) {
    if (prop.enum) continue;
    if (!FLAT_TYPES.has(prop.type)) {
      throw Object.assign(new Error(`form field ${k}: type must be string/number/integer/boolean/enum`), { code: 'CONFIG_INVALID' });
    }
    if (prop.format && !FLAT_FORMATS.has(prop.format)) {
      throw Object.assign(new Error(`form field ${k}: format must be one of email|uri|date|date-time`), { code: 'CONFIG_INVALID' });
    }
  }
}

export async function formRequest(ctx) {
  requireSuspend(ctx);
  assertFlatSchema(ctx.config.formSchema);
  const result = await ctx.suspend({
    kind: 'clarification',
    profile: 'openwop-form',
    prompt: ctx.inputs.prompt,
    formSchema: ctx.config.formSchema,
    deadlineSeconds: ctx.config.deadlineSeconds ?? null,
    locale: ctx.inputs.locale ?? null,
  });
  return {
    status: 'success',
    outputs: {
      action: result.action ?? 'accept',
      payload: result.payload ?? {},
      respondedBy: result.respondedBy ?? null,
      respondedAt: result.respondedAt ?? null,
    },
  };
}

/** The words that mean yes, in `action` and in `decision` alike. `override` is not one: this
 *  step offers no override, and whoever may override may also accept. Nor is `edit-accept`:
 *  this node carries no artifact, so an edit would be lost. */
const ACCEPT_WORDS = new Set(['accept', 'accepted', 'approve', 'approved']);

/** `action` is what the approval cards, the inbox and the CLI send; `decision` is this
 *  node's older field. Each one present must accept, and `approved: true` counts only when
 *  neither is. Anything else is a reject. */
function decisionOf(answer) {
  if (!answer || typeof answer !== 'object') return 'reject';
  if (answer.approved === false || answer.rejected === true || answer.timedOut === true) return 'reject';
  const words = [answer.action, answer.decision].filter((word) => word !== undefined && word !== null);
  const accepted = words.length > 0 ? words.every((word) => ACCEPT_WORDS.has(word)) : answer.approved === true;
  return accepted ? 'accept' : 'reject';
}

function refuseSetting(message) {
  throw Object.assign(new Error(`core.hitl.approval-request: ${message}`), { code: 'CONFIG_INVALID' });
}

/** A whole number of 1 or more, also when it arrives as plain digits (a run input is often
 *  text). Anything else is undefined. */
function wholeFromOne(value) {
  const number = typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) && number >= 1 ? number : undefined;
}
const isFilled = (value) => typeof value === 'string' && value !== '' && value.trim() === value;
/** An email, a role or a group. Hosts compare an entry with a person's id, so nobody could
 *  answer. An id with its kind in front, such as `oidc:ana@example.com`, is a person's. */
const NOT_A_PERSON = /^(?:mailto|email|roles?|groups?|team):|^grp-|^[^:]+@[^:]+$|^(?:owner|admin|editor|viewer)$/i;

/** The approval's settings under the names hosts read. A host treats a blank or unreadable
 *  one as not set, which would let anyone approve, so it is refused here. */
function gateSettings({ approvers, quorum, deadlineSeconds }) {
  if (approvers !== undefined) {
    if (!(Array.isArray(approvers) && approvers.length > 0 && approvers.every(isFilled))) {
      refuseSetting('approvers must list at least one person id, with no blank entries or spaces around an id. Leave it out to let anyone who may approve decide.');
    }
    const wrong = approvers.findIndex((entry) => NOT_A_PERSON.test(entry));
    if (wrong !== -1) refuseSetting(`approvers entry ${wrong + 1} looks like an email, a role or a group. Use the person's id, such as user:<id> or oidc:<subject>.`);
  }
  const votes = wholeFromOne(quorum);
  if (quorum !== undefined && votes === undefined) refuseSetting('quorum must be a whole number of 1 or more.');
  if (approvers !== undefined && votes !== undefined && votes > new Set(approvers).size) {
    refuseSetting(`quorum is ${votes}, but approvers lists ${new Set(approvers).size}, so it can never be met.`);
  }
  const seconds = wholeFromOne(deadlineSeconds);
  if (deadlineSeconds !== undefined && seconds === undefined) {
    refuseSetting('deadlineSeconds must be a whole number of 1 or more. Leave it out for no deadline.');
  }
  return {
    ...(approvers !== undefined ? { approverRefs: approvers, approversList: approvers } : {}),
    ...(votes !== undefined ? { requiredApprovals: votes } : {}),
    ...(seconds !== undefined ? { timeoutSec: seconds } : {}),
  };
}

/** Version 1 raised its request under the host's default key, and no host held it to its
 *  settings. Under this key an answer to such a request does not count, so the person is
 *  asked again and the settings hold. Never change it: that would ask everyone again. */
const SETTINGS_KEY = 'approval-settings';

export async function approvalRequest(ctx) {
  requireSuspend(ctx);
  const settings = gateSettings(ctx.config ?? {});
  const result = await ctx.suspend({
    kind: 'approval',
    prompt: ctx.inputs.prompt,
    metadata: ctx.inputs.metadata ?? {},
    // The older names, for hosts that read them.
    approvers: settings.approverRefs ?? null,
    quorum: settings.requiredApprovals ?? null,
    deadlineSeconds: settings.timeoutSec ?? null,
    ...settings,
    ...(Object.keys(settings).length > 0 ? { resumeKey: SETTINGS_KEY } : {}),
  });
  return {
    status: 'success',
    outputs: {
      decision: decisionOf(result),
      comment: result?.comment ?? null,
      decidedBy: result?.decidedBy ?? null,
      decidedAt: result?.decidedAt ?? null,
    },
  };
}

export async function askUser(ctx) {
  requireSuspend(ctx);
  const result = await ctx.suspend({
    kind: 'clarification',
    profile: 'openwop-chat',
    prompt: ctx.inputs.prompt,
    deadlineSeconds: ctx.config.deadlineSeconds ?? null,
    chatId: ctx.inputs.chatId ?? null,
  });
  return {
    status: 'success',
    outputs: {
      answer: result.answer ?? '',
      answeredBy: result.answeredBy ?? null,
      answeredAt: result.answeredAt ?? null,
    },
  };
}

export const nodes = {
  'core.hitl.form-request': formRequest,
  'core.hitl.approval-request': approvalRequest,
  'core.hitl.ask-user': askUser,
};

export default nodes;
