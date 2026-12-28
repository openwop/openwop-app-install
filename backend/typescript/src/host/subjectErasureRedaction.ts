/**
 * Shared redaction primitives for the HOST-store subject erasers (ADR 0464 P2).
 *
 * ADR 0464's taxonomy splits every subject-bearing host store into two lawful
 * outcomes: a subject's OWN data is DELETED, and a structurally-needed row (an
 * ACL membership, a canvas version, a scheduled job) is ANONYMIZED in place —
 * its shape survives (referential integrity, ACL structure, replay determinism)
 * while every subject identifier / subject-authored free-text field is
 * overwritten with a sentinel. This module owns the sentinel + the subject-key
 * matcher every host eraser shares, so the redaction reads uniformly across
 * stores and matches the approvals redactor's value (`PLAN_PROPOSAL_ERASED_NOTE`).
 */

/** The in-place anonymization / redaction sentinel. A redacted field carries
 *  this marker instead of the subject's identifier or authored text. */
export const ERASED = '[erased]';

/** The `user:`-tagged subjectRef after anonymization — keeps the tagged-ref
 *  shape (`user:<id>`) that participant / reaction / read-state consumers parse
 *  while carrying no id. */
export const ERASED_USER_REF = `user:${ERASED}`;

/**
 * The candidate string forms of a DSAR subject key.
 *
 * A subject key reaches the erasure seam either as a RAW id (`"alice"`, the
 * `User.userId` form the users-eraser matches) OR as a subject SCOPE
 * (`"user:alice"`, the ADR 0041 `subjectRef` form the kicktodo stores and the
 * chat participant/read-state/feedback/reaction stores hold). A single host
 * store holds one form or the other, so an eraser matches a field against every
 * form. Matching is exact string equality only, and the raw form is stripped
 * ONLY from a `user:`/`agent:`-tagged principal — any other resolver-expanded
 * key (e.g. `crm:contact:<id>`) contributes itself verbatim, so a stripped
 * segment of an unrelated key shape can never enter the match set.
 *
 * The set also holds the subject's `userRef()` spelling (`user:` + the key, and
 * `user:` + the scope). `User.userId` is ITSELF `user:<hash>`
 * (`usersService.userIdFor`), and several writers apply `userRef()` to it
 * (`userRef(req.userId)` in the chat routes, `user:${req.userId}` in a few
 * features), so live rows hold `user:user:<hash>`, which no other form matches.
 * Only the key and the scope are re-prefixed, never the stripped `raw`: for an
 * `agent:X` key, `user:X` would bridge into an unrelated person's ref (the
 * projects-eraser F2 rule). ADR 0464 correction 2026-10-26 (DSAR-DBL).
 *
 * - `forms`: the set to test a stored id/ref field against (`forms.has(field)`).
 * - `scope`: the `user:<id>` scope form (for stores whose KEYS embed a scope —
 *   subject memory, subject knowledge).
 * - `raw`:   the bare id (for `Subject.id` / raw-`userId` fields).
 */
export function subjectKeyForms(subjectKey: string): {
  forms: ReadonlySet<string>;
  scope: string;
  raw: string;
} {
  const m = /^(user|agent):(.+)$/.exec(subjectKey);
  const raw = m ? m[2]! : subjectKey;
  // An already-scoped key (any `prefix:` shape) is its own scope form; only a
  // bare id gets `user:`-tagged.
  const scope = m || subjectKey.includes(':') ? subjectKey : `user:${subjectKey}`;
  return { forms: new Set([subjectKey, raw, scope, `user:${subjectKey}`, `user:${scope}`]), scope, raw };
}

/** A key form shorter than this is never searched for inside free text: it
 *  would match unrelated words (the EVD-11 / toolBoundary rule). */
export const MIN_MENTION_FORM_LENGTH = 4;

/**
 * The forms of a subject key that free-text redaction searches for (ADR 1169/
 * 1170 CAT-9/CAT-10/CAT-11). The ONE helper every free-text scrub uses, so the
 * erasers cannot disagree about what counts as a mention.
 *
 * Only an email-shaped form (`@`) or a tagged ref (`user:…`, any `prefix:` key)
 * at least `MIN_MENTION_FORM_LENGTH` long is looked for inside text, never a
 * BARE word: a bare id such as `dana` would match the name "Dana Scully" typed
 * by an operator about someone else, which is the substring match ADR 0582 §13
 * rules out (`csm-privacy-and-concurrency.test.ts`). A name typed by hand is
 * therefore not reached; an address or an id is. A free-text field is redacted
 * only when it MENTIONS one of these (or the row is the subject's own and the
 * owning eraser says so).
 */
export function freeTextMentionForms(forms: ReadonlySet<string>): readonly string[] {
  return [...forms].filter((f) => f.length >= MIN_MENTION_FORM_LENGTH && (f.includes('@') || f.includes(':')));
}

/** `freeTextMentionForms` for a raw subject key. */
export function subjectMentionForms(subjectKey: string): readonly string[] {
  return freeTextMentionForms(subjectKeyForms(subjectKey).forms);
}

/** A character that continues an address or id token: the email local-part and
 *  domain characters. A form must not be flanked by one, so erasing
 *  `bob@x.com` never matches inside `jimbob@x.com` or `bob@x.com.au`. */
const TOKEN_CHAR = /[a-z0-9_.%+\-]/;

/** Is `form` (lower-case) present in `lower` on a token boundary? A trailing
 *  `.` ends a sentence, not a domain, unless another token character follows. */
function containsOnBoundary(lower: string, form: string): boolean {
  for (let i = lower.indexOf(form); i !== -1; i = lower.indexOf(form, i + 1)) {
    const before = i > 0 ? lower[i - 1]! : '';
    if (before && (TOKEN_CHAR.test(before) || before === '@')) continue;
    const end = i + form.length;
    const after = lower[end] ?? '';
    if (after === '@' || (after && after !== '.' && TOKEN_CHAR.test(after))) continue;
    if (after === '.' && TOKEN_CHAR.test(lower[end + 1] ?? '')) continue;
    return true;
  }
  return false;
}

/** Does `value` (a string, or any JSON value: every string and every key in it)
 *  contain one of `mentionForms` on a token boundary? Case-insensitive, so an
 *  email typed with capitals is still found. Pass `freeTextMentionForms`. Never
 *  searched as JSON text: there a line break is a backslash and an `n`, and the
 *  `n` would read as part of an address that starts the next line. */
export function mentionsSubject(value: unknown, mentionForms: readonly string[]): boolean {
  if (value === undefined || value === null || mentionForms.length === 0) return false;
  if (typeof value === 'object') {
    return Array.isArray(value)
      ? value.some((x) => mentionsSubject(x, mentionForms))
      : Object.entries(value).some(([k, x]) => mentionsSubject(k, mentionForms) || mentionsSubject(x, mentionForms));
  }
  if (typeof value !== 'string') return false;
  const lower = value.toLowerCase();
  return mentionForms.some((f) => containsOnBoundary(lower, f.toLowerCase()));
}

/** Deep copy of `v` with every string, and every key, that mentions the subject set to `[erased]`
 *  (a second such key in one object: `[erased] 2`). Finds what `mentionsSubject` finds. */
export function redactMentioningStrings(v: unknown, mention: readonly string[]): unknown {
  if (typeof v === 'string') return mentionsSubject(v, mention) ? ERASED : v;
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => redactMentioningStrings(x, mention));
  const taken = new Set(Object.keys(v));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => {
    let key = k;
    if (mentionsSubject(k, mention)) {
      key = ERASED;
      for (let n = 2; taken.has(key); n += 1) key = `${ERASED} ${n}`;
      taken.add(key);
    }
    return [key, redactMentioningStrings(x, mention)];
  }));
}
