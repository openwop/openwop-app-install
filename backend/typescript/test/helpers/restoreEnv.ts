/**
 * Put `process.env` back to a saved copy WITHOUT replacing the object.
 *
 * `process.env = { ...saved }` installs a plain object. JavaScript reads keep working,
 * but Node's own readers (`os.tmpdir()`, a child process's inherited env) still see the
 * real environment, so in a warm worker (ADR 1237 P2) every later file's
 * `vi.stubEnv('TMPDIR', …)` has no effect on them. warm-pool-cold-routing.test.ts
 * refuses the assignment.
 */
export function restoreEnv(saved: Readonly<NodeJS.ProcessEnv>): void {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  for (const [key, value] of Object.entries(saved)) if (value !== undefined && process.env[key] !== value) process.env[key] = value;
}
