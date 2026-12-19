/** Types for scripts/lib/recovery-report.mjs (ADR 1218), for the backend tests that import it. */
export declare const OBSERVATION_PATH: string;
export declare const TABLE_MARKER: string;
export declare function wallClockToEpochMs(raw: string, tz: string): number | null;
export declare function newestGcpBackup(json: string): string | null;
export declare function renderTable(dir: string): string;
export declare function regenerateReadme(dir: string): string;
