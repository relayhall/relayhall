/**
 * LINK-ONLY ROUTE SHAPES (E1191, S-PERF-EDGE). The route table in App.tsx
 * spreads these into `<Route>`; the pages load on first visit, so the shapes
 * live here, where App.tsx can read them without pulling the pages into the
 * main chunk. Each page re-exports its own constant, so a test or a caller
 * that imports it from the page reads the same object.
 *
 * Both are case-sensitive: nginx serves exactly these spellings with
 * frame-ancestors 'none' and X-Frame-Options DENY (CLI step-up design section
 * 9.2), and only that spelling renders the page.
 */
export const CLI_HANDOFF_ROUTE = { path: '/cli-handoff/:id', caseSensitive: true } as const;
export const GATEWAY_VERIFY_ROUTE = { path: '/gateway-verify/:id', caseSensitive: true } as const;
