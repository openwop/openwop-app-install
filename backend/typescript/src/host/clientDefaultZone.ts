/**
 * ADR 1257 P2 — the client's default time zone (ADR 0955 D4 send policy), as a host seam.
 *
 * The send policy lives in the `campaign-journeys` feature, which a distribution may
 * exclude; the email feature's recipient-local sends need its default zone but must not
 * import that package (ADR 1106 D4 import closure). `campaign-journeys` registers the
 * reader when it loads; with no reader (the feature is not in the build) a client has no
 * default zone, which recipient-local sends already handle (D4: recipients with no zone
 * are sent at the schedule's own time; with no zone anywhere, scheduling is refused).
 */
export type ClientDefaultZoneReader = (tenantId: string, orgId: string) => Promise<string | undefined>;

let reader: ClientDefaultZoneReader | null = null;

export function registerClientDefaultZoneReader(r: ClientDefaultZoneReader): void { reader = r; }

/** The client's default zone, or undefined when it has none or no reader is registered. */
export async function clientDefaultZoneOf(tenantId: string, orgId: string): Promise<string | undefined> {
  return reader ? reader(tenantId, orgId) : undefined;
}
