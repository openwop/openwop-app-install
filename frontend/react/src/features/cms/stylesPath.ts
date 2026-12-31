/** Where a site's styles are changed: a website screen that `custom-domains` contributes. */
export const stylesPath = (orgId: string): string => `/cms/styles?org=${encodeURIComponent(orgId)}`;
