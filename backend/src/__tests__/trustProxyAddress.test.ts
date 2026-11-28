/**
 * W140 (d), card a4ee4a62: trust proxies by ADDRESS.
 *
 * Measured through a real Express app over a real socket, with `trust proxy`
 * set by the same function server.ts calls. The test connects from loopback,
 * which is where the frontend's nginx sits for the backend (a trusted peer by
 * default), and sends the X-Forwarded-For chain that nginx produces: whatever
 * the caller sent, with the address nginx saw appended
 * (`$proxy_add_x_forwarded_for`). The route answers the key the API rate limit
 * and the login throttle use (`loginClientKey`) and `req.ip`, the address audit
 * rows record.
 *
 * Addresses are documentation ranges (RFC 5737): EDGE plays the edge proxy,
 * CLIENT a browser behind it, PEER a caller that reaches the frontend port
 * directly, FORGED what a caller writes in its own X-Forwarded-For.
 */
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { trustProxySetting, configuredEdgeProxyAddresses, canonicalAddress } from '../middleware/trustProxy';
import { loginClientKey, loginThrottle, __setResolvedProxyAddressesForTests } from '../middleware/loginRateLimit';

const EDGE = '203.0.113.10';
const CLIENT = '192.0.2.50';
const PEER = '192.0.2.77';
const FORGED = '198.51.100.9';

const ENV_NAMES = ['TRUST_PROXY_HOPS', 'TRUSTED_EDGE_PROXY_IPS', 'TRUSTED_PROXY_IPS', 'TRUSTED_PROXY_HOSTS'] as const;
const saved: Record<string, string | undefined> = {};
beforeAll(() => { for (const name of ENV_NAMES) saved[name] = process.env[name]; });
beforeEach(() => {
  for (const name of ENV_NAMES) delete process.env[name];
  __setResolvedProxyAddressesForTests([]);
});
afterAll(() => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  __setResolvedProxyAddressesForTests([]);
});

interface Seen { key: string; ip: string }
interface SeenPeer extends Seen { peer: string }

async function seen(env: Record<string, string>, forwardedFor?: string): Promise<Seen> {
  const { key, ip } = await seenOn('127.0.0.1', env, forwardedFor);
  return { key, ip };
}

/**
 * `listenHost` '::ffff:127.0.0.1' is an IPv6 (dual-stack) socket bound to the
 * IPv4-mapped loopback: the test still connects over IPv4 to 127.0.0.1, and
 * Node reports that peer as ::ffff:127.0.0.1, exactly as it reports the
 * frontend container to the backend's dual-stack listener.
 */
async function seenOn(listenHost: string, env: Record<string, string>, forwardedFor?: string): Promise<SeenPeer> {
  for (const [name, value] of Object.entries(env)) process.env[name] = value;
  const app = express();
  app.set('trust proxy', trustProxySetting());
  app.get('/probe', (req, res) => { res.json({ key: loginClientKey(req), ip: req.ip, peer: req.socket.remoteAddress }); });
  const server = await new Promise<http.Server>((resolve, reject) => {
    const s = app.listen(0, listenHost, () => resolve(s));
    s.once('error', reject);
  });
  try {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return await new Promise<SeenPeer>((resolve, reject) => {
      const headers: Record<string, string> = forwardedFor === undefined ? {} : { 'X-Forwarded-For': forwardedFor };
      const request = http.request({ host: '127.0.0.1', port, path: '/probe', headers, agent: false }, (response) => {
        let text = '';
        response.on('data', (chunk) => { text += chunk; });
        response.on('end', () => resolve(JSON.parse(text)));
      });
      request.on('error', reject);
      request.end();
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const BY_ADDRESS = { TRUST_PROXY_HOPS: '2', TRUSTED_EDGE_PROXY_IPS: EDGE };

describe('edge configured by address (TRUST_PROXY_HOPS=2, TRUSTED_EDGE_PROXY_IPS)', () => {
  it('through the edge: keyed on the real client', async () => {
    expect(await seen(BY_ADDRESS, `${CLIENT}, ${EDGE}`)).toEqual({ key: CLIENT, ip: CLIENT });
  });

  it('through the edge with a forged X-Forwarded-For: still keyed on the real client', async () => {
    expect(await seen(BY_ADDRESS, `${FORGED}, ${CLIENT}, ${EDGE}`)).toEqual({ key: CLIENT, ip: CLIENT });
  });

  it('direct to the frontend with a forged X-Forwarded-For: keyed on the real peer, never the forged value', async () => {
    const result = await seen(BY_ADDRESS, `${FORGED}, ${PEER}`);
    expect(result).toEqual({ key: PEER, ip: PEER });
    expect(result.key).not.toBe(FORGED);
    expect(result.ip).not.toBe(FORGED);
  });

  it('direct to the frontend naming the edge itself: the forged value is still never the key', async () => {
    // nginx appends the caller's own address after everything the caller sent,
    // so an edge address the caller wrote is never the hop being checked.
    const result = await seen(BY_ADDRESS, `${FORGED}, ${EDGE}, ${PEER}`);
    expect(result).toEqual({ key: PEER, ip: PEER });
  });

  it('an IPv4 edge also matches its IPv4-mapped IPv6 form', async () => {
    expect(await seen(BY_ADDRESS, `${CLIENT}, ::ffff:${EDGE}`)).toEqual({ key: CLIENT, ip: CLIENT });
  });

  it('an IPv6 edge matches in any spelling, entry and forwarded value alike', async () => {
    const env = { TRUST_PROXY_HOPS: '2', TRUSTED_EDGE_PROXY_IPS: '2001:DB8:0:0:0:0:0:A' };
    expect(await seen(env, `${CLIENT}, 2001:db8::a`)).toEqual({ key: CLIENT, ip: CLIENT });
    expect(await seen(env, `${CLIENT}, 2001:0db8::000A`)).toEqual({ key: CLIENT, ip: CLIENT });
    expect(await seen(env, `${FORGED}, ${PEER}`)).toEqual({ key: PEER, ip: PEER });
    expect(canonicalAddress('2001:DB8:0:0:0:0:0:A')).toBe('2001:db8::a');
    expect(canonicalAddress(EDGE)).toBe(EDGE);
  });

  it('several edges, comma-separated, each trusted', async () => {
    const env = { TRUST_PROXY_HOPS: '3', TRUSTED_EDGE_PROXY_IPS: ` ${EDGE} , 203.0.113.11 ` };
    expect(await seen(env, `${FORGED}, ${CLIENT}, 203.0.113.11, ${EDGE}`)).toEqual({ key: CLIENT, ip: CLIENT });
  });

  it('the hop count stays a ceiling: an edge beyond it is not trusted', async () => {
    const env = { TRUST_PROXY_HOPS: '1', TRUSTED_EDGE_PROXY_IPS: EDGE };
    expect(await seen(env, `${CLIENT}, ${EDGE}`)).toEqual({ key: EDGE, ip: EDGE });
  });

  it('an entry that is not an IP address is dropped; with none left, no edge is trusted', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const env = { TRUST_PROXY_HOPS: '2', TRUSTED_EDGE_PROXY_IPS: 'edge.example.test' };
      expect(await seen(env, `${FORGED}, ${PEER}`)).toEqual({ key: PEER, ip: PEER });
      expect(await seen(env, `${CLIENT}, ${EDGE}`)).toEqual({ key: EDGE, ip: EDGE });
      expect(errors.mock.calls.flat().join(' ')).not.toContain('edge.example.test');
    } finally {
      errors.mockRestore();
    }
  });

  it('hop 0 is the login throttle\'s trusted peer: a TRUSTED_PROXY_IPS pin that excludes the socket trusts nothing forwarded', async () => {
    const env = { ...BY_ADDRESS, TRUSTED_PROXY_IPS: '192.0.2.200' };
    expect(await seen(env, `${CLIENT}, ${EDGE}`)).toEqual({ key: '127.0.0.1', ip: '127.0.0.1' });
  });
});

describe('first-hop pin (TRUSTED_PROXY_IPS) on a dual-stack listener, where Node reports the IPv4 peer as ::ffff:', () => {
  const MAPPED_LISTENER = '::ffff:127.0.0.1';
  const MAPPED_PEER = '::ffff:127.0.0.1';

  it('a plain IPv4 pin matches the IPv4-mapped peer: the login throttle keys on the forwarded client', async () => {
    const result = await seenOn(MAPPED_LISTENER, { TRUSTED_PROXY_IPS: '127.0.0.1' }, `${FORGED}, ${CLIENT}`);
    expect(result).toEqual({ peer: MAPPED_PEER, key: CLIENT, ip: CLIENT });
  });

  it('a plain IPv4 pin matches the IPv4-mapped peer: the app-wide trust proxy reaches the edge and the client', async () => {
    const env = { ...BY_ADDRESS, TRUSTED_PROXY_IPS: '127.0.0.1' };
    const result = await seenOn(MAPPED_LISTENER, env, `${FORGED}, ${CLIENT}, ${EDGE}`);
    expect(result).toEqual({ peer: MAPPED_PEER, key: CLIENT, ip: CLIENT });
  });

  it('a pin that names another address leaves the mapped peer untrusted, in the login throttle and in trust proxy', async () => {
    for (const pin of ['192.0.2.200', '127.0.0.2', '::ffff:127.0.0.2']) {
      for (const name of ENV_NAMES) delete process.env[name];
      expect(await seenOn(MAPPED_LISTENER, { TRUSTED_PROXY_IPS: pin }, `${FORGED}, ${CLIENT}`))
        .toEqual({ peer: MAPPED_PEER, key: MAPPED_PEER, ip: CLIENT });
      for (const name of ENV_NAMES) delete process.env[name];
      expect(await seenOn(MAPPED_LISTENER, { ...BY_ADDRESS, TRUSTED_PROXY_IPS: pin }, `${FORGED}, ${CLIENT}, ${EDGE}`))
        .toEqual({ peer: MAPPED_PEER, key: MAPPED_PEER, ip: MAPPED_PEER });
    }
  });
});

describe('service name vs address pin precedence (row 2086794)', () => {
  const MAPPED_LISTENER = '::ffff:127.0.0.1';
  const MAPPED_PEER = '::ffff:127.0.0.1';

  it('TRUSTED_PROXY_HOSTS alone admits the resolved service address across hop 0 and reaches the edge', async () => {
    __setResolvedProxyAddressesForTests(['127.0.0.1']);
    const env = { ...BY_ADDRESS, TRUSTED_PROXY_HOSTS: 'relayhall-frontend' };
    const result = await seenOn(MAPPED_LISTENER, env, `${FORGED}, ${CLIENT}, ${EDGE}`);
    expect(result).toEqual({ peer: MAPPED_PEER, key: CLIENT, ip: CLIENT });
  });

  it('TRUSTED_PROXY_IPS wins over TRUSTED_PROXY_HOSTS when the pin excludes the resolved service peer', async () => {
    __setResolvedProxyAddressesForTests(['127.0.0.1']);
    const env = { ...BY_ADDRESS, TRUSTED_PROXY_HOSTS: 'relayhall-frontend', TRUSTED_PROXY_IPS: '192.0.2.200' };
    const result = await seenOn(MAPPED_LISTENER, env, `${FORGED}, ${CLIENT}, ${EDGE}`);
    expect(result).toEqual({ peer: MAPPED_PEER, key: MAPPED_PEER, ip: MAPPED_PEER });
  });

  it('TRUSTED_PROXY_IPS wins over TRUSTED_PROXY_HOSTS when the pin admits the peer and the service name points elsewhere', async () => {
    __setResolvedProxyAddressesForTests(['192.0.2.200']);
    const env = { ...BY_ADDRESS, TRUSTED_PROXY_HOSTS: 'relayhall-frontend', TRUSTED_PROXY_IPS: '127.0.0.1' };
    const result = await seenOn(MAPPED_LISTENER, env, `${FORGED}, ${CLIENT}, ${EDGE}`);
    expect(result).toEqual({ peer: MAPPED_PEER, key: CLIENT, ip: CLIENT });
  });
});

describe('nothing configured: unchanged', () => {
  it('the setting is the hop count it always was: 1 by default', () => {
    expect(trustProxySetting({})).toBe(1);
    expect(trustProxySetting({ TRUST_PROXY_HOPS: 'not-a-number' })).toBe(1);
    expect(trustProxySetting({ TRUST_PROXY_HOPS: '2' })).toBe(2);
    expect(trustProxySetting({ TRUST_PROXY_HOPS: '2', TRUSTED_EDGE_PROXY_IPS: ' , ' })).toBe(2);
    expect(configuredEdgeProxyAddresses(undefined)).toBeNull();
    expect(configuredEdgeProxyAddresses('')).toBeNull();
  });

  it('the default one hop: the address the frontend saw is the key, as before', async () => {
    expect(await seen({}, `${FORGED}, ${PEER}`)).toEqual({ key: PEER, ip: PEER });
    expect(await seen({}, `${CLIENT}, ${EDGE}`)).toEqual({ key: EDGE, ip: EDGE });
    expect(await seen({})).toEqual({ key: '127.0.0.1', ip: '127.0.0.1' });
  });

  it('hops=2 without an edge list keeps today\'s count-based behaviour (the reason the edge list exists)', async () => {
    expect(await seen({ TRUST_PROXY_HOPS: '2' }, `${CLIENT}, ${EDGE}`)).toEqual({ key: CLIENT, ip: CLIENT });
    expect(await seen({ TRUST_PROXY_HOPS: '2' }, `${FORGED}, ${PEER}`)).toEqual({ key: FORGED, ip: FORGED });
  });
});

describe('the login throttle is unchanged', () => {
  it('a direct, untrusted socket is keyed on itself whatever req.ip says', () => {
    expect(loginClientKey({ ip: FORGED, socket: { remoteAddress: PEER } })).toBe(PEER);
  });

  it('behind a trusted peer it keys on req.ip, which is now the client the edge saw', async () => {
    const { key } = await seen(BY_ADDRESS, `${FORGED}, ${CLIENT}, ${EDGE}`);
    loginThrottle.recordFailure(key);
    loginThrottle.recordFailure(key);
    expect(loginThrottle.check(CLIENT).allowed).toBe(false);
    expect(loginThrottle.check(FORGED).allowed).toBe(true);
    loginThrottle.recordSuccess(CLIENT);
    expect(loginThrottle.check(CLIENT).allowed).toBe(true);
  });
});

describe('server.ts wiring', () => {
  const server = fs.readFileSync(path.join(__dirname, '../server.ts'), 'utf8');

  it('sets trust proxy from trustProxySetting, the function measured above', () => {
    expect(server).toContain("app.set('trust proxy', trustProxySetting());");
    expect(server).not.toContain('process.env.TRUST_PROXY_HOPS');
  });
});
