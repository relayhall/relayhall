import type { Request } from 'express';

/**
 * Normalizes an HTTP `If-Match` header value in strict linear time without regex
 * backtracking (`js/polynomial-redos`): strips leading and trailing ASCII double
 * quotes (`"`), then trims surrounding whitespace.
 */
export function parseIfMatchHeaderValue(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) === 34) start += 1;
  while (end > start && raw.charCodeAt(end - 1) === 34) end -= 1;
  return raw.slice(start, end).trim();
}

/** Reads and unquotes a request's `If-Match` header value in linear time. */
export function readIfMatchHeader(req: Pick<Request, 'headers'>): string {
  return parseIfMatchHeaderValue(req.headers['if-match']);
}
