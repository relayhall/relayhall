#!/usr/bin/env node
// Provisioning and cleanup helper for RelayHall load test.
// Creates and tears down load test principals, credentials, and project.
// Zero secret echo: passwords/tokens are written only to 0600 files specified via CLI.

import { chmod, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    action: 'provision', // 'provision' | 'cleanup'
    base: process.env.RELAYHALL_BASE_URL || 'http://127.0.0.1:13201',
    adminCreds: null,
    peopleCount: 50,
    agentCount: 20,
    peopleOut: '/tmp/perf-loadtest-creds/people.json',
    agentOut: '/tmp/perf-loadtest-creds/agents.json',
    metaOut: '/tmp/perf-loadtest-creds/manifest.json',
    manifest: null,
  };

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--help' || a === '-h') {
      console.log(`
RelayHall Load Test Provisioner
Usage: node provision.mjs [options]

Options:
  --action <provision|cleanup> Action to perform (default: provision)
  --base <url>                 Base URL of RelayHall backend/gateway (default: http://127.0.0.1:13201)
  --admin-creds <path>         Path to JSON file with admin credentials ({ token } or { account, password } or { password })
  --people <count>             Number of human operator accounts to provision (default: 50)
  --agents <count>             Number of agent connectors to provision (default: 20)
  --people-out <path>          Output JSON file for human credentials (mode 0600)
  --agent-out <path>           Output JSON file for agent bearer tokens (mode 0600)
  --meta-out <path>            Output JSON file for manifest metadata (mode 0600)
  --manifest <path>            Manifest file to use for cleanup
  -h, --help                   Show this help message
`);
      process.exit(0);
    }
    if (a === '--action' && args[i + 1]) opts.action = args[++i];
    else if (a === '--base' && args[i + 1]) opts.base = args[++i];
    else if (a === '--admin-creds' && args[i + 1]) opts.adminCreds = args[++i];
    else if (a === '--people' && args[i + 1]) opts.peopleCount = parseInt(args[++i], 10);
    else if (a === '--agents' && args[i + 1]) opts.agentCount = parseInt(args[++i], 10);
    else if (a === '--people-out' && args[i + 1]) opts.peopleOut = args[++i];
    else if (a === '--agent-out' && args[i + 1]) opts.agentOut = args[++i];
    else if (a === '--meta-out' && args[i + 1]) opts.metaOut = args[++i];
    else if (a === '--manifest' && args[i + 1]) opts.manifest = args[++i];
  }
  return opts;
}

class AdminClient {
  constructor(base) {
    this.base = base.replace(/\/+$/, '');
    this.token = null;
    this.cookie = null;
  }

  async loginWithBreakglass(password) {
    const res = await fetch(`${this.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`Breakglass login failed (${res.status}): ${JSON.stringify(data)}`);
    this.token = data.token;
  }

  async loginWithSession(account, password) {
    const res = await fetch(`${this.base}/api/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account, password }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`Session login failed (${res.status}): ${JSON.stringify(data)}`);
    const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    const cookiePairs = [];
    for (const c of cookies) {
      const pair = c.split(';')[0].trim();
      if (pair) cookiePairs.push(pair);
    }
    if (cookiePairs.length > 0) {
      this.cookie = cookiePairs.join('; ');
    }
    return data;
  }

  async request(method, path, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.cookie) headers.Cookie = this.cookie;

    const res = await fetch(`${this.base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, ok: res.ok, data };
  }
}

async function writeSecureJson(path, data) {
  const content = JSON.stringify(data, null, 2);
  const handle = await open(path, 'w', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close();
  }
  await chmod(path, 0o600);
}

async function provision(opts) {
  console.log(`[Provision] Connecting to ${opts.base}...`);
  const admin = new AdminClient(opts.base);

  // Authenticate admin
  if (opts.adminCreds) {
    const adminData = JSON.parse(await readFile(opts.adminCreds, 'utf8'));
    if (adminData.token) {
      admin.token = adminData.token;
    } else if (adminData.account && adminData.password) {
      await admin.loginWithSession(adminData.account, adminData.password);
    } else if (adminData.dashboard_password) {
      await admin.loginWithBreakglass(adminData.dashboard_password);
    }
  }

  const tag = Date.now().toString(36);
  const manifest = {
    createdAt: new Date().toISOString(),
    base: opts.base,
    project: null,
    tasks: [],
    people: [],
    agents: [],
  };

  // 1. Create dedicated project
  console.log(`[Provision] Creating dedicated load test project...`);
  const projRes = await admin.request('POST', '/api/projects', {
    name: `Load Test ${tag}`,
    description: 'Disposable project for concurrent 50p+20a load test',
  });
  const projId = projRes.data?.project?.id || projRes.data?.id;
  if (projRes.ok && projId) {
    manifest.project = projId;
    console.log(`[Provision] Created project: ${manifest.project}`);

    // Create 5 sample tasks
    for (let i = 1; i <= 5; i += 1) {
      const taskRes = await admin.request('POST', '/api/tasks', {
        project: manifest.project,
        title: `Load test task ${i} (${tag})`,
        description: `Synthetic task for VU activity ${i}`,
        status: 'todo',
      });
      const taskId = taskRes.data?.task?.id || taskRes.data?.id;
      if (taskRes.ok && taskId) {
        manifest.tasks.push(taskId);
      }
    }
    console.log(`[Provision] Created ${manifest.tasks.length} tasks in project`);
  } else {
    console.warn(`[Provision] Project creation returned ${projRes.status}:`, projRes.data);
  }

  // 2. Create people principals and passwords
  console.log(`[Provision] Creating ${opts.peopleCount} human accounts...`);
  const peopleCreds = [];
  for (let i = 1; i <= opts.peopleCount; i += 1) {
    const num = String(i).padStart(2, '0');
    const handle = `lt-p${tag}-${num}`;
    const password = `LTPass_${randomBytes(16).toString('hex')}!`;

    const createRes = await admin.request('POST', '/api/principals', {
      handle,
      kind: 'human',
      role: 'operator',
    });

    const pid = createRes.data?.principal?.id || createRes.data?.id;
    if (createRes.ok && pid) {
      // Set password
      await admin.request('PUT', `/api/principals/${pid}/password`, { password });
      peopleCreds.push({ account: handle, password, principalId: pid });
      manifest.people.push({ id: pid, handle });
    } else {
      console.warn(`[Provision] Failed to create human ${handle}:`, createRes.data);
    }
  }
  await writeSecureJson(opts.peopleOut, peopleCreds);
  console.log(`[Provision] Created ${peopleCreds.length} people accounts -> saved to 0600 file: ${opts.peopleOut}`);

  // 3. Create agent connectors and mint credentials
  console.log(`[Provision] Creating ${opts.agentCount} agent connectors...`);
  const agentCreds = [];
  for (let i = 1; i <= opts.agentCount; i += 1) {
    const num = String(i).padStart(2, '0');
    const slug = `lt-conn-${tag}-${num}`;

    const regRes = await admin.request('POST', '/api/services', {
      slug,
      name: `Load Test Connector ${num}`,
      kind: 'connector',
      issueCredential: {
        scopes: ['tasks:read', 'tasks:write', 'telemetry:write'],
        transport: 'any',
        label: `Load test agent cred ${num}`,
      },
    });

    if (regRes.ok) {
      const secretOnce = regRes.data?.onboarding?.credential?.secretOnce || regRes.data?.credential?.secretOnce;
      const serviceId = regRes.data?.service?.id;
      const credId = regRes.data?.onboarding?.credential?.credentialId || regRes.data?.credential?.id;
      if (secretOnce) {
        agentCreds.push(secretOnce);
        manifest.agents.push({ id: serviceId, slug, credentialId: credId });
      }
    } else {
      console.warn(`[Provision] Failed to register connector ${slug}:`, regRes.data);
    }
  }
  await writeSecureJson(opts.agentOut, agentCreds);
  console.log(`[Provision] Created ${agentCreds.length} agent credentials -> saved to 0600 file: ${opts.agentOut}`);

  // Write manifest
  await writeSecureJson(opts.metaOut, manifest);
  console.log(`[Provision] Provision manifest saved to: ${opts.metaOut}`);
}

async function cleanup(opts) {
  const manifestPath = opts.manifest || opts.metaOut;
  console.log(`[Cleanup] Loading manifest from ${manifestPath}...`);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const admin = new AdminClient(manifest.base || opts.base);

  if (opts.adminCreds) {
    const adminData = JSON.parse(await readFile(opts.adminCreds, 'utf8'));
    if (adminData.token) admin.token = adminData.token;
    else if (adminData.account && adminData.password) await admin.loginWithSession(adminData.account, adminData.password);
    else if (adminData.dashboard_password) await admin.loginWithBreakglass(adminData.dashboard_password);
  }

  // 1. Revoke agent credentials
  console.log(`[Cleanup] Revoking ${manifest.agents?.length || 0} agent credentials...`);
  for (const agent of manifest.agents || []) {
    if (agent.credentialId) {
      await admin.request('POST', `/api/credentials/${agent.credentialId}/revoke`, {});
    }
  }

  // 2. Terminate all test principals
  const allPrincipals = [...(manifest.people || []), ...(manifest.agents || [])];
  console.log(`[Cleanup] Terminating ${allPrincipals.length} test principals...`);
  for (const p of allPrincipals) {
    if (p.id) {
      await admin.request('POST', `/api/principals/${p.id}/terminate`, {});
    }
  }

  // 3. Delete tasks & archive project
  console.log(`[Cleanup] Archiving project ${manifest.project}...`);
  if (manifest.project) {
    await admin.request('POST', `/api/projects/${manifest.project}/archive`, {});
  }

  // Clean local files
  for (const f of [opts.peopleOut, opts.agentOut, manifestPath]) {
    try { await unlink(f); } catch {}
  }
  console.log(`[Cleanup] Cleanup complete. Test artifacts removed.`);
}

async function main() {
  const opts = parseArgs();
  if (opts.action === 'provision') {
    await provision(opts);
  } else if (opts.action === 'cleanup') {
    await cleanup(opts);
  } else {
    throw new Error(`Unknown action: ${opts.action}`);
  }
}

main().catch((err) => {
  console.error('Fatal provision error:', err);
  process.exit(1);
});
