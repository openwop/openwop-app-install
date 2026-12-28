/**
 * Expand now, contract later (ADR 1169 F6, decision 2026-12-20; ADR 1374).
 *
 * The Postgres boot runner (`applyMigrations` in
 * backend/typescript/src/storage/postgres/schema.ts) SKIPS each declared
 * contract the revision was not granted, and every step that declares it must
 * run after a skipped step (`after=pg:N`, or a contract's own `expands=pg:N`),
 * and applies every other step in order (ADR 1374). The grant is
 * `OPENWOP_PG_CONTRACT_GRANT` on the revision: unset (or `all`) applies
 * everything, as before; an integer N lets contracts at versions <= N run.
 * deploy.sh sets it from what the migration guard decided.
 *
 * > CORRECTED 2026-12-25 (ADR 1374): until then the runner STOPPED at the first
 * > ungranted contract and booted at the version below it, so nothing after a
 * > deferred contract could run and the guard refused any later migration.
 *
 * The deploy scripts must predict what that boot reaches without a database, so
 * they need the same answer the runner computes. This file is that answer for
 * the scripts. The runner reads `PG_CONTRACTS` and `PG_AFTER` in schema.ts; the
 * scripts read the `// migration-kind: contract expands=pg:N` and `after=pg:N`
 * declarations, and `adr1163-migration-lock.test.ts` (ADR 1169 F6 block) holds
 * the two equal.
 *
 * No dependencies: the deploy fixtures copy this file on its own.
 */

/** postgres MIGRATIONS → Map<version, body text>. */
export function pgEntries(src) {
  const start = src.indexOf('MIGRATIONS');
  let end = src.indexOf('LATEST_SCHEMA_VERSION', start);
  if (end < 0) end = src.length;
  const body = src.slice(start, end);
  const heads = [...body.matchAll(/^ {2}(\d+):\s*(?:async\s*)?\(/gm)];
  const out = new Map();
  heads.forEach((m, i) => out.set(Number(m[1]), body.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : body.length)));
  return out;
}

const stripComments = (code) => code
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/(^|[^:\w])\/\/[^\n]*/g, '$1')
  .replace(/(^|\s)--[^\n]*/g, '$1');

/**
 * A declared kind: `// migration-kind: expand|contract [expands=pg:N|app:N] [after=pg:N[,pg:M]]`,
 * or `kind: 'expand'` (+ `expands: 'pg:N'`). `after` (ADR 1374) lists the earlier
 * Postgres steps this one must run after; an empty list when none is declared.
 */
export function declaredKind(text) {
  const c = /migration-kind:\s*(expand|contract)\b([^\n]*)/.exec(text);
  if (c) {
    const e = /\bexpands=(pg|app):(\d+)/.exec(c[2]);
    return { kind: c[1], expands: e ? { family: e[1] === 'pg' ? 'postgres' : 'app', version: Number(e[2]) } : null, after: declaredAfter(c[2]) };
  }
  const code = stripComments(text);
  const k = /\bkind:\s*['"](expand|contract)['"]/.exec(code);
  if (k) {
    const e = /\bexpands:\s*['"](pg|app):(\d+)['"]/.exec(code);
    return { kind: k[1], expands: e ? { family: e[1] === 'pg' ? 'postgres' : 'app', version: Number(e[2]) } : null, after: [] };
  }
  return null;
}

/** `after=pg:61,pg:70` on a migration-kind line → [61, 70] (sorted, unique). */
function declaredAfter(line) {
  const m = /\bafter=([^\s]+)/.exec(line);
  if (!m) return [];
  const out = new Set();
  for (const part of m[1].split(',')) {
    const p = /^pg:(\d+)$/.exec(part.trim());
    // An unreadable part is kept as NaN so the guard refuses it, never dropped.
    out.add(p ? Number(p[1]) : NaN);
  }
  return [...out].sort((a, b) => a - b);
}

/** The declared Postgres contracts in a schema.ts source: Map<version, expands-version|null>. */
export function pgContracts(src) {
  const out = new Map();
  for (const [v, text] of pgEntries(src)) {
    const d = declaredKind(text);
    if (d?.kind === 'contract') out.set(v, d.expands?.family === 'postgres' ? d.expands.version : null);
  }
  return out;
}

/**
 * Parse a grant value. Same rules as the runner's `parseContractGrant`:
 * unset or '' or 'all' → 'all' (every contract may run, the behaviour before
 * this decision); a non-negative integer → that ceiling; anything else → 0
 * (no contract may run) with `invalid` set, because a typo must never widen it.
 */
export function parseContractGrant(raw) {
  const s = raw === undefined || raw === null ? '' : String(raw).trim();
  if (s === '' || s.toLowerCase() === 'all') return { grant: 'all' };
  if (/^\d+$/.test(s)) return { grant: Number(s) };
  return { grant: 0, invalid: s };
}

export const grantAllows = (grant, version) => grant === 'all' || version <= grant;

/** The declared `after=` dependencies in a schema.ts source: Map<version, number[]> (only non-empty). */
export function pgAfter(src) {
  const out = new Map();
  for (const [v, text] of pgEntries(src)) {
    const d = declaredKind(text);
    if (d?.after?.length) out.set(v, d.after);
  }
  return out;
}

/**
 * The steps `version` must run after (ADR 1374): its declared `after=` list,
 * plus, for a contract, the expand it completes. Mirrors `stepDeps` in schema.ts.
 */
export function stepDeps(version, contracts, after) {
  const deps = new Set(after.get(version) ?? []);
  const exp = contracts.get(version);
  if (exp !== undefined && exp !== null) deps.add(exp);
  return [...deps];
}

/**
 * What a boot does (ADR 1374): start at `from` (the database's version) with
 * `pendingFrom` (the versions at or below it that it recorded as not run yet),
 * then walk every pending version and every version above `from`, in order.
 * A declared contract the grant does not allow is skipped; so is a step any of
 * whose dependencies (`stepDeps`) is skipped. Everything else runs. Mirrors
 * `applyMigrations`.
 *
 *   reached   the version the database records afterwards: the highest step
 *             that has run (`from` when nothing new runs)
 *   pending   every step at or below `latest` that has not run, ascending
 *   deferred  the first contract skipped for want of a grant, or null (kept
 *             for callers written before ADR 1374)
 */
export function pgReached(src, grant, from = 0, pendingFrom = []) {
  const versions = [...pgEntries(src).keys()];
  const latest = versions.length ? Math.max(...versions) : 0;
  const contracts = pgContracts(src);
  const after = pgAfter(src);
  const pending = new Set(pendingFrom.filter((v) => v <= latest));
  const todo = [...new Set([...pending, ...versions.filter((v) => v > from)])].sort((a, b) => a - b);
  let reached = from;
  let deferred = null;
  for (const v of todo) {
    const notGranted = contracts.has(v) && !grantAllows(grant, v);
    const waits = stepDeps(v, contracts, after).some((d) => pending.has(d));
    if (notGranted || waits) {
      pending.add(v);
      if (notGranted && deferred === null) deferred = v;
      continue;
    }
    pending.delete(v);
    if (v > reached) reached = v;
  }
  return { reached, deferred, pending: [...pending].sort((a, b) => a - b), latest };
}

/**
 * The SQL objects a migration names (ADR 1374): the tables and indexes its
 * statements create, alter, drop, write or reference, lower-cased, with quotes
 * and a `public.` prefix removed.
 *
 * ALLOWLIST at both levels, fail closed (reviews of #7756). Returns null, "may
 * touch anything", unless BOTH hold:
 *
 * 1. The JavaScript is nothing but `<client>.query(<one plain string literal>)`
 *    calls, plus code that never touches the client. The body is tokenized ONCE:
 *    string, template and regex literals are recognised before comments, so a
 *    `/*` or `//` inside a literal never hides code. Null when a `.query(`
 *    argument is not one plain literal (a variable, a call, a concatenation, a
 *    `${…}`), a literal is joined with `+`, the client is used for anything but
 *    `.query(` (aliased, destructured, handed to a helper), another receiver
 *    calls `.query(`, a literal or comment is unterminated, or there is no query.
 *    Also null: any template literal holding `${…}` anywhere in the body (the
 *    code in the braces would be out of sight), a tagged template, any call
 *    outside a fixed set (`console.*`, `Error`, `String`, a regex `.test`), a
 *    call through `)(` or `](`, an optional call `?.(`, an arrow or function in
 *    the body, a free identifier other than the client, a catch binding and a
 *    few globals (a module-scope name may be a helper, a thenable or a getter),
 *    an `await` on anything but the client's query, and a `new` of anything but
 *    an Error.
 *
 * 2. Every SQL statement in those literals (split on `;` outside quotes,
 *    dollar quotes and SQL comments) has a verb this reader fully understands:
 *      - `SET LOCAL lock_timeout | statement_timeout = | TO value` (search_path
 *        or any other setting is null: it changes what later names mean);
 *      - `CREATE [UNLOGGED] TABLE [IF NOT EXISTS] t ( columns and constraints )`,
 *        with no LIKE, INHERITS, PARTITION, AS or anything after the `)`
 *        (REFERENCES targets are collected);
 *      - `CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] [name] ON [ONLY] t
 *        [USING method] ( … ) [INCLUDE ( … )] [WHERE …]`;
 *      - `ALTER TABLE [IF EXISTS] [ONLY] t` with only `ADD COLUMN`, `DROP COLUMN`
 *        and `ALTER COLUMN` actions (no CASCADE);
 *      - `DROP TABLE [IF EXISTS] names` (no CASCADE), and `DROP INDEX` only of an
 *        index this step created with `CREATE INDEX name ON t` (not IF NOT
 *        EXISTS), so its table is known;
 *      - `UPDATE [ONLY] t [alias] SET …`, `INSERT INTO t [(…)] VALUES …`,
 *        `DELETE FROM [ONLY] t [alias] …`, each with one table: no FROM, USING,
 *        JOIN, SELECT or WITH.
 *    Anything else is null: TRUNCATE, COMMENT, SELECT, DO, CALL, GRANT, CREATE
 *    VIEW / FUNCTION / TRIGGER / SEQUENCE, ALTER … RENAME / ADD CONSTRAINT, and
 *    `EXECUTE`. Inside any accepted statement (outside SET LOCAL):
 *      - every SQL call must be to a listed side-effect-free built-in (`now`,
 *        `lower`, `coalesce`, `gen_random_uuid`, …) or a type modifier
 *        (`numeric(10, 2)`); a user function or a schema-qualified call may touch
 *        any table, in a DEFAULT, SET, VALUES, USING, GENERATED or index
 *        expression alike;
 *      - every `::` cast must be to a plain data type (a cast to a user type runs
 *        its cast function; `'t'::regclass` names an object);
 *      - a string is a plain value only, never inside a call's parentheses
 *        (`setval('t_seq', 1)`, `nextval(…)`);
 *      - no `&` (`U&"\0077ebhooks"` spells a table name this reader cannot read);
 *      - every column type is a built-in (a domain, a user type or a table's row
 *        type names another object), and every index access method and operator
 *        class is a built-in;
 *      - only built-in comparison and arithmetic operators (`=`, `<>`, `+`, `||`,
 *        …), lexed as Postgres lexes them; any other operator may be user-defined.
 *
 * Names are compared bare: the schema is dropped (search_path decides whether
 * `app.t` is `t`), case is folded, and a name is cut to Postgres's 63 bytes.
 * Every one of those can only over-match.
 *
 * What it still cannot see is what the CATALOG adds to a named table at run
 * time: a trigger or rule on it, a column default or CHECK already on it that
 * calls a function, a foreign key's referential action, inheritance children
 * or partitions of it, a DML target that is really a view, and a built-in
 * operator name (`=`) overloaded for a user-defined type (ADR 1374 §3, the
 * residual risk). The corpus defines one trigger (pg 56, on host_ext_kv, which
 * writes only host_ext_kv) and no rule, view, inheritance or partition.
 */
export function touchedObjects(text) {
  const js = tokenizeJs(text);
  if (!js) return null;
  let { bare } = js;
  const { literals } = js;
  // Exactly one plain parameter: a second one (another connection) or a
  // destructured one is a way to run SQL this reader does not follow.
  const head = /^\s*\d+\s*:\s*(?:async\s*)?\(\s*([^)]*)\)\s*=>/.exec(bare);
  if (head && !/^[A-Za-z_$][\w$]*\s*(?::\s*[A-Za-z_$][\w$.]*\s*)?$/.test(head[1])) return null;
  const param = head ? head[1].split(':')[0].trim() : 'client';
  const from = head ? head[0].length : 0; // the declaration is not a use of the client
  if (head) {
    // The step is the arrow's block, and only that: text after its closing brace
    // (the next entry, or the end of the MIGRATIONS table for the last step) is
    // not part of it. Literals are blanked in `bare`, so braces match exactly.
    const open = /^\s*\{/.exec(bare.slice(from));
    if (!open) return null;
    let depth = 0;
    let end = -1;
    for (let i = from + open[0].length - 1; i < bare.length; i++) {
      if (bare[i] === '{') depth++;
      else if (bare[i] === '}' && --depth === 0) { end = i + 1; break; }
    }
    if (end < 0) return null;
    if (!/^\s*,?\s*$/.test(bare.slice(end).split('\n')[0])) return null; // more code on the closing line
    bare = bare.slice(0, end);
    while (literals.length && literals[literals.length - 1].start >= end) literals.pop();
  }
  // A literal concatenated with `+`: a statement assembled at run time.
  if (/(['"`])\s*\+|\+\s*(['"`])/.test(bare)) return null;
  // A template literal with `${…}` ANYWHERE: the tokenizer folds the code inside
  // the braces into the literal, so a query in there would be out of sight.
  if (literals.some((l) => l.quote === '`' && l.raw.includes('${'))) return null;
  // A tagged template (`helper\`…\``) is a call the call check below cannot see.
  if (/[\w$)\]]\s*``/.test(bare)) return null;
  const esc = param.replace(/\$/g, '\\$');
  const sql = [];
  for (const u of bare.matchAll(new RegExp(String.raw`(?<![\w$.])${esc}(?![\w$])`, 'g'))) {
    if (u.index < from) continue;
    const after = bare.slice(u.index + param.length);
    const q = /^\s*\.\s*query\s*(?:<[^>()]*>)?\s*\(\s*/.exec(after);
    if (!q) return null; // the client goes somewhere this reader cannot follow
    const at = u.index + param.length + q[0].length;
    const lit = literals.find((l) => l.start === at);
    if (!lit || lit.quote === '/') return null; // first argument is not a string literal
    if (!/^\s*[,)]/.test(bare.slice(lit.end))) return null;
    if (lit.quote === '`' && lit.raw.includes('${')) return null;
    if (lit.text === null) return null; // an escape this reader does not decode
    sql.push(lit.text);
  }
  // Any other `.query(` (another client, `this.db`) is equally out of sight.
  if ([...bare.matchAll(/\.\s*query\s*(?:<[^>()]*>)?\s*\(/g)].length !== sql.length) return null;
  if (!sql.length) return null;
  // Every call is one this reader knows runs no SQL: a function defined
  // elsewhere may reach a pool or a client of its own.
  const body = bare.slice(from);
  for (const c of body.matchAll(/(?<![\w$])(\.?\s*[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g)) {
    const chain = c[1].replace(/\s+/g, '');
    if (chain === `${param}.query` || SAFE_CALLS.has(chain)) continue;
    if (chain === '.test' && body.slice(0, c.index).endsWith('//')) continue; // a regex literal's .test(
    return null;
  }
  // Calls the name check above cannot see: `(helper)(client)`, `fns[0](client)`,
  // an IIFE, an optional call `f?.(…)`, or a function defined in the body.
  if (/[)\]]\s*\(/.test(body) || /\?\./.test(body) || /=>/.test(body)) return null;
  // Every free identifier is the client, a catch binding, or a fixed global: a
  // name from module scope may be a helper, a pool, a thenable or a getter.
  const catchNames = new Set([...body.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g)].map((m) => m[1]));
  for (const m of body.matchAll(/[A-Za-z_$][\w$]*/g)) {
    if (/[\w$]/.test(body[m.index - 1] ?? '')) continue; // inside a longer token
    if (/\.\s*$/.test(body.slice(0, m.index))) continue; // a property name
    const id = m[0];
    if (id === param || catchNames.has(id) || FREE_NAMES.has(id)) continue;
    return null;
  }
  // `await` only on the client's query (a thenable's `then` is a call), and `new`
  // only for an Error (a constructor is a call).
  for (const m of body.matchAll(/\bawait\b/g)) {
    if (!new RegExp(String.raw`^\s*${esc}\s*\.\s*query\b`).test(body.slice(m.index + 5))) return null;
  }
  for (const m of body.matchAll(/\bnew\b/g)) {
    if (!/^\s*(?:Error|TypeError)\s*\(/.test(body.slice(m.index + 3))) return null;
  }
  const out = new Set();
  const ctx = { indexTable: new Map() };
  for (const literal of sql) {
    const statements = splitSql(literal);
    if (!statements) return null;
    for (const toks of statements) {
      if (!readStatement(toks, out, ctx)) return null;
    }
  }
  return out.size ? out : null;
}

// Free identifiers a migration body may use besides the client and a catch
// binding: keywords and the globals the calls below need.
const FREE_NAMES = new Set(['await', 'if', 'else', 'try', 'catch', 'finally', 'throw', 'return', 'new', 'typeof', 'instanceof',
  'true', 'false', 'null', 'undefined', 'console', 'Error', 'TypeError', 'String', 'Number']);
// Calls a migration body may make besides `<client>.query(`: control flow and
// logging, none of which can run SQL.
const SAFE_CALLS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'await', 'Error', 'TypeError', 'String', 'Number',
  'console.warn', 'console.log', 'console.info', 'console.error', 'console.debug']);

const JS_ESCAPES = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', '`': '`', $: '$', '\n': '' };

/** One pass over the JS: literals first, then comments, so neither hides the other. */
function tokenizeJs(src) {
  const literals = [];
  let bare = '';
  let i = 0;
  const prevSignificant = () => {
    const m = /(\S)\s*$/.exec(bare);
    if (!m) return '';
    // A word after `.` is a property name, never a keyword: `console.in / x`
    // is division, so it must not open a "regex" that hides the code after it.
    const w = /(\.\s*)?([A-Za-z_$][\w$]*)\s*$/.exec(bare);
    return w ? (w[1] ? '.property' : w[2]) : m[1];
  };
  while (i < src.length) {
    const ch = src[i];
    const nx = src[i + 1];
    if (ch === '/' && nx === '/') {
      // JS ends a line comment at any line terminator, not only `\n`.
      const m = /[\n\r\u2028\u2029]/.exec(src.slice(i));
      i = m ? i + m.index : src.length;
      continue;
    }
    if (ch === '/' && nx === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) return null; // unterminated comment
      bare += ' ';
      i = end + 2;
      continue;
    }
    const p = ch === '/' ? prevSignificant() : '';
    // `of`, `await` and `yield` can be plain names (a catch binding, a sloppy-mode
    // variable), so a `/` after one is a regex or a division depending on context
    // this reader does not track. Unreadable.
    if (ch === '/' && /^(?:of|await|yield)$/.test(p)) return null;
    const isRegex = ch === '/' && (p === '' || /^[(,=:[!&|?{};+\-*%<>~^]$/.test(p) || /^(?:return|typeof|instanceof|case|do|else|in|new|delete|void|throw)$/.test(p));
    // Division is an ALLOWLIST too: only after a non-keyword name, a property, a
    // number, a closing quote or `]`. Any other `/` (after `...`, `)`, a regex, …)
    // is a place this reader could guess wrong, so the step is unreadable.
    const isDivision = ch === '/' && !isRegex && (p === '.property' || /^[A-Za-z_$][\w$]*$/.test(p) || /^[0-9\]'"`]$/.test(p));
    if (ch === '/' && !isRegex && !isDivision) return null;
    // TypeScript: `x! / y` is a non-null assertion, then division. A `!` right
    // after a name, `)` or `]` is that postfix form, so the `/` is ambiguous here.
    if (ch === '/' && p === '!' && /[\w$)\]](?:\s*!)+\s*$/.test(bare)) return null;
    // After `}` (an object literal) or `++`/`--`, JS reads `/` as division, so a
    // "regex" there may hide a `client.query(` this reader would never see.
    if (isRegex && (p === '}' || p === '+' || p === '-')) return null;
    // After `)`, JS reads `/` as division, unless the `)` closes an `if`/`while`/
    // `for`/`with` header: then it opens a regex, and a quote inside it would
    // start a phantom string here that swallows real code. Unreadable either way.
    if (ch === '/' && p === ')') return null;
    // TypeScript: `>` can close a type argument list (`x as Array<number> / y`), and
    // then `/` is division. Unreadable, like `)`.
    if (ch === '/' && p === '>') return null;
    if (ch === '`' || ch === "'" || ch === '"' || isRegex) {
      let j = i + 1;
      let raw = '';
      let text = '';
      let inClass = false;
      for (; j < src.length; j++) {
        const c = src[j];
        if (c === '\\') {
          const e = src[j + 1] ?? '';
          raw += c + e;
          if (isRegex) { text += c + e; } else if (e in JS_ESCAPES) { if (text !== null) text += JS_ESCAPES[e]; } else { text = null; }
          j++;
          continue;
        }
        if (isRegex) {
          if (c === '\n') return null;
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) break;
        } else {
          if (c === ch) break;
          if (ch !== '`' && c === '\n') return null; // unterminated string
        }
        raw += c;
        if (text !== null) text += c;
      }
      if (j >= src.length) return null; // unterminated literal
      const quote = isRegex ? '/' : ch;
      literals.push({ start: bare.length, end: bare.length + 2, quote, raw, text });
      bare += quote === '/' ? '//' : `${ch}${ch}`;
      i = j + 1;
      if (isRegex) while (/[a-z]/i.test(src[i] ?? '')) i++; // flags
      if (isRegex && /query/i.test(raw)) return null; // a "regex" naming a query (`.query(`, `['query'](`) is a mis-read
      // A misread "regex" hides code; code needs a `;`, a quote or a call. A real
      // pattern rarely does, so any of them makes the step unreadable.
      if (isRegex && /[;'"`(,=]/.test(raw)) return null;
      continue;
    }
    // Every name check here is ASCII; JS also takes `π` or `ƒ` as a name. Code
    // (not a string, regex or comment) holding any non-ASCII character is unreadable.
    if (ch.charCodeAt(0) > 0x7f) return null;
    bare += ch;
    i++;
  }
  return { bare, literals };
}

/**
 * Split one SQL literal into statements of tokens: { t: 'word' | 'ident' |
 * 'string' | 'num' | 'punct', v }. Quote-, dollar-quote- and comment-aware.
 * Null on anything unterminated or a dollar-quoted body (DO, function bodies).
 */
function splitSql(s) {
  const statements = [];
  let cur = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    // Postgres whitespace is ASCII; a U+00A0 is part of a name to it, so leave it
    // to the non-ASCII refusal below. A `--` comment ends at `\n` or `\r`.
    if (/[ \t\n\r\f\v]/.test(c)) { i++; continue; }
    if (c === '-' && s[i + 1] === '-') { const m = /[\n\r]/.exec(s.slice(i)); i = m ? i + m.index : s.length; continue; }
    if (c === '/' && s[i + 1] === '*') {
      let depth = 1; let j = i + 2;
      while (j < s.length && depth) {
        if (s[j] === '/' && s[j + 1] === '*') { depth++; j += 2; } else if (s[j] === '*' && s[j + 1] === '/') { depth--; j += 2; } else j++;
      }
      if (depth) return null;
      i = j;
      continue;
    }
    if (c === '$' && /^\$[A-Za-z_]?\w*\$/.test(s.slice(i))) return null; // a dollar-quoted body
    if (c === "'" || ((c === 'E' || c === 'e') && s[i + 1] === "'")) {
      let j = i + (c === "'" ? 1 : 2);
      let v = '';
      for (;;) {
        if (j >= s.length) return null;
        if (s[j] === '\\' && c !== "'") { v += s[j + 1] ?? ''; j += 2; continue; }
        if (s[j] === "'") { if (s[j + 1] === "'") { v += "'"; j += 2; continue; } break; }
        v += s[j++];
      }
      cur.push({ t: 'string', v });
      i = j + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1; let v = '';
      for (;;) {
        if (j >= s.length) return null;
        if (s[j] === '"') { if (s[j + 1] === '"') { v += '"'; j += 2; continue; } break; }
        v += s[j++];
      }
      cur.push({ t: 'ident', v: v.toLowerCase() });
      i = j + 1;
      continue;
    }
    if (c === ';') { if (cur.length) statements.push(cur); cur = []; i++; continue; }
    // `U&"\0077ebhooks"` names a table this reader would read as `u`; no
    // statement it accepts needs `&`, so any `&` is unreadable.
    if (c === '&') return null;
    const w = /^[A-Za-z_][\w$]*/.exec(s.slice(i));
    if (w) { cur.push({ t: 'word', v: w[0].toLowerCase() }); i += w[0].length; continue; }
    const n = /^\d+(?:\.\d+)?/.exec(s.slice(i));
    if (n) { cur.push({ t: 'num', v: n[0] }); i += n[0].length; continue; }
    if (c === ':' && s[i + 1] === ':') { cur.push({ t: 'punct', v: '::' }); i += 2; continue; }
    // Operators, lexed the way Postgres does: a run of operator characters, less
    // a trailing +/- unless the run holds one of ~!@#%^&|`?. Only built-in
    // comparison and arithmetic operators are accepted: a user-defined operator
    // runs a function this reader cannot see.
    if (/[+\-*/<>=~!@#%^&|`?]/.test(c)) {
      let run = /^[+\-*/<>=~!@#%^&|`?]+/.exec(s.slice(i))[0];
      const cut = run.search(/--|\/\*/); // a comment starts inside the run
      if (cut > 0) run = run.slice(0, cut);
      if (run.length > 1 && !/[~!@#%^&|`?]/.test(run)) run = run.replace(/[+-]+$/, '') || run[0];
      if (!SQL_OPERATORS.has(run)) return null;
      cur.push({ t: 'punct', v: run });
      i += run.length;
      continue;
    }
    // Postgres takes `é` in an unquoted name (`é()`, `wébhooks`); this lexer's words
    // are ASCII, so any non-ASCII outside a string or quoted name is unreadable.
    if (c.charCodeAt(0) > 0x7f) return null;
    cur.push({ t: 'punct', v: c });
    i++;
  }
  if (cur.length) statements.push(cur);
  return statements;
}

// The operators a statement may use: built-in comparison and arithmetic.
const SQL_OPERATORS = new Set(['=', '<', '>', '<=', '>=', '<>', '!=', '+', '-', '*', '/', '%', '||']);
// Words after which `(` opens a list or a clause, not a function call.
const NON_CALL = new Set(['in', 'key', 'unique', 'check', 'references', 'default', 'on', 'using', 'include', 'where', 'and', 'or', 'not', 'values', 'is', 'set', 'with', 'conflict', 'returning', 'null', 'then', 'else', 'when', 'by', 'storage', 'table', 'index', 'as']);
// Built-in, side-effect-free functions a statement may call. A call to anything
// else (a user function, a schema-qualified name) may touch any table, so the
// statement is unreadable. Keep it to built-ins; never widen it to make a step read.
const SAFE_SQL_FUNCS = new Set(['now', 'lower', 'upper', 'coalesce', 'nullif', 'length', 'gen_random_uuid', 'greatest', 'least', 'abs']);
// Types that take a modifier in parentheses (`numeric(10, 2)`, `varchar(20)`).
const MODIFIER_TYPES = new Set(['numeric', 'decimal', 'varchar', 'char', 'character', 'varying', 'timestamp', 'timestamptz', 'time', 'interval', 'bit', 'varbit']);
// Types a value may be cast to: a value, never an object reference.
/** Keywords a string may follow: fully reserved words (plus `between` and `values`, which cannot name a type), so none can be read as a type name. NOT `like`/`ilike`/`similar`/`is` (type_func_name keywords) nor `escape` (unreserved): each may name a domain. */
const STRING_KEYWORDS = new Set(['default', 'then', 'else', 'when', 'and', 'or', 'not', 'as', 'case', 'from', 'on', 'using', 'with', 'where', 'select', 'any', 'all', 'some', 'distinct', 'returning', 'array', 'check', 'in', 'to', 'between', 'values']);
const CAST_TYPES = new Set(['text', 'varchar', 'char', 'character', 'jsonb', 'json', 'int', 'int2', 'int4', 'int8', 'integer', 'smallint', 'bigint', 'boolean', 'bool', 'timestamptz', 'timestamp', 'date', 'time', 'interval', 'numeric', 'decimal', 'real', 'double', 'uuid', 'bytea']);
/**
 * Every call is a listed built-in (or a type modifier), every cast is to a plain
 * data type, and strings are plain values: never in a call's parentheses.
 */
function stringsArePlain(toks) {
  const stack = [];
  for (let k = 0; k < toks.length; k++) {
    const tk = toks[k];
    if (tk.t === 'punct' && tk.v === '(') {
      const prev = toks[k - 1];
      let call = !!prev && (prev.t === 'ident' || (prev.t === 'word' && !NON_CALL.has(prev.v)));
      if (call) {
        // `TABLE t (`, `ON t (`, `REFERENCES s.t (`, `INTO t (`, `USING btree (`:
        // the word is a relation or method name, and the parenthesis a column list.
        let b = k - 2;
        if (toks[b]?.t === 'punct' && toks[b].v === '.') b -= 2;
        if (isWord(toks[b], 'table', 'exists', 'on', 'only', 'references', 'into')) call = false;
        // `USING btree (` only in CREATE INDEX: elsewhere (`ALTER COLUMN … USING f(`)
        // USING introduces an expression, and the word before `(` is a function.
        if (isWord(toks[b], 'using') && isWord(toks[0], 'create') && toks.some((x) => isWord(x, 'index'))) call = false;
      }
      if (call) {
        // A schema-qualified call (`s.f(`) is never a built-in on this list.
        if (toks[k - 2]?.t === 'punct' && toks[k - 2].v === '.') return false;
        const fn = prev.v;
        const modifier = prev.t === 'word' && MODIFIER_TYPES.has(fn);
        if (!SAFE_SQL_FUNCS.has(fn) && !modifier) return false;
      }
      stack.push(call);
      continue;
    }
    if (tk.t === 'punct' && tk.v === ')') { stack.pop(); continue; }
    if (tk.t === 'punct' && tk.v === '::') {
      // Any cast, of any value: a cast to a user type runs its cast function.
      const ty = toks[k + 1];
      if (!ty || ty.t !== 'word' || !CAST_TYPES.has(ty.v)) return false;
      if (toks[k + 2]?.t === 'punct' && toks[k + 2].v === '.') return false; // `::text.mydom`: a schema named like a type
      continue;
    }
    if (tk.t !== 'string') continue;
    if (stack.some(Boolean)) return false;
    // A typed literal `T 'x'` runs T's input function, and a domain's CHECK (a
    // domain's CHECK may call any function: `mydom 'x'` emptied webhooks on PG 15).
    // So a word right before a string is a built-in type or a keyword the grammar
    // binds there, never a name; a quoted name or `s.t 'x'` is never plain.
    const before = toks[k - 1];
    if (before && before.t === 'ident') return false;
    if (toks[k - 2]?.t === 'punct' && toks[k - 2].v === '.') return false; // `evil.text 'x'`
    if (before && before.t === 'word' && !STRING_KEYWORDS.has(before.v) && !CAST_TYPES.has(before.v)
      && !(before.v === 'precision' && isWord(toks[k - 2], 'double'))
      && !(before.v === 'varying' && isWord(toks[k - 2], 'character'))
      && !(before.v === 'zone' && isWord(toks[k - 2], 'time'))) return false;
  }
  return true;
}

function nameAt(toks, k) {
  const a = toks[k];
  if (!a || (a.t !== 'word' && a.t !== 'ident')) return null;
  let name = a.v;
  let used = 1;
  if (toks[k + 1]?.t === 'punct' && toks[k + 1].v === '.') {
    const b = toks[k + 2];
    if (!b || (b.t !== 'word' && b.t !== 'ident')) return null;
    // The schema is dropped, not kept: which schema an unqualified name resolves
    // to depends on the role's search_path, so `app.t` and `t` may be one table.
    // Comparing bare names can only over-match.
    name = b.v;
    used = 3;
  }
  // Postgres truncates an identifier to 63 bytes, so a longer spelling names the
  // same table as its first 63 bytes. A non-ASCII name is unreadable rather than
  // truncated by bytes here.
  if (/[^\x00-\x7f]/.test(name)) return null;
  return { name: name.slice(0, 63), used };
}

/** The tokens inside the paren group opening at k, and the index after its `)`. */
function group(toks, k) {
  if (toks[k]?.t !== 'punct' || toks[k].v !== '(') return null;
  let depth = 0;
  for (let j = k; j < toks.length; j++) {
    if (toks[j].t !== 'punct') continue;
    if (toks[j].v === '(') depth++;
    else if (toks[j].v === ')' && --depth === 0) return { inner: toks.slice(k + 1, j), next: j + 1 };
  }
  return null;
}

/** Split tokens on top-level commas. */
function topLevel(toks) {
  const parts = [[]];
  let depth = 0;
  for (const tk of toks) {
    if (tk.t === 'punct' && tk.v === '(') depth++;
    if (tk.t === 'punct' && tk.v === ')') depth--;
    if (tk.t === 'punct' && tk.v === ',' && depth === 0) { parts.push([]); continue; }
    parts[parts.length - 1].push(tk);
  }
  return parts;
}

const isWord = (tk, ...vs) => !!tk && tk.t === 'word' && vs.includes(tk.v);
const hasWord = (toks, set) => toks.some((tk) => tk.t === 'word' && set.has(tk.v));

/** Read one statement into `out`. False when its verb or shape is not on the allowlist. */
// The settings a step may SET LOCAL: the corpus uses lock_timeout only.
const SET_LOCAL_OK = ['lock_timeout', 'statement_timeout'];
// Column types a step may use: built-ins. A user type, a domain (its CHECK may
// call any function) or a table's row type (`c webhooks`) names another object.
const BUILTIN_TYPES = new Set(['text', 'varchar', 'char', 'character', 'integer', 'int', 'int2', 'int4', 'int8', 'bigint', 'smallint',
  'boolean', 'bool', 'timestamptz', 'timestamp', 'date', 'time', 'interval', 'numeric', 'decimal', 'real', 'double', 'uuid', 'bytea',
  'jsonb', 'json', 'serial', 'bigserial', 'smallserial', 'inet', 'cidr']);
// Index access methods and operator classes a step may use: built-ins only (a
// user method or operator class runs its own support functions).
const INDEX_METHODS = ['btree', 'hash', 'gin', 'gist', 'brin'];
const INDEX_OPCLASSES = new Set(['text_pattern_ops', 'varchar_pattern_ops', 'jsonb_ops', 'jsonb_path_ops']);
const builtinTypeAt = (toks, k) => toks[k]?.t === 'word' && BUILTIN_TYPES.has(toks[k].v) && !(toks[k + 1]?.t === 'punct' && toks[k + 1].v === '.');

/** One index element: `col | (expr) | f(…)` [COLLATE c] [opclass] [ASC|DESC] [NULLS FIRST|LAST]. */
function indexElementOk(el) {
  let q = 0;
  if (el[0]?.t === 'punct' && el[0].v === '(') { const g = group(el, 0); if (!g) return false; q = g.next; }
  else if ((el[0]?.t === 'word' || el[0]?.t === 'ident') && el[1]?.t === 'punct' && el[1].v === '(') { const g = group(el, 1); if (!g) return false; q = g.next; }
  else if (el[0]?.t === 'word' || el[0]?.t === 'ident') q = 1;
  else return false;
  for (; q < el.length; q++) {
    const tk = el[q];
    if (isWord(tk, 'collate')) { q++; continue; }
    if (isWord(tk, 'asc', 'desc', 'nulls', 'first', 'last')) continue;
    if (tk.t === 'word' && INDEX_OPCLASSES.has(tk.v)) continue;
    return false; // an operator class, or anything else, not on the list
  }
  return true;
}

function readStatement(toks, out, ctx = { indexTable: new Map() }) {
  let k = 0;
  const skip = (...seq) => { if (seq.every((v, n) => isWord(toks[k + n], v))) { k += seq.length; return true; } return false; };
  const take = () => { const n = nameAt(toks, k); if (!n) return null; k += n.used; return n.name; };
  const v0 = toks[0]?.v;
  if (toks[0]?.t !== 'word') return false;

  if (v0 === 'set') {
    // SET LOCAL <timeout> = value | TO value, and only a timeout: search_path
    // re-points every later unqualified name, and role / session settings change
    // what the statements can reach. Strings are values here.
    return isWord(toks[1], 'local') && isWord(toks[2], ...SET_LOCAL_OK) && (isWord(toks[3], 'to') || (toks[3]?.t === 'punct' && toks[3].v === '=')) && toks.length > 4;
  }
  if (!stringsArePlain(toks)) return false;

  if (v0 === 'create') {
    k = 1;
    const unique = skip('unique');
    if (!unique) skip('unlogged');
    if (!unique && skip('table')) {
      skip('if', 'not', 'exists');
      const t = take();
      if (!t) return false;
      const g = group(toks, k);
      if (!g || g.next !== toks.length) return false; // AS / PARTITION OF / INHERITS / WITH …
      const refs = [];
      for (const part of topLevel(g.inner)) {
        if (!part.length) return false;
        // A column (`name type …`) or a table constraint we can read.
        let p = 0;
        if (isWord(part[0], 'constraint')) { if (!nameAt(part, 1)) return false; refs.push(nameAt(part, 1).name); p = 1 + nameAt(part, 1).used; }
        const lead = part[p];
        if (isWord(lead, 'like', 'exclude')) return false;
        // A column definition: `name type …`, and the type is a built-in.
        if (p === 0 && !isWord(lead, 'primary', 'unique', 'check', 'foreign') && !builtinTypeAt(part, 1)) return false;
        for (let q = p; q < part.length; q++) {
          const tk = part[q];
          if (tk.t === 'word' && ['select', 'from', 'like', 'inherits', 'partition', 'execute', 'using', 'join', 'with', 'as'].includes(tk.v) && !(tk.v === 'as' && isWord(part[q - 1], 'generated', 'always'))) return false;
          if (isWord(tk, 'references')) { const r = nameAt(part, q + 1); if (!r) return false; refs.push(r.name); }
        }
      }
      out.add(t);
      for (const r of refs) out.add(r);
      return true;
    }
    if (!skip('index')) return false;
    skip('concurrently');
    // With IF NOT EXISTS an existing index of the same name (on another table)
    // makes this a no-op, so the name is not proof of which table it indexes.
    const ifNotExists = skip('if', 'not', 'exists');
    let idx = null;
    if (!isWord(toks[k], 'on')) { idx = take(); if (!idx) return false; }
    if (!skip('on')) return false;
    skip('only');
    // `ON app.foo` puts the index in `app`; a later unqualified DROP INDEX resolves
    // through search_path and may drop another schema's index of that name.
    const qualified = toks[k + 1]?.t === 'punct' && toks[k + 1].v === '.';
    const t = take();
    if (!t) return false;
    if (skip('using')) { if (!isWord(toks[k], ...INDEX_METHODS)) return false; k++; }
    const g = group(toks, k);
    if (!g) return false;
    if (!topLevel(g.inner).every(indexElementOk)) return false;
    k = g.next;
    if (isWord(toks[k], 'include')) { const inc = group(toks, k + 1); if (!inc) return false; k = inc.next; }
    const tail = toks.slice(k);
    if (tail.length && !isWord(tail[0], 'where')) return false;
    const IDX_FOREIGN = new Set(['select', 'from', 'using', 'join', 'with', 'execute', 'lateral']);
    if (hasWord(g.inner, IDX_FOREIGN) || hasWord(tail, IDX_FOREIGN)) return false;
    if (idx) { out.add(idx); if (!ifNotExists && !qualified) ctx.indexTable.set(idx, t); }
    out.add(t);
    return true;
  }

  if (v0 === 'alter') {
    k = 1;
    if (!skip('table')) return false;
    skip('if', 'exists');
    skip('only');
    const t = take();
    if (!t) return false;
    const actions = topLevel(toks.slice(k));
    const refs = [];
    for (const a of actions) {
      if (!(isWord(a[0], 'add', 'drop', 'alter') && isWord(a[1], 'column'))) return false;
      // The column's type, where the action sets one, is a built-in.
      if (isWord(a[0], 'add')) {
        const c = isWord(a[2], 'if') && isWord(a[3], 'not') && isWord(a[4], 'exists') ? 5 : 2;
        if (!builtinTypeAt(a, c + 1)) return false;
      }
      if (isWord(a[0], 'alter')) {
        if (isWord(a[3], 'type') && !builtinTypeAt(a, 4)) return false;
        if (isWord(a[3], 'set') && isWord(a[4], 'data') && isWord(a[5], 'type') && !builtinTypeAt(a, 6)) return false;
      }
      for (let q = 2; q < a.length; q++) {
        const tk = a[q];
        if (tk.t === 'word' && ['select', 'from', 'join', 'with', 'execute', 'rename', 'lateral'].includes(tk.v)) return false;
        // `DROP COLUMN … CASCADE` drops dependents nobody named; `ON DELETE CASCADE` is a referential action.
        if (isWord(tk, 'cascade') && !isWord(a[q - 1], 'delete', 'update')) return false;
        if (isWord(tk, 'references')) { const r = nameAt(a, q + 1); if (!r) return false; refs.push(r.name); }
      }
    }
    out.add(t);
    for (const r of refs) out.add(r);
    return true;
  }

  if (v0 === 'drop') {
    k = 1;
    const index = !isWord(toks[k], 'table') && isWord(toks[k], 'index');
    if (!skip('table') && !skip('index')) return false;
    skip('concurrently');
    skip('if', 'exists');
    const names = topLevel(toks.slice(k));
    const got = [];
    for (const part of names) {
      const n = nameAt(part, 0);
      if (!n) return false;
      const rest = part.slice(n.used);
      if (rest.length > 1 || (rest.length === 1 && !isWord(rest[0], 'restrict'))) return false; // CASCADE or anything else
      got.push(n.name);
      // An index name does not say its table, and the table is what a contract
      // names. Readable only when this step's own CREATE INDEX … ON t made it.
      if (index) {
        if (n.used !== 1) return false; // `DROP INDEX s.i` may not be the index this step made
        const t = ctx.indexTable.get(n.name);
        if (!t) return false;
        got.push(t);
      }
    }
    for (const n of got) out.add(n);
    return true;
  }

  const DML_FOREIGN = new Set(['select', 'from', 'using', 'join', 'with', 'execute', 'lateral', 'table']);
  if (v0 === 'update') {
    k = 1;
    skip('only');
    const t = take();
    if (!t) return false;
    if (skip('as')) { if (toks[k]?.t !== 'word') return false; k++; } else if (toks[k]?.t === 'word' && toks[k].v !== 'set') k++;
    if (!isWord(toks[k], 'set')) return false;
    if (hasWord(toks.slice(k), DML_FOREIGN)) return false;
    out.add(t);
    return true;
  }
  if (v0 === 'delete') {
    k = 1;
    if (!skip('from')) return false;
    skip('only');
    const t = take();
    if (!t) return false;
    if (hasWord(toks.slice(k), DML_FOREIGN)) return false;
    out.add(t);
    return true;
  }
  if (v0 === 'insert') {
    k = 1;
    if (!skip('into')) return false;
    const t = take();
    if (!t) return false;
    if (skip('as')) k++;
    const cols = group(toks, k);
    if (cols) k = cols.next;
    if (!isWord(toks[k], 'values') && !(isWord(toks[k], 'default') && isWord(toks[k + 1], 'values'))) return false;
    if (hasWord(toks.slice(k), DML_FOREIGN)) return false;
    out.add(t);
    return true;
  }
  return false;
}
