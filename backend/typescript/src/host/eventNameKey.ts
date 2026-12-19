/** How analytics event names are compared: by the public beacon's refusal of
 *  server-recorded names (`analytics/analyticsService.ts`) and by a page test's goal
 *  (`cms/experimentConversions.ts`). One function, so a spelling a goal counts is a
 *  spelling the beacon refuses. In the host so neither feature imports the other for
 *  it (ADR 1106 D4). */
export const eventNameKey = (name: string | undefined): string => name?.trim().toLowerCase() ?? '';
