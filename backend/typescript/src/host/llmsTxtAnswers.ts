/**
 * Issue 6236 — "would `llms.txt` answer for this org?", a LEAF seam (no imports).
 *
 * robots.txt (publishing) advertises an `llms.txt` with a comment line. The door
 * itself belongs to the docs feature, and publishing stays docs-ignorant (ADR
 * 0392), so publishing cannot ask docs directly. The docs feature registers the
 * answer here, built from the SAME inputs its `llmsTxt` door uses, and robots
 * reads it. MEASURED on casavoga.com (backend 6021b94a4d): robots advertised
 * `/llms.txt` while the door answered 404 "No documentation site here.".
 *
 * Nothing registered (no docs feature in this build) ⇒ false: the door is a docs
 * route, so without docs it does not exist and must not be advertised.
 */

/** True when the org's `llms.txt` door would answer 200. Never throws to callers. */
export type LlmsTxtAnswers = (orgId: string) => Promise<boolean>;

let answers: LlmsTxtAnswers | null = null;

/** The docs feature registers here at boot. Registering again replaces it. */
export function registerLlmsTxtAnswers(fn: LlmsTxtAnswers): void { answers = fn; }

/** Test seam. */
export function __unregisterLlmsTxtAnswers(): void { answers = null; }

/** Would the org's `llms.txt` answer? A failed lookup reads as "no": an honest
 *  omission in robots.txt costs nothing; advertising a 404 is the bug. */
export async function llmsTxtAnswers(orgId: string): Promise<boolean> {
  if (!answers) return false;
  try { return await answers(orgId); } catch { return false; }
}
