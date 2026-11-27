/**
 * RFC 8785 JSON Canonicalization Scheme (JCS) for values that came out of a
 * JSON parser (CLI step-up design §4.4 item 4, slice CS-2).
 *
 * The hand-off freezes the act's request body by the sha256 of its canonical
 * form. The server only ever hashes its OWN stored copy and the body an act
 * session presents, both parsed by `express.json`, so the input domain is
 * exactly JSON: objects, arrays, strings, finite numbers, booleans and null.
 * Anything else (undefined, a function, a non-finite number, a bigint, a
 * symbol) is refused rather than coerced, so two different inputs can never
 * share a canonical form by way of a coercion.
 *
 * RFC 8785 is defined on ECMAScript's own serialisation: strings and numbers
 * are serialised exactly as `JSON.stringify` serialises them (§3.2.2.2 and
 * §3.2.2.3), and object members are sorted by their names compared as arrays
 * of UTF-16 code units (§3.2.3), which is the default `Array.prototype.sort`
 * order. Whitespace is never emitted.
 */
import crypto from 'crypto';

export class CanonicalJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanonicalJsonError';
  }
}

function serialize(value: unknown, depth: number): string {
  if (depth > 64) throw new CanonicalJsonError('the value nests deeper than 64 levels');
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalJsonError('a non-finite number has no JSON form');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((item) => serialize(item, depth + 1)).join(',')}]`;
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalJsonError('only plain JSON objects are canonicalised');
      }
      const record = value as Record<string, unknown>;
      const names = Object.keys(record).sort();
      return `{${names.map((name) => `${JSON.stringify(name)}:${serialize(record[name], depth + 1)}`).join(',')}}`;
    }
    default:
      throw new CanonicalJsonError(`a ${typeof value} has no JSON form`);
  }
}

/** The RFC 8785 canonical form of one parsed JSON value. */
export function canonicalize(value: unknown): string {
  return serialize(value, 0);
}

/** sha256 hex of the canonical form (UTF-8). */
export function canonicalSha256(value: unknown): string {
  return crypto.createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
}
