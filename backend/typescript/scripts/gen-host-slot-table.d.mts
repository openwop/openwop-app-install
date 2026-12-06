/** Types for scripts/gen-host-slot-table.mjs (ADR 1200 SEC-8; consumed by test/host-slot-table.test.ts). */
export interface HostSlotRow {
  slot: string;
  group: string;
  factory: string;
  readers: number;
  impl: string;
  unused: string | null;
}
export const ARCHITECTURE_PATH: string;
export const BEGIN_MARK: string;
export const END_MARK: string;
export const SLOT_NOTES: Record<string, { impl: string; unused?: string }>;
export function slotReadsIn(text: string, slots: readonly string[], fileName?: string): Set<string>;
export function collectHostSlots(pkgRoot?: string): { rows: HostSlotRow[]; errors: string[] };
export function renderHostSlotTable(rows: HostSlotRow[]): string;
export function replaceBlock(doc: string, block: string): string;
export function extractBlock(doc: string): string | null;
