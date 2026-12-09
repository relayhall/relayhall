/**
 * SSO recipe gap G5 — the `private_key_jwt` client assertion names the
 * registered certificate by thumbprint.
 *
 * An Identity provider that keys client credentials by certificate looks the
 * verification key up by the JOSE header's `x5t` (base64url SHA-1 of the
 * certificate DER, RFC 7515 §4.1.7) or `x5t#S256` (SHA-256, §4.1.8), and
 * refuses an assertion that carries neither. These tests DECODE the header
 * the production signer emits and recompute both thumbprints independently,
 * from the certificate's own DER (`X509Certificate.raw`), so a signer that
 * hashed the wrong bytes, or the PEM text, goes red.
 *
 * The certificate is minted in the test process (no key in the tree).
 */
import crypto from 'crypto';

jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));

import { signClientAssertion } from '../services/identity/SsoAuthenticationService';
import { generateSelfSignedCertificate } from './support/selfSignedCertificate';

function decode(jwt: string): { header: Record<string, unknown>; claims: Record<string, unknown>; signingInput: string; signature: Buffer } {
  const [h, c, s] = jwt.split('.');
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString('utf8')),
    claims: JSON.parse(Buffer.from(c, 'base64url').toString('utf8')),
    signingInput: `${h}.${c}`,
    signature: Buffer.from(s, 'base64url'),
  };
}

const options = { clientId: 'client-1', audience: 'https://idp.invalid/token', now: 1_800_000_000 };

describe('G5: private_key_jwt names the configured certificate by x5t and x5t#S256', () => {
  const minted = generateSelfSignedCertificate({ commonName: 'rh-client', keyType: 'rsa' });
  const certificate = new crypto.X509Certificate(minted.cert);
  const expectedX5t = crypto.createHash('sha1').update(certificate.raw).digest('base64url');
  const expectedS256 = crypto.createHash('sha256').update(certificate.raw).digest('base64url');

  it('a key stored WITH its certificate signs a header carrying both thumbprints of that certificate', () => {
    const jwt = signClientAssertion(`${minted.key}${minted.cert}`, options);
    const { header, claims, signingInput, signature } = decode(jwt);
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT', x5t: expectedX5t, 'x5t#S256': expectedS256 });
    // Independent cross-check: SHA-1 is 20 bytes, SHA-256 is 32.
    expect(Buffer.from(String(header.x5t), 'base64url')).toHaveLength(20);
    expect(Buffer.from(String(header['x5t#S256']), 'base64url')).toHaveLength(32);
    // NON-VACUITY: the thumbprint is of the DER, not of the PEM text.
    expect(header.x5t).not.toBe(crypto.createHash('sha1').update(minted.cert).digest('base64url'));
    // The assertion still verifies against the certificate's public key, and
    // the claims are the RFC 7523 set, unchanged.
    expect(crypto.verify('sha256', Buffer.from(signingInput), certificate.publicKey, signature)).toBe(true);
    expect(claims).toEqual(expect.objectContaining({
      iss: 'client-1', sub: 'client-1', aud: 'https://idp.invalid/token', iat: 1_800_000_000, exp: 1_800_000_300,
    }));
  });

  it('the certificate may come first, and a chain names the LEAF whose key matches', () => {
    const other = generateSelfSignedCertificate({ commonName: 'some-ca', keyType: 'rsa' });
    const jwt = signClientAssertion(`${other.cert}${minted.cert}${minted.key}`, options);
    expect(decode(jwt).header).toEqual({ alg: 'RS256', typ: 'JWT', x5t: expectedX5t, 'x5t#S256': expectedS256 });
  });

  it('a certificate for a DIFFERENT key is refused rather than sent', () => {
    const other = generateSelfSignedCertificate({ commonName: 'stranger', keyType: 'rsa' });
    expect(() => signClientAssertion(`${minted.key}${other.cert}`, options))
      .toThrow('belongs to a different key');
  });

  it('a key stored WITHOUT a certificate signs exactly as before: {alg, typ} only', () => {
    const jwt = signClientAssertion(minted.key, options);
    const { header, signingInput, signature } = decode(jwt);
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(crypto.verify('sha256', Buffer.from(signingInput), certificate.publicKey, signature)).toBe(true);
  });

  it('an unreadable certificate block is refused by name', () => {
    expect(() => signClientAssertion(
      `${minted.key}-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n`, options,
    )).toThrow('could not be read');
  });
});
