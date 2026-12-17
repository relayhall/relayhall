/**
 * F8 v1.1 Unit Hardening Suite:
 * Covers NC-1 (SSRF & DNS pinning), NC-2 (E1085 zero approval webhooks),
 * NC-4 (authoritative rawBody parsing), NC-5 (Q1 A PROD attested block),
 * NC-11 (StepUpService gateway_obo refusal), NC-14 (kill switch), and signature canary.
 */
import http from 'http';
import {
  deliverOutboundWithSsrfPolicy,
  resolveAndValidateOutboundTarget,
  validateOutboundUrlFormat,
} from '../utils/outboundHttp';
import { NotificationEndpointService } from '../services/NotificationEndpointService';
import { WebhookService } from '../services/WebhookService';
import { StepUpError, stepUpService } from '../services/StepUpService';
import { runInGatewayOboContext } from '../utils/gatewayOboContext';
import {
  DiscordEventParser,
  GatewayError,
  SlackEventParser,
  assertCallerMatchesVerifiedPayload,
  assertGatewayBorderEnabled,
  assertVerificationModeAllowed,
  parseVerifiedPlatformEventPayload,
  runGatewaySignatureCanary,
} from '../services/gateway/GatewaySecurity';

describe('NC-1: Fail-closed SSRF validation & DNS-pinned delivery', () => {
  afterEach(() => {
    delete process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST;
  });

  it('blocks IMDS, loopback, private, IPv4-mapped, userinfo, and non-https-in-prod URLs before dialing', () => {
    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data',
      'http://127.0.0.1:8080/hook',
      'http://[::1]:8080/hook',
      `http://[::ffff:${[10, 0, 0, 1].join('.')}]/hook`,
      'http://0x7f000001/hook',
      'http://user:pass@example.com/hook',
      'ftp://example.com/hook',
    ]) {
      expect(() => validateOutboundUrlFormat(badUrl, { allowHttpInNonProd: true })).toThrow();
    }

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => validateOutboundUrlFormat('http://public.example/hook', { allowHttpInNonProd: true }))
        .toThrow(/https in production/i);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('blocks DNS rebinding / private DNS resolution before opening a socket', async () => {
    await expect(
      resolveAndValidateOutboundTarget('https://rebind.example/hook', {
        lookupFn: async () => [{ address: [10, 0, 0, 5].join('.'), family: 4 }],
      }),
    ).rejects.toThrow(/SSRF policy/i);

    const dualOutcome = await deliverOutboundWithSsrfPolicy({
      url: 'https://dual.example/hook',
      lookupFn: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
    });
    expect(dualOutcome.ok).toBe(false);
    expect(dualOutcome.errorCode).toMatch(/SSRF_ADDRESS_REFUSED/);
  });

  it('refuses HTTP 3xx redirects even on test loopback and accepts 2xx pinned delivery', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' }).end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        Link: '<https://api.github.com/repositories/1/dependabot/alerts?after=cur2>; rel="next"',
        'Set-Cookie': 'session=secret; HttpOnly',
        'WWW-Authenticate': 'Bearer realm="example"',
      }).end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST = 'true';
    try {
      const redir = await deliverOutboundWithSsrfPolicy({ url: `http://127.0.0.1:${port}/redirect`, method: 'POST', body: '{}' });
      expect(redir.ok).toBe(false);
      expect(redir.errorCode).toBe('REDIRECT_REFUSED');
      expect(redir.headers).toBeUndefined();

      const ok = await deliverOutboundWithSsrfPolicy({ url: `http://127.0.0.1:${port}/ok`, method: 'POST', body: '{}' });
      expect(ok.ok).toBe(true);
      expect(ok.status).toBe(200);
      expect(ok.headers?.link).toBe('<https://api.github.com/repositories/1/dependabot/alerts?after=cur2>; rel="next"');
      expect(ok.headers?.['content-type']).toBe('application/json');
      expect(ok.headers?.['set-cookie']).toBeUndefined();
      expect(ok.headers?.['www-authenticate']).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('NC-2: E1085 zero approval webhooks in NotificationEndpointService & WebhookService', () => {
  it('NotificationEndpointService never dispatches approval.* or objectType=approval', async () => {
    const deliverSpy = jest.fn(async () => ({ ok: true, status: 200, errorCode: null, error: null }));
    const querySpy = jest.fn(async () => ({ rows: [], rowCount: 0 }));
    const svc = new NotificationEndpointService({ query: querySpy } as any, deliverSpy);

    const n1 = await svc.dispatchException({
      name: 'approval.requested', objectType: 'approval', objectId: 'a1', occurredAt: new Date().toISOString(),
    });
    const n2 = await svc.dispatchToPrincipal('p1', {
      name: 'approval.decided', objectType: 'approval', objectId: 'a1', occurredAt: new Date().toISOString(),
    });
    expect(n1).toBe(0);
    expect(n2).toBe(0);
    expect(querySpy).not.toHaveBeenCalled();
    expect(deliverSpy).not.toHaveBeenCalled();
  });

  it('WebhookService refuses building or delivering any approval event', async () => {
    const deliverSpy = jest.fn(async () => ({ ok: true, status: 200, errorCode: null, error: null }));
    const ws = new WebhookService(deliverSpy);
    const target = { plane: 'observation' as const, channelId: 'c1', url: 'https://hook.example/x', secret: 'sec' };

    expect(() => ws.buildPayload(target, [{
      cursor: '1', name: 'approval.decided', objectType: 'approval', objectId: 'a1', occurredAt: '2026-11-28T00:00:00Z', payload: {},
    } as any], '2026-11-28T00:00:00Z')).toThrow('E1085_APPROVAL_WEBHOOK_FORBIDDEN');

    const res = await ws.deliver(
      target,
      JSON.stringify({ events: [{ name: 'approval.requested', objectType: 'approval', objectId: 'a1' }] }),
      '1',
    );
    expect(res).toEqual({ ok: false, status: null, error: 'E1085_APPROVAL_WEBHOOK_FORBIDDEN' });
    expect(deliverSpy).not.toHaveBeenCalled();
  });
});

describe('NC-4 & NC-5: Authoritative Discord/Slack rawBody parsers & Q1 A PROD attested block', () => {
  it('Q1 A blocks gateway_attested in production unconditionally and in non-prod without explicit flag', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevFlag = process.env.RELAYHALL_GATEWAY_ALLOW_ATTESTED_NONPROD;

    process.env.NODE_ENV = 'production';
    process.env.RELAYHALL_GATEWAY_ALLOW_ATTESTED_NONPROD = 'true';
    expect(() => assertVerificationModeAllowed('gateway_attested')).toThrow(GatewayError);
    expect(() => assertVerificationModeAllowed('discord_ed25519')).not.toThrow();
    expect(() => assertVerificationModeAllowed('slack_hmac_sha256')).not.toThrow();

    process.env.NODE_ENV = 'test';
    delete process.env.RELAYHALL_GATEWAY_ALLOW_ATTESTED_NONPROD;
    expect(() => assertVerificationModeAllowed('gateway_attested')).toThrow(/RELAYHALL_GATEWAY_ALLOW_ATTESTED_NONPROD/);

    process.env.RELAYHALL_GATEWAY_ALLOW_ATTESTED_NONPROD = 'true';
    expect(() => assertVerificationModeAllowed('gateway_attested')).not.toThrow();

    process.env.NODE_ENV = prevEnv;
    if (prevFlag === undefined) delete process.env.RELAYHALL_GATEWAY_ALLOW_ATTESTED_NONPROD;
    else process.env.RELAYHALL_GATEWAY_ALLOW_ATTESTED_NONPROD = prevFlag;
  });

  it('DiscordEventParser and SlackEventParser derive tuple and reject spoofing with 403 GATEWAY_ATTESTATION_MISMATCH', () => {
    const discordRaw = JSON.stringify({
      id: 'evt-d1',
      guild_id: 'guild-1',
      channel_id: 'chan-1',
      member: { user: { id: 'u-real' } },
      channel: { id: 'chan-1', type: 0 },
    });
    const parsedDiscord = parseVerifiedPlatformEventPayload('discord_ed25519', discordRaw);
    expect(parsedDiscord).toMatchObject({
      eventId: 'evt-d1',
      workspaceId: 'guild-1',
      externalUserId: 'u-real',
      venueExternalId: 'chan-1',
      venueKind: 'channel',
    });

    expect(() => assertCallerMatchesVerifiedPayload({
      verificationMode: 'discord_ed25519',
      verifyConfig: {},
      parsed: parsedDiscord,
      claimed: {
        workspaceId: 'guild-1',
        externalUserId: 'u-spoofed',
        eventId: 'evt-d1',
        venueKind: 'channel',
        venueExternalId: 'chan-1',
        parentVenueExternalId: null,
      },
    })).toThrow(/do not match signed platform rawBody/i);

    const slackJson = JSON.stringify({
      team_id: 'T1',
      event_id: 'Ev1',
      event: { user: 'U1', channel: 'C1', channel_type: 'channel' },
    });
    const parsedSlack = SlackEventParser.parse(slackJson);
    expect(parsedSlack).toMatchObject({ workspaceId: 'T1', eventId: 'Ev1', externalUserId: 'U1', venueExternalId: 'C1', venueKind: 'channel' });

    const slackForm = 'team_id=T1&user_id=U1&channel_id=C1&trigger_id=Trig1';
    expect(DiscordEventParser.parse(discordRaw).eventId).toBe('evt-d1');
    expect(SlackEventParser.parse(slackForm)).toMatchObject({ workspaceId: 'T1', externalUserId: 'U1', venueExternalId: 'C1', eventId: 'Trig1' });
  });
});

describe('NC-11, NC-14 & Signature Canary', () => {
  it('StepUpService.consume refuses gateway_obo actors explicitly before querying DB', async () => {
    const q = { query: jest.fn() };
    await expect(stepUpService.consume(q, {
      token: 'su', principalId: 'p1', action: 'x', targetId: 't1', authMethod: 'gateway_obo',
    })).rejects.toThrow(StepUpError);
    expect(q.query).not.toHaveBeenCalled();

    const ctx: any = { gatewayServiceId: 'g1' };
    await expect(runInGatewayOboContext(ctx, () => stepUpService.consume(q, {
      token: 'su', principalId: 'p1', action: 'x', targetId: 't1',
    }))).rejects.toThrow(/Gateway OBO actors may never consume step-up tokens/);
    expect(q.query).not.toHaveBeenCalled();
  });

  it('assertGatewayBorderEnabled fails 503 when unset or false, passes when true, and signature canary passes', () => {
    expect(runGatewaySignatureCanary()).toEqual({ ok: true });
    const prev = process.env.RELAYHALL_GATEWAY_BORDER_ENABLED;
    try {
      delete process.env.RELAYHALL_GATEWAY_BORDER_ENABLED;
      expect(() => assertGatewayBorderEnabled()).toThrow(/disabled/i);
      process.env.RELAYHALL_GATEWAY_BORDER_ENABLED = 'true';
      expect(() => assertGatewayBorderEnabled()).not.toThrow();
      process.env.RELAYHALL_GATEWAY_BORDER_ENABLED = 'false';
      expect(() => assertGatewayBorderEnabled()).toThrow(/disabled/i);
    } finally {
      if (prev === undefined) delete process.env.RELAYHALL_GATEWAY_BORDER_ENABLED;
      else process.env.RELAYHALL_GATEWAY_BORDER_ENABLED = prev;
    }
  });
});
