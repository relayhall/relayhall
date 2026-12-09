#!/usr/bin/env node
// RelayHall Load Test Harness: 50 people + 20 agents at once.
// Clean, dependency-free Node 20 ESM (stdlib fetch, perf_hooks, fs).
//
// ZERO secret echo: request bodies, passwords and tokens are never printed,
// logged or written to output files. Only HTTP methods, URL route templates,
// status codes and latency percentiles are output.
//
// Complies with residue gates: zero hardcoded hostnames, private paths or
// operator names in repo files. Target URL and credential file paths are CLI args.

import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setMaxListeners } from 'node:events';
import { Client, Recorder, mergeSeries, readJsonFile, sleep, summarizeSeries } from './lib.mjs';
import { simulateAgent, simulatePerson } from './scenarios.mjs';

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    base: process.env.RELAYHALL_BASE_URL || 'http://127.0.0.1:13201',
    people: 50,
    agents: 20,
    peopleCreds: null,
    agentCreds: null,
    adminCreds: null,
    ramp: '10,25,50',
    stepMin: 5,
    holdMin: 10,
    shard: '1/1',
    out: './results',
    dryRun: false,
    manifest: null,
    merge: null,
  };

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--help' || a === '-h') {
      console.log(`
RelayHall Load Test Harness (Item 25: 50 people + 20 agents)
Usage: node load-50p20a.mjs [options]

Options:
  --base <url>           Base URL of RelayHall frontend/gateway (default: http://127.0.0.1:13201)
  --people <count>       Total human browser sessions (default: 50)
  --agents <count>       Total agent runners (default: 20)
  --people-creds <path>  JSON file containing human account credentials
  --agent-creds <path>   JSON file containing agent bearer credentials
  --manifest <path>      JSON file containing task IDs and project metadata
  --ramp <steps>         Comma-separated list of target people counts during ramp (default: 10,25,50)
  --step-min <minutes>   Duration to hold each ramp step (default: 5)
  --hold-min <minutes>   Duration to hold full peak concurrency (default: 10)
  --shard <i/n>          Worker shard specification, e.g. 1/2 or 2/2 (default: 1/1)
  --out <dir>            Output directory for raw JSON and markdown report (default: ./results)
  --dry-run              Dry run mode with 15s steps for local verification
  --merge <files>        Comma-separated raw JSON files from shards to merge
  -h, --help             Show this help message
`);
      process.exit(0);
    }
    if (a === '--base' && args[i + 1]) opts.base = args[++i];
    else if (a === '--people' && args[i + 1]) opts.people = parseInt(args[++i], 10);
    else if (a === '--agents' && args[i + 1]) opts.agents = parseInt(args[++i], 10);
    else if (a === '--people-creds' && args[i + 1]) opts.peopleCreds = args[++i];
    else if (a === '--agent-creds' && args[i + 1]) opts.agentCreds = args[++i];
    else if (a === '--admin-creds' && args[i + 1]) opts.adminCreds = args[++i];
    else if (a === '--manifest' && args[i + 1]) opts.manifest = args[++i];
    else if (a === '--ramp' && args[i + 1]) opts.ramp = args[++i];
    else if (a === '--step-min' && args[i + 1]) opts.stepMin = parseFloat(args[++i]);
    else if (a === '--hold-min' && args[i + 1]) opts.holdMin = parseFloat(args[++i]);
    else if (a === '--shard' && args[i + 1]) opts.shard = args[++i];
    else if (a === '--out' && args[i + 1]) opts.out = args[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--merge' && args[i + 1]) opts.merge = args[++i];
  }
  return opts;
}

function computeShardSlice(total, shardStr) {
  const [shardIdx, shardCount] = shardStr.split('/').map((s) => parseInt(s, 10));
  if (!shardIdx || !shardCount || shardIdx < 1 || shardIdx > shardCount) {
    throw new Error(`Invalid shard specification: ${shardStr}. Expected format i/n (e.g. 1/2)`);
  }
  const perShard = Math.floor(total / shardCount);
  const rem = total % shardCount;
  const start = (shardIdx - 1) * perShard + Math.min(shardIdx - 1, rem);
  const count = perShard + (shardIdx <= rem ? 1 : 0);
  return { start, count, shardIdx, shardCount };
}

async function checkHealth(base) {
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/api/health`, {
      signal: AbortSignal.timeout(5000),
    });
    return res.status === 200;
  } catch {
    return false;
  }
}

async function getServedSha(base) {
  try {
    const res = await fetch(`${base.replace(/\/+$/, '')}/api/`, {
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 200) {
      const data = await res.json();
      return data?.build?.sha || data?.sha || 'unknown';
    }
  } catch {}
  return 'unknown';
}

function formatMarkdownTable(title, summaries) {
  const lines = [
    `### ${title}`,
    '',
    '| Key | Count | 2xx/3xx | 429s | Errors | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const s of summaries) {
    lines.push(
      `| \`${s.key}\` | ${s.count} | ${s.ok} | ${s.limited429} | ${s.errors} | ${s.okP50 ?? s.p50 ?? '-'} | ${s.okP95 ?? s.p95 ?? '-'} | ${s.okP99 ?? s.p99 ?? '-'} | ${s.okMax ?? s.max ?? '-'} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

async function buildAndSaveReport({ base, servedSha, runStartedUTC, runFinishedUTC, opts, abortReason, allSeries }) {
  const endpointSummaries = allSeries
    .filter((s) => s.kind === 'endpoint')
    .map(summarizeSeries)
    .sort((a, b) => (b.okP95 ?? 0) - (a.okP95 ?? 0));

  const pageSummaries = allSeries
    .filter((s) => s.kind === 'page')
    .map(summarizeSeries)
    .sort((a, b) => (b.okP95 ?? 0) - (a.okP95 ?? 0));

  const mdReport = [
    '# RelayHall Load Test Report (Item 25)',
    '',
    `- **Target Base URL**: \`${base}\``,
    `- **Served SHA**: \`${servedSha}\``,
    `- **Run Window UTC**: \`${runStartedUTC}\` to \`${runFinishedUTC}\``,
    `- **Configured Concurrency**: ${opts.people} people + ${opts.agents} agents (Shard \`${opts.shard}\`)`,
    `- **Abort Reason**: ${abortReason ? `⚠️ **${abortReason}**` : 'None (clean run)'}`,
    '',
    '## Slowest Pages (Ranked by p95 Latency)',
    '',
    formatMarkdownTable('Pages Latency', pageSummaries),
    '## Endpoint Latencies & Errors',
    '',
    formatMarkdownTable('API Endpoints', endpointSummaries),
  ].join('\n');

  await mkdir(resolve(opts.out), { recursive: true });
  const ts = Date.now();
  const rawPath = resolve(opts.out, `load-test-raw-${ts}.json`);
  const mdPath = resolve(opts.out, `load-test-report-${ts}.md`);

  await writeFile(rawPath, JSON.stringify({
    base,
    sha: servedSha,
    runStartedUTC,
    runFinishedUTC,
    opts,
    abortReason,
    series: allSeries,
    endpoints: endpointSummaries,
    pages: pageSummaries,
  }, null, 2));

  await writeFile(mdPath, mdReport, 'utf8');

  console.log('\n' + '='.repeat(70));
  console.log(`Results saved to:\n- JSON: ${rawPath}\n- Markdown: ${mdPath}`);
  console.log('='.repeat(70));
  console.log('\nSummary:\n' + mdReport);
}

async function main() {
  const opts = parseArgs();

  if (opts.merge) {
    const files = opts.merge.split(',').map((s) => s.trim()).filter(Boolean);
    const docs = await Promise.all(files.map((f) => readJsonFile(f)));
    const allSeries = mergeSeries(docs.map((d) => d.series || []));
    const base = docs[0]?.base || opts.base;
    const servedSha = docs[0]?.sha || 'unknown';
    const runStartedUTC = docs.map((d) => d.runStartedUTC).filter(Boolean).sort()[0] || new Date().toISOString();
    const runFinishedUTC = docs.map((d) => d.runFinishedUTC).filter(Boolean).sort().slice(-1)[0] || new Date().toISOString();
    const aborts = docs.map((d) => d.abortReason).filter(Boolean);
    const mergeOpts = {
      ...opts,
      people: docs[0]?.opts?.people ?? opts.people,
      agents: docs[0]?.opts?.agents ?? opts.agents,
      shard: `merged (${docs.length} shards)`,
    };
    await buildAndSaveReport({
      base,
      servedSha,
      runStartedUTC,
      runFinishedUTC,
      opts: mergeOpts,
      abortReason: aborts.length ? aborts.join('; ') : null,
      allSeries,
    });
    return;
  }
  console.log('='.repeat(70));
  console.log('RelayHall Load Test Harness (Item 25: 50 people + 20 agents)');
  console.log(`Target: ${opts.base}`);
  console.log(`Concurrency target: ${opts.people} people + ${opts.agents} agents (Shard ${opts.shard})`);
  console.log('='.repeat(70));

  // Preflight health check
  const healthy = await checkHealth(opts.base);
  if (!healthy) {
    console.error(`FATAL: Health check failed against ${opts.base}/api/health. Aborting.`);
    process.exit(1);
  }
  const servedSha = await getServedSha(opts.base);
  console.log(`Health check: OK (served sha: ${servedSha})`);

  // Load credentials
  let peopleCredsList = [];
  if (opts.peopleCreds) {
    try {
      const data = await readJsonFile(opts.peopleCreds);
      peopleCredsList = Array.isArray(data) ? data : (data.accounts || data.people || []);
    } catch (e) {
      console.warn(`Warning: Could not read people credentials file: ${e.message}`);
    }
  }

  let agentCredsList = [];
  if (opts.agentCreds) {
    try {
      const data = await readJsonFile(opts.agentCreds);
      agentCredsList = Array.isArray(data) ? data : (data.agents || data.credentials || []);
    } catch (e) {
      console.warn(`Warning: Could not read agent credentials file: ${e.message}`);
    }
  }

  let taskIdPool = [];
  if (opts.manifest) {
    try {
      const mData = await readJsonFile(opts.manifest);
      taskIdPool = Array.isArray(mData?.tasks) ? mData.tasks : [];
    } catch (e) {
      console.warn(`Warning: Could not read manifest file: ${e.message}`);
    }
  }

  // Calculate sharded VUs
  const peopleSlice = computeShardSlice(opts.people, opts.shard);
  const agentSlice = computeShardSlice(opts.agents, opts.shard);
  console.log(`This shard (${opts.shard}) runs: ${peopleSlice.count} people, ${agentSlice.count} agents`);

  const recorder = new Recorder();
  const abortController = new AbortController();
  setMaxListeners(2000, abortController.signal);
  const stageRef = { stage: 0 };
  const runStartedUTC = new Date().toISOString();

  // Watchdog & Abort Guard: polls /api/health every 10s, aborts if error rate > 5%
  let abortReason = null;
  const watchdogInterval = setInterval(async () => {
    const ok = await checkHealth(opts.base);
    if (!ok) {
      abortReason = 'Health check /api/health failed during run';
      console.error(`\n[ABORT GUARD] ${abortReason}! Stopping test immediately.`);
      abortController.abort();
      return;
    }
    const rates = recorder.windowRates(30000);
    if (rates.total > 50 && rates.errorRate > 0.05) {
      abortReason = `Non-429 error rate exceeded 5% (${(rates.errorRate * 100).toFixed(1)}% over last 30s)`;
      console.error(`\n[ABORT GUARD] ${abortReason}! Stopping test immediately.`);
      abortController.abort();
    }
  }, 10_000);

  // Ramp schedule
  const rampSteps = opts.dryRun
    ? [2]
    : opts.ramp.split(',').map((s) => parseInt(s.trim(), 10));
  const stepDurationMs = opts.dryRun ? 15_000 : opts.stepMin * 60_000;
  const holdDurationMs = opts.dryRun ? 15_000 : opts.holdMin * 60_000;

  const vuPromises = [];
  const activeClients = [];

  try {
    for (let sIdx = 0; sIdx < rampSteps.length; sIdx += 1) {
      stageRef.stage = sIdx;
      const targetPeople = Math.min(peopleSlice.count, Math.round((rampSteps[sIdx] / opts.people) * peopleSlice.count));
      const targetAgents = Math.min(agentSlice.count, Math.round((rampSteps[sIdx] / opts.people) * agentSlice.count));
      console.log(`\n>>> Stage ${sIdx + 1}/${rampSteps.length}: ramping to ${targetPeople} people + ${targetAgents} agents...`);

      // Spawn people VUs
      while (activeClients.filter((c) => c.kind === 'person').length < targetPeople) {
        const vuId = activeClients.filter((c) => c.kind === 'person').length;
        const cred = peopleCredsList[peopleSlice.start + vuId] || {};
        const client = new Client({
          base: opts.base,
          recorder,
          userAgent: `relayhall-loadtest-person-${vuId}`,
          stageRef,
        });
        activeClients.push({ kind: 'person', client });
        vuPromises.push(
          simulatePerson({
            client,
            account: cred.account,
            password: cred.password,
            taskIdPool,
            signal: abortController.signal,
            stageRef,
          })
        );
      }

      // Spawn agent VUs
      while (activeClients.filter((c) => c.kind === 'agent').length < targetAgents) {
        const vuId = activeClients.filter((c) => c.kind === 'agent').length;
        const bearer = agentCredsList[agentSlice.start + vuId] || null;
        const client = new Client({
          base: opts.base,
          recorder,
          bearer,
          userAgent: `relayhall-loadtest-agent-${vuId}`,
          stageRef,
        });
        activeClients.push({ kind: 'agent', client });
        vuPromises.push(
          simulateAgent({
            client,
            taskIdPool,
            signal: abortController.signal,
            stageRef,
          })
        );
      }

      const isLast = sIdx === rampSteps.length - 1;
      const duration = isLast ? holdDurationMs : stepDurationMs;
      console.log(`Holding stage ${sIdx + 1} for ${(duration / 1000).toFixed(0)}s...`);

      const stepStart = Date.now();
      while (Date.now() - stepStart < duration && !abortController.signal.aborted) {
        await sleep(2000);
        const rates = recorder.windowRates(10000);
        process.stdout.write(
          `\r[Progress] Requests: ${rates.total} (last 10s) | 429s: ${rates.limited} | Errors: ${rates.errors}   `
        );
      }
      if (abortController.signal.aborted) break;
    }
  } finally {
    clearInterval(watchdogInterval);
    abortController.abort();
    for (const c of activeClients) c.client.stopped = true;
    await Promise.allSettled(vuPromises);
  }

  const runFinishedUTC = new Date().toISOString();
  console.log(`\n\nRun complete: ${runStartedUTC} to ${runFinishedUTC}`);

  await buildAndSaveReport({ base: opts.base, servedSha, runStartedUTC, runFinishedUTC, opts, abortReason, allSeries: recorder.toJSON() });
}

main().catch((err) => {
  console.error('Fatal load test error:', err);
  process.exit(1);
});
