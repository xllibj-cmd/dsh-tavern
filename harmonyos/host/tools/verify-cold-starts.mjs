#!/usr/bin/env node
// Fresh-process acceptance only. No install/uninstall, credentials or raw status reads.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function assessColdStarts(samples, budgetMs = 60000, required = 5) {
  const bootIds = samples.map((sample) => sample.bootId);
  const launchIds = samples.map((sample) => sample.coldStartId);
  return (
    samples.length === required &&
    new Set(bootIds).size === required &&
    new Set(launchIds).size === required &&
    samples.every(
      (sample) =>
        sample.status === 'passed' &&
        typeof sample.bootId === 'string' &&
        sample.bootId !== '' &&
        sample.stage === 'ready' &&
        typeof sample.coldStartId === 'string' &&
        sample.coldStartId !== '' &&
        sample.metricsColdStartId === sample.coldStartId &&
        sample.processStopped === true &&
        sample.processStarted === true &&
        sample.frontendReady === true &&
        sample.manualReconnect === false &&
        Number.isFinite(sample.elapsedMs) &&
        sample.elapsedMs >= 0 &&
        sample.elapsedMs <= budgetMs,
    )
  );
}

// Injectable command/clock boundary keeps regression tests entirely off-device.
export async function collectColdStart({
  shell,
  appShell,
  coldStartId,
  verificationNamespace,
  budgetMs = 60000,
  now = () => performance.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (verificationNamespace !== undefined && verificationNamespace !== 'reliability-v1')
    throw Error('Invalid verification namespace');
  if (typeof coldStartId !== 'string' || !/^[A-Za-z0-9-]+$/.test(coldStartId)) throw Error('Invalid coldStartId');
  const bundle = 'io.github.flizzywine.dshtavern.host';
  const files =
    'data/storage/el2/base/haps/entry/files' +
    (verificationNamespace === 'reliability-v1' ? '/reliability-verification-v1' : '');
  const sample = {
    status: 'timeout',
    coldStartId,
    ...(verificationNamespace === 'reliability-v1' ? { verificationNamespace } : {}),
    elapsedMs: budgetMs,
    frontendReady: false,
    manualReconnect: false,
    processStopped: false,
    processStarted: false,
  };
  const pids = () => {
    // pidof exits 1 for no matches; other failures must not masquerade as absence.
    const value = shell(`pidof ${bundle} || [ "$?" -eq 1 ]`).trim();
    if (value && !/^[1-9][0-9]*(?:\s+[1-9][0-9]*)*$/.test(value)) throw Error('Invalid pidof response');
    return value ? value.split(/\s+/).sort().join(' ') : '';
  };
  try {
    shell(`aa force-stop ${bundle}`);
    const stopping = now();
    while (true) {
      const current = pids();
      if (now() - stopping > 7000) return { ...sample, status: 'failed', reason: 'process-stop-not-confirmed' };
      if (!current) {
        sample.processStopped = true;
        break;
      }
      if (now() - stopping >= 7000) return { ...sample, status: 'failed', reason: 'process-stop-not-confirmed' };
      await sleep(500);
    }
  } catch {
    return { ...sample, status: 'failed', reason: 'process-stop-not-confirmed' };
  }

  const started = now();
  let processId = '';
  try {
    const startResult = shell(
      `aa start -a EntryAbility -b ${bundle} --ps harmonyColdStartId ${coldStartId}` +
        (verificationNamespace === 'reliability-v1' ? ' --ps harmonyVerificationNamespace reliability-v1' : ''),
    );
    if (!startResult.includes('start ability successfully')) throw Error('Ability did not start');
  } catch {
    return { ...sample, status: 'failed', elapsedMs: now() - started, reason: 'ability-start-failed' };
  }

  while (now() - started <= budgetMs) {
    let current;
    try {
      current = pids();
    } catch {
      return { ...sample, status: 'failed', elapsedMs: now() - started, reason: 'process-lookup-failed' };
    }
    if (processId && current !== processId) {
      return { ...sample, status: 'failed', elapsedMs: now() - started, reason: 'process-ended-or-replaced' };
    }
    if (current) {
      processId = current;
      sample.processStarted = true;
      sample.processIds = current.split(' ');
      try {
        const latest = appShell(`ls -td ${files}/host-* | head -1`).trim();
        if (new RegExp('^' + files + '/host-[0-9]+$').test(latest)) {
          // Read only allowlisted metrics. Directory age is not launch identity.
          const metrics = JSON.parse(appShell(`cat ${latest}/boot-metrics.json`));
          const elapsedMs = now() - started;
          if (elapsedMs > budgetMs) break;
          if (metrics.coldStartId === coldStartId) {
            const receipt = {
              ...sample,
              elapsedMs,
              metricsColdStartId: metrics.coldStartId,
              stage: metrics.stage,
              bootId: metrics.timing?.bootId,
            };
            if (metrics.status === 'failed' || metrics.status === 'stopped') {
              return { ...receipt, status: 'failed', reason: 'host-' + metrics.status };
            }
            if (
              metrics.status === 'passed' &&
              metrics.stage === 'ready' &&
              metrics.timing?.frontendReady === true &&
              typeof metrics.timing.bootId === 'string' &&
              metrics.timing.bootId !== ''
            ) {
              // The metrics read must not hide an exit/replacement of this process.
              if (pids() !== processId || now() - started > budgetMs) break;
              return {
                ...receipt,
                status: 'passed',
                elapsedMs: now() - started,
                frontendReady: true,
                nodeToFrontendMs: metrics.timing.firstFrontendReadyMs,
                stages: metrics.timing.stages,
                runtime: metrics.runtime,
              };
            }
          }
        }
      } catch {
        /* Missing/partial metrics or transient listing failure: poll, never accept stale data. */
      }
    }
    await sleep(500);
  }
  return { ...sample, elapsedMs: now() - started };
}

async function main() {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const index = args.indexOf(name);
    return index < 0 ? fallback : args[index + 1];
  };
  const namespaceFlags = args.filter((arg) => arg === '--verification-namespace').length;
  const verificationNamespace = option('--verification-namespace', undefined);
  if (namespaceFlags > 1 || (namespaceFlags === 1 && verificationNamespace !== 'reliability-v1')) {
    throw Error('Invalid verification namespace');
  }
  const hdc = option('--hdc', process.env.HDC);
  if (!hdc || !path.isAbsolute(hdc)) throw Error('Supply an absolute --hdc path');
  const runs = Number(option('--runs', '5'));
  const budgetMs = Number(option('--budget-ms', '60000'));
  if (
    !Number.isInteger(runs) ||
    runs < 1 ||
    runs > 5 ||
    !Number.isFinite(budgetMs) ||
    budgetMs <= 0 ||
    budgetMs > 240000
  )
    throw Error('Invalid runs/budget');
  const bundle = 'io.github.flizzywine.dshtavern.host';
  const shell = (command) => execFileSync(hdc, ['shell', command], { encoding: 'utf8', timeout: 7000 }).trim();
  const appShell = (command) =>
    execFileSync(hdc, ['shell', '-b', bundle, command], { encoding: 'utf8', timeout: 7000 }).trim();
  const samples = [];
  for (let index = 0; index < runs; index++) {
    const result = await collectColdStart({
      shell,
      appShell,
      coldStartId: randomUUID(),
      budgetMs,
      verificationNamespace,
    });
    samples.push(result);
    console.log(`cold-start ${index + 1}/${runs}: ${result.status} ${result.elapsedMs}ms`);
  }
  const report = {
    schema: 1,
    ...(verificationNamespace ? { verificationNamespace } : {}),
    measuredAt: new Date().toISOString(),
    budgetMs,
    requiredRuns: 5,
    clock:
      'developer-host monotonic, before aa start through matching coldStartId ready receipt; stopped/live PID verified',
    accepted: budgetMs === 60000 && assessColdStarts(samples, budgetMs, 5),
    samples,
  };
  const output = path.resolve(option('--output', 'output/harmonyos-toolchain/cold-starts.json'));
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log('Five-start acceptance: ' + (report.accepted ? 'PASS' : 'NOT PASSED'));
  if (!report.accepted) process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
