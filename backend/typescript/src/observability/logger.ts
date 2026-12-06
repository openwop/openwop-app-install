/**
 * Structured JSON logger for the workflow-engine sample.
 *
 * Emits one JSON object per line on stdout (errors on stderr). Levels: debug,
 * info, warn, error. Filtered by OPENWOP_LOG_LEVEL (default: info).
 *
 * Every line carries `severity` (DEBUG / INFO / WARNING / ERROR), the one field
 * Cloud Logging reads a structured line's severity from. It does NOT read
 * `level`. MEASURED 2026-12-01 on openwop-dev: without `severity` every line
 * landed as DEFAULT, so `logging.googleapis.com/log_entry_count` showed zero
 * ERROR entries for the service in 7 days and the ADR 1169 F5 canary's error-log
 * check could not see a single `log.error`.
 *
 * SEC-8: every emitted `msg` + `fields` value is run through the BYOK
 * free-text scrubber before serialization — a global log-sink backstop so a
 * secret-shaped token (`sk-*`, `xai-*`, `Bearer *`, 32+ hex) that slips past
 * call-site redaction can never reach stdout/stderr verbatim. Defense-in-depth,
 * NOT a substitute for call-site redaction at persistence boundaries. Disable
 * (perf-sensitive deployments) with OPENWOP_LOG_SCRUB=off.
 */

import { sanitizeFreeText, sanitizeFreeTextDeep } from '../byok/textRedaction.js';
import { maskPiiDeep, maskEmailsInText } from '../host/dataClassification.js';
import { isLogReasonCode, type LogReasonCode } from './logReasonCodes.js';

const LEVELS = ['debug', 'info', 'warn', 'error'] as const;
type Level = (typeof LEVELS)[number];
/** Cloud Logging's LogSeverity names. Written last on each line, so a caller's field cannot mask it. */
const SEVERITY: Record<Level, string> = { debug: 'DEBUG', info: 'INFO', warn: 'WARNING', error: 'ERROR' };

const ENV_LEVEL = (process.env.OPENWOP_LOG_LEVEL as Level | undefined) ?? 'info';
const MIN_LEVEL_INDEX = LEVELS.indexOf(ENV_LEVEL);

const SCRUB_ENABLED = process.env.OPENWOP_LOG_SCRUB !== 'off';
// ADR 0077 P2 — PII log masking. INDEPENDENT of the secret scrub (privacy vs
// secret-leak are separate controls). Default ON: the pass is key-targeted (only
// values under a declared/heuristic PII field name are masked), so it cannot
// over-mask operational fields. Heuristic sub-pass also default ON (high precision).
const MASK_PII = process.env.OPENWOP_LOG_MASK_PII !== 'off';
const MASK_PII_HEURISTIC = process.env.OPENWOP_LOG_MASK_PII_HEURISTIC !== 'off';
// ADR 0733 — the VALUE-shaped pass. SEPARATE from the heuristic flag because it is a
// different precision/recall trade: the heuristic guesses at PII field NAMES, this
// rewrites email-shaped runs inside any string VALUE. Default ON (the measured leak is
// real), but an operator debugging a bounce needs the address back: a typo like
// `alcie@example.com` IS the diagnosis, and the hash of a typo correlates with nothing.
const MASK_PII_VALUES = process.env.OPENWOP_LOG_MASK_PII_VALUES !== 'off';

/** ADR 0900 D2 — `reasonCode` is typed to the closed vocabulary, so a literal outside
 *  it fails `tsc`; `liftReasonCode` enforces the same rule at runtime for untyped bags. */
export type LogFields = Record<string, unknown> & { reasonCode?: LogReasonCode };

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  child(component: string): Logger;
}

function shouldEmit(level: Level): boolean {
  return LEVELS.indexOf(level) >= MIN_LEVEL_INDEX;
}

function scrubFields(fields: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!fields) return fields;
  // Two independent passes, composed: (1) secret scrub (substring redaction in string
  // leaves), then (2) PII mask (whole-value pseudonymization keyed on PII field NAMES).
  // Each gates on its own flag. Both preserve shape; runs inside emit()'s try/catch.
  let out: unknown = fields;
  if (SCRUB_ENABLED) out = sanitizeFreeTextDeep(out);
  if (MASK_PII) out = maskPiiDeep(out, { heuristic: MASK_PII_HEURISTIC, values: MASK_PII_VALUES });
  return out as Record<string, unknown>;
}

/**
 * ADR 0900 D2 — take a TOP-LEVEL `reasonCode` out of the bag BEFORE the scrub and mask
 * passes, and hand back what to write after them. A vocabulary member is written
 * verbatim, so no PII declaration or heuristic can hash it. Anything else is dropped,
 * never written, and flagged `reasonCodeRejected: true` so the misuse shows without its
 * value. Nested `reasonCode` keys are ordinary fields.
 */
function liftReasonCode(fields: Record<string, unknown> | undefined): {
  rest: Record<string, unknown> | undefined;
  tail: { reasonCode: LogReasonCode } | { reasonCodeRejected: true } | undefined;
} {
  if (!fields || !Object.prototype.hasOwnProperty.call(fields, 'reasonCode')) return { rest: fields, tail: undefined };
  const { reasonCode, ...rest } = fields;
  if (reasonCode === undefined) return { rest, tail: undefined };
  return { rest, tail: isLogReasonCode(reasonCode) ? { reasonCode } : { reasonCodeRejected: true } };
}

/**
 * CLNP-4 — the `msg` string gets the SAME two passes as `fields`, in the same order
 * (secret scrub, then the ADR 0733 value-shaped email mask). It used to get only the
 * scrub, so one address logged on one line came out masked under a field and verbatim
 * in the message — and `msg` is reachable from tenant- and AI-authored text through the
 * shipped `core.openwop.obs` log node. There is no key on a bare string, so only the
 * VALUE-shaped pass applies; it gates on the same two flags as the fields pass.
 */
function scrubMsg(msg: string): string {
  let out = SCRUB_ENABLED ? sanitizeFreeText(msg) : msg;
  if (MASK_PII && MASK_PII_VALUES) out = maskEmailsInText(out);
  return out;
}

function emit(level: Level, component: string, msg: string, fields?: Record<string, unknown>): void {
  if (!shouldEmit(level)) return;
  let line: string;
  // Outside the try below because the catch branch writes `tail` too, so it guards
  // itself: a throwing getter on the bag must not throw into the caller either.
  let lifted: ReturnType<typeof liftReasonCode>;
  try {
    lifted = liftReasonCode(fields);
  } catch {
    lifted = { rest: undefined, tail: { reasonCodeRejected: true } };
  }
  const { rest, tail } = lifted;
  try {
    line = JSON.stringify({
      time: new Date().toISOString(),
      level,
      component,
      msg: scrubMsg(msg),
      ...scrubFields(rest),
      ...tail,
      severity: SEVERITY[level],
    });
  } catch (err) {
    // A logger must NEVER throw into its caller. A malformed `fields` (circular
    // reference → JSON.stringify throws, or a stack-overflow from the deep
    // scrub) degrades to a safe line that still records the component + message,
    // rather than crashing the code path that was only trying to log.
    line = JSON.stringify({
      time: new Date().toISOString(),
      level,
      component,
      msg: scrubMsg(msg),
      // ADR 0733 — the catch branch is OUTSIDE `scrubFields`, so the deep passes never
      // see it. A throwing `toJSON()` puts arbitrary caller text here: MEASURED,
      // `JSON.stringify({x:{toJSON(){throw new Error('row alice@example.com failed')}}})`
      // surfaces that message verbatim. Scrub it on the way out or the fallback line
      // becomes the one hole in the sink.
      logFieldsError: ((m) => (MASK_PII && MASK_PII_VALUES ? maskEmailsInText(m) : m))(
        err instanceof Error ? err.message : String(err),
      ),
      ...tail,
      severity: SEVERITY[level],
    });
  }
  if (level === 'error') {
    process.stderr.write(line + '\n');
  } else {
    process.stdout.write(line + '\n');
  }
}

export function createLogger(component: string): Logger {
  return {
    debug: (msg, fields) => emit('debug', component, msg, fields),
    info: (msg, fields) => emit('info', component, msg, fields),
    warn: (msg, fields) => emit('warn', component, msg, fields),
    error: (msg, fields) => emit('error', component, msg, fields),
    child: (sub) => createLogger(`${component}.${sub}`),
  };
}
