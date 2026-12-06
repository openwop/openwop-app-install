/** Types for scripts/doctor.mjs (consumed by backend tests). ADR 1167. */
export interface DoctorArgs {
  url: string;
  token: string;
  deep: boolean;
  json: boolean;
  help: boolean;
}

/** The parts of the Data Health report the doctor reads. Structural, so the
 *  backend's `DataHealthReport` is accepted without importing it here. */
export interface DoctorReport {
  appVersion?: string;
  profile?: string;
  generatedAt?: string;
  install?: { stamp?: unknown; predatesStamp?: boolean; version?: string | null };
  checks?: ReadonlyArray<{ status: string; label: string; detail: string; action?: string | null }>;
  conversions?: {
    paused?: boolean;
    jobs?: ReadonlyArray<{
      id: string;
      description: string;
      status: string;
      processed: number;
      remaining?: number | null;
      lastError?: string | null;
    }>;
  };
  summary?: { ok?: number; attention?: number; unknown?: number; info?: number };
  /** ADR 1180 P1 — the feature store, on the deep pass only. */
  storeShape?:
    | {
        status: 'measured';
        tableBytes: number | null;
        totalRows: number;
        totalBytes: number;
        groupCount: number;
        top?: ReadonlyArray<{ keyPrefix: string; kind: string; rows: number; bytes: number }>;
      }
    | { status: 'unsupported' }
    | { status: 'failed'; message?: string };
}

export function parseArgs(argv: string[]): DoctorArgs;
export function formatReport(report: DoctorReport): string;
export function exitCodeFor(report: DoctorReport): 0 | 1;
