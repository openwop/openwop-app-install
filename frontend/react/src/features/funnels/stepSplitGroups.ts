import type { StepExperiment } from './funnelsClient.js';

/** EXP-04 — true when a step's running split has the arms this page starts
 *  (control then b, 50/50): the server shares groups only between splits whose
 *  keys, order and weights are the same. */
export function linesUpWithNewSplit(exp: StepExperiment | undefined): boolean {
  if (!exp || exp.status !== 'running' || exp.variants.length !== 2) return false;
  const [a, b] = exp.variants;
  return a!.key === 'control' && a!.weight === 50 && b!.key === 'b' && b!.weight === 50;
}
