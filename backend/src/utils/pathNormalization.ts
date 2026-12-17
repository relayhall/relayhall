/**
 * Linear-time `O(n)` path and Knowledge action-suffix helpers replacing
 * trailing-slash and wildcard-suffix regular expressions (`js/polynomial-redos`).
 */

/** Removes all trailing `/` characters in linear time (`value.replace(/\/+$/, '')`). */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/** Trim leading and trailing occurrences of one character in O(n) time. */
export function trimMatchingChar(value: string, ch: string): string {
  const code = ch.charCodeAt(0);
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === code) start += 1;
  while (end > start && value.charCodeAt(end - 1) === code) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * Matches `/^(.*)<prefix>\/(get|search)\/?$/` in linear `O(n)` time with zero
 * regex backtracking, returning the base pathname prefix or `null`.
 */
export function stripKnowledgeActionSuffix(pathname: string, prefix: '' | '/knowledge'): string | null {
  const trimmed = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  for (const action of ['get', 'search'] as const) {
    const suffix = `${prefix}/${action}`;
    if (trimmed.endsWith(suffix)) {
      return trimmed.slice(0, trimmed.length - suffix.length);
    }
  }
  return null;
}

/**
 * Derives a sibling Knowledge endpoint URL (`stats`, `document/status`,
 * `documents/resolve`, `notes/<read>`) from a configured `/knowledge/(get|search)`
 * or short `/(get|search)` endpoint in `O(n)` time.
 */
export function rewriteKnowledgeActionEndpoint(
  endpoint: string,
  knowledgeTarget: string,
  shortTarget?: string,
): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  const kbBase = stripKnowledgeActionSuffix(url.pathname, '/knowledge');
  if (kbBase !== null) {
    url.pathname = `${kbBase}/knowledge/${knowledgeTarget}`;
    url.search = '';
    return url.toString();
  }
  if (shortTarget !== undefined) {
    const shortBase = stripKnowledgeActionSuffix(url.pathname, '');
    if (shortBase !== null) {
      url.pathname = `${shortBase}/${shortTarget}`;
      url.search = '';
      return url.toString();
    }
  }
  return null;
}
