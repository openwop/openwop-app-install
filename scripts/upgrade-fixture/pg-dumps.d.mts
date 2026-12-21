// Types for pg-dumps.mjs (ADR 1215 D5 / P6a), for the TypeScript tests that import it.
export interface DumpHash { bytes: number; sha256: string }
export declare const REPO: string;
export declare const RELEASE: string;
export declare const DUMP: 'postgres.sql.gz';
export declare const FIXTURE_DIR: string;
export declare function assetName(fixture: string): string;
export declare function dumpMatches(path: string, want: DumpHash): boolean;
export declare function builtFixtures(dir?: string): string[];
export declare function ensureDump(fixture: string, opts?: { dir?: string; env?: NodeJS.ProcessEnv }): string;
export declare function pushDump(fixture: string, opts?: { dir?: string }): void;
