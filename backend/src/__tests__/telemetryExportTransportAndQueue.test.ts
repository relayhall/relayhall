import http from 'node:http';
import net from 'node:net';
import type { Pool } from 'pg';
import { TelemetryEnvelopeStore } from '../services/TelemetryEnvelopeStore';
import {
  createHttpTelemetryExportTransport,
  resolvePinnedExportAddress,
} from '../services/TelemetryExportTransport';
import { TelemetryOtlpExporter } from '../services/TelemetryOtlpExporter';
import type { TelemetryExportConfig } from '../utils/telemetryExportConfig';
import type { TelemetryExportItem } from '../utils/telemetryOtlpExport';
import { resetTelemetryPepperCache, telemetryPseudonym, TELEMETRY_PSEUDONYM_DOMAINS } from '../utils/telemetryPepper';
import type { TelemetryPrincipalBinding } from '../types/TelemetryEnvelope';
import type { TelemetryTier0Record } from '../services/TelemetryPolicyEngine';

const PEPPER_A = Buffer.alloc(32, 3).toString('base64');
const ACCOUNT = '00000000-0000-4000-8000-00000000acc7';
const CONNECTOR = '00000000-0000-4000-8000-0000000c0nn3';
const AGENT = '00000000-0000-4000-8000-00000000a63n';

const RFC1918_CLASS_A = [10, 0, 0, 5].join('.');
const RFC1918_CLASS_C = [192, 168, 1, 50].join('.');

function makeConfig(overrides: Partial<TelemetryExportConfig> = {}): TelemetryExportConfig {
  return {
    active: true,
    enabled: true,
    url: new URL('https://collector.example.test/otlp/v1/logs'),
    destinationDigest: 'deadbeefcafe',
    headers: { Authorization: 'Bearer test-export-token' },
    allowPrivateAddress: false,
    queueMax: 100,
    batchSize: 50,
    intervalMs: 5000,
    timeoutMs: 1000,
    maxAgeMs: 300_000,
    maxAttempts: 3,
    ...overrides,
  };
}

function makeDirectItem(eventId: string, enqueuedAtMs?: number): TelemetryExportItem {
  const sess = telemetryPseudonym(TELEMETRY_PSEUDONYM_DOMAINS.sessionRef, 's-1');
  const record: TelemetryTier0Record = {
    schema_version: 'rh.ai.telemetry/1.0',
    event_id: eventId,
    observed_at: '2026-11-18T12:00:00.000Z',
    occurred_at: '2026-11-18T12:00:00.000Z',
    stream_generation: 'gen-1',
    source_sequence: '1',
    kind: 'model_call',
    phase: 'completed',
    source: {
      product: 'claude-code',
      instance_ref: null,
      adapter: 'otlp',
      adapter_version: null,
      mechanism: null,
      support_level: null,
      last_verified: null,
      raw_ref: null,
    },
    correlation: {},
    model: { provider: 'anthropic', requested: 'openai/gpt-4o' },
    usage: {},
    timing: {},
    outcome: { status: 'ok' },
    context: {},
    content: {
      policy_tier: 0,
      prompt_ref: null,
      response_ref: null,
      tool_input_ref: null,
      tool_output_ref: null,
      redactions: [],
    },
    attributes: {},
    policy: { tier: 0, version: 'rh.telemetry.tier0/1.0', pepper_id: 'a' },
  };
  return {
    eventId,
    connectorId: CONNECTOR,
    accountId: ACCOUNT,
    agentId: null,
    sourceProduct: 'claude-code',
    policyTier: 0,
    observedAt: record.observed_at,
    sessionRef: sess,
    record,
    enqueuedAtMs,
  };
}

function listenHttp(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('No port'));
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server | net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('TW1d Export Transport SSRF, Caps, Expiry & Non-Blocking Queue', () => {
  beforeEach(() => {
    process.env.RELAYHALL_TELEMETRY_PEPPERS = JSON.stringify({ a: PEPPER_A });
    process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = 'a';
    resetTelemetryPepperCache();
  });

  afterAll(() => {
    delete process.env.RELAYHALL_TELEMETRY_PEPPERS;
    delete process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER;
    resetTelemetryPepperCache();
  });

  it('refuses multi-IP DNS containing link-local even when resolved[0] is public and ALLOW_PRIVATE_ADDRESS=true (M-TW1D-6/7)', async () => {
    const multiLookup = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ];

    const strictVerdict = await resolvePinnedExportAddress(
      new URL('https://collector.example.test/otlp/v1/logs'),
      false,
      multiLookup,
    );
    expect(strictVerdict).toEqual({
      ok: false,
      kind: 'address_refused',
      retryable: false,
      reason: 'LINK_LOCAL',
    });

    const privateVerdict = await resolvePinnedExportAddress(
      new URL('https://collector.example.test/otlp/v1/logs'),
      true,
      multiLookup,
    );
    expect(privateVerdict).toEqual({
      ok: false,
      kind: 'address_refused',
      retryable: false,
      reason: 'LINK_LOCAL',
    });

    const ipv6LinkLocal = await resolvePinnedExportAddress(
      new URL('https://[fe80::1]/otlp/v1/logs'),
      true,
    );
    expect(ipv6LinkLocal).toEqual({
      ok: false,
      kind: 'address_refused',
      retryable: false,
      reason: 'LINK_LOCAL',
    });

    const ipv4LinkLocalTransport = createHttpTelemetryExportTransport(async () => [
      { address: '169.254.169.254', family: 4 },
    ]);
    const res = await ipv4LinkLocalTransport.send({
      url: new URL('http://metadata.example.test/latest'),
      headers: {},
      allowPrivateAddress: true,
      timeoutMs: 1000,
      bodyJson: '{}',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('address_refused');
  });

  it('refuses plain http:// to public unicast IP even when ALLOW_PRIVATE_ADDRESS=true, while admitting private IPs (M-TW1D-10)', async () => {
    const publicHttp = await resolvePinnedExportAddress(
      new URL('http://93.184.216.34/otlp/v1/logs'),
      true,
    );
    expect(publicHttp).toEqual({
      ok: false,
      kind: 'address_refused',
      retryable: false,
      reason: 'HTTP_PUBLIC_ADDRESS_REFUSED',
    });

    const privateAllowed = await resolvePinnedExportAddress(
      new URL(`http://${RFC1918_CLASS_C}:3100/otlp/v1/logs`),
      true,
    );
    expect(privateAllowed.ok).toBe(true);

    const rfc1918ClassA = await resolvePinnedExportAddress(
      new URL(`http://${RFC1918_CLASS_A}:3100/otlp/v1/logs`),
      true,
    );
    expect(rfc1918ClassA.ok).toBe(true);

    const privateDeniedByDefault = await resolvePinnedExportAddress(
      new URL(`https://${RFC1918_CLASS_C}:3100/otlp/v1/logs`),
      false,
    );
    expect(privateDeniedByDefault).toEqual({
      ok: false,
      kind: 'address_refused',
      retryable: false,
      reason: 'PRIVATE',
    });
  });

  it('refuses HTTP 302 redirects without following them (M-TW1D-11)', async () => {
    let trapHits = 0;
    const trapServer = http.createServer((_req, res) => {
      trapHits += 1;
      res.writeHead(200);
      res.end('OK');
    });
    const trapPort = await listenHttp(trapServer);

    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${trapPort}/api/principals` });
      res.end();
    });
    const redirectPort = await listenHttp(redirectServer);

    try {
      const cfg = makeConfig({
        url: new URL(`http://127.0.0.1:${redirectPort}/otlp/v1/logs`),
        allowPrivateAddress: true,
      });
      const warnings: string[] = [];
      const exporter = new TelemetryOtlpExporter({ getConfig: () => cfg, warn: (l) => warnings.push(l) });
      exporter.enqueue(makeDirectItem('evt-redir-1'));
      await exporter.flush();

      expect(trapHits).toBe(0);
      expect(exporter.queueSize()).toBe(0);
      expect(exporter.snapshotCounters().droppedRedirectRefusedTotal).toBe(1);
    } finally {
      await closeServer(redirectServer);
      await closeServer(trapServer);
    }
  });

  it('aborts responses exceeding 64 KiB even without Content-Length (M-TW1D-12)', async () => {
    const bigServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const chunk = Buffer.alloc(32_768, 65);
      for (let i = 0; i < 4; i += 1) {
        res.write(chunk);
      }
      res.end();
    });
    const port = await listenHttp(bigServer);

    try {
      const cfg = makeConfig({
        url: new URL(`http://127.0.0.1:${port}/otlp/v1/logs`),
        allowPrivateAddress: true,
      });
      const warnings: string[] = [];
      const exporter = new TelemetryOtlpExporter({ getConfig: () => cfg, warn: (l) => warnings.push(l) });
      exporter.enqueue(makeDirectItem('evt-big-1'));
      await exporter.flush();

      expect(exporter.queueSize()).toBe(0);
      expect(exporter.snapshotCounters().droppedOversizedResponseTotal).toBe(1);
    } finally {
      await closeServer(bigServer);
    }
  });

  it('sheds expired items past maxAgeMs before sending, including out-of-order retried items (M-TW1D-13)', async () => {
    let now = 1_000_000;
    let sendCalls = 0;
    const cfg = makeConfig({ maxAgeMs: 60_000 });
    const warnings: string[] = [];
    const exporter = new TelemetryOtlpExporter({
      getConfig: () => cfg,
      warn: (l) => warnings.push(l),
      nowMs: () => now,
      transport: {
        async send() {
          sendCalls += 1;
          return { ok: false, kind: 'http_error', retryable: true, status: 503, reason: 'HTTP_503' };
        },
      },
    });

    exporter.enqueue(makeDirectItem('evt-old', now));
    await exporter.flush();
    expect(sendCalls).toBe(1);
    expect(exporter.queueSize()).toBe(1);

    now += 40_000;
    exporter.enqueue(makeDirectItem('evt-fresh', now));

    now += 30_000;
    await exporter.flush();
    expect(sendCalls).toBe(2);
    expect(exporter.snapshotCounters().droppedExpiredTotal).toBe(1);

    now += 61_000;
    await exporter.flush();
    expect(sendCalls).toBe(2);
    expect(exporter.queueSize()).toBe(0);
    expect(exporter.snapshotCounters().droppedExpiredTotal).toBe(2);
  });

  it('keeps TelemetryEnvelopeStore.store() non-blocking across 1000 calls while blackhole collector stalls (M-TW1D-8)', async () => {
    const sockets = new Set<net.Socket>();
    const blackhole = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    const blackholePort = await new Promise<number>((resolve, reject) => {
      blackhole.once('error', reject);
      blackhole.listen(0, '127.0.0.1', () => {
        const addr = blackhole.address();
        if (!addr || typeof addr === 'string') return reject(new Error('No port'));
        resolve(addr.port);
      });
    });

    try {
      const cfg = makeConfig({
        url: new URL(`http://127.0.0.1:${blackholePort}/otlp/v1/logs`),
        allowPrivateAddress: true,
        queueMax: 100,
        batchSize: 50,
        timeoutMs: 4000,
      });
      const warnings: string[] = [];
      const exporter = new TelemetryOtlpExporter({ getConfig: () => cfg, warn: (l) => warnings.push(l) });
      let rowCounter = 0;
      const mockPool = {
        query: jest.fn(async () => {
          rowCounter += 1;
          return {
            rows: [
              {
                event_id: `00000000-0000-4000-8000-${String(rowCounter).padStart(12, '0')}`,
                raw_ref: `rhraw/1:blob:${rowCounter}`,
              },
            ],
          };
        }),
      } as unknown as Pool;

      const store = new TelemetryEnvelopeStore(mockPool, exporter);
      const binding: TelemetryPrincipalBinding = {
        accountId: ACCOUNT,
        connectorId: CONNECTOR,
        agentId: AGENT,
        policyTier: 0,
      };

      const warmupStore = new TelemetryEnvelopeStore(mockPool, exporter);
      // Warm V8 JIT & crypto outside the 1000-call measurement; exporter is active but flush hasn't started yet
      const warmupExporter = new TelemetryOtlpExporter({ getConfig: () => ({ ...cfg, active: false }), warn: () => {} });
      await new TelemetryEnvelopeStore(mockPool, warmupExporter).store(binding, {
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: 'evt-warmup',
        kind: 'model_call',
        source: { product: 'claude-code', adapter: 'native' },
      });
      void warmupStore;

      exporter.enqueue(makeDirectItem('evt-seed'));
      const inFlightFlush = exporter.flush();
      expect(exporter.isInFlight()).toBe(true);
      await exporter.flush();

      try {
        const startMs = Date.now();
        const promises: Array<Promise<unknown>> = [];
        for (let i = 0; i < 1000; i += 1) {
          const mode = i % 4;
          const adapter = mode === 0 ? 'otlp' : mode === 1 ? 'mcp' : mode === 2 ? 'wake' : 'native';
          const envelope: Record<string, unknown> = {
            schema_version: 'rh.ai.telemetry/1.0',
            kind: 'model_call',
            source: { product: 'claude-code', adapter },
          };
          if (mode === 0) {
            envelope.occurred_at = '2026-11-18T12:00:00.000Z';
          } else {
            envelope.event_id = `evt-${i}`;
          }
          promises.push(
            store.store(
              binding,
              envelope,
              mode === 0 ? { identity: 'content_hash' } : {},
            ),
          );
        }
        // Warmup baseline on throwaway store is done above; 1000 stores must stay
        // well below the 4000ms blackhole collector timeout (M-TW1D-8 blocks >= 4000ms),
        // with headroom for busy CI runners (973ms observed at 1x under load).
        await Promise.all(promises);
        const elapsedMs = Date.now() - startMs;

        expect(elapsedMs).toBeLessThan(3000);
        expect(exporter.queueSize()).toBeLessThanOrEqual(100);
        expect(exporter.snapshotCounters().droppedQueueFullTotal).toBe(900);
        expect(exporter.snapshotCounters().enqueuedTotal).toBe(1001);
      } finally {
        await inFlightFlush.catch(() => {});
        for (const s of sockets) s.destroy();
      }
      expect(exporter.isInFlight()).toBe(false);
      expect(exporter.snapshotCounters().sendFailuresTotal).toBeGreaterThanOrEqual(1);

      // Fresh non-inFlight burst against the same blackhole collector: proves `store()`
      // never awaits `enqueue() -> flush() -> transport.send()` (M-TW1D-8 exact guard).
      const freshExporter = new TelemetryOtlpExporter({ getConfig: () => cfg, warn: () => {} });
      const freshStore = new TelemetryEnvelopeStore(mockPool, freshExporter);
      const freshStoreStart = Date.now();
      await freshStore.store(binding, {
        schema_version: 'rh.ai.telemetry/1.0',
        event_id: 'evt-nonblocking-probe',
        kind: 'model_call',
        source: { product: 'claude-code', adapter: 'native' },
      });
      expect(Date.now() - freshStoreStart).toBeLessThan(1500);
      expect(freshExporter.queueSize()).toBe(1);
      expect(warnings.some((w) => w.includes('destination=deadbeefcafe') && !w.includes('test-export-token'))).toBe(true);
    } finally {
      for (const s of sockets) s.destroy();
      await closeServer(blackhole);
    }
  });
});
