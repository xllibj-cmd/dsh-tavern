import test from 'node:test';
import assert from 'node:assert/strict';
import { assessColdStarts, collectColdStart } from '../harmonyos/host/tools/verify-cold-starts.mjs';
const pass = index => ({ status: 'passed', stage: 'ready', bootId: 'boot-' + index,
  coldStartId: 'launch-' + index, metricsColdStartId: 'launch-' + index,
  processStopped: true, processStarted: true,
  frontendReady: true, manualReconnect: false, elapsedMs: 60000 });
test('cold-start acceptance requires five distinct mounted/connected boots, each at most 60 seconds', () => {
  const samples = Array.from({ length: 5 }, (_, index) => pass(index));
  assert.equal(assessColdStarts(samples), true);
  assert.equal(assessColdStarts(samples.slice(1)), false);
  for (const change of [{ elapsedMs: 60001 }, { elapsedMs: NaN }, { elapsedMs: -1 }, { frontendReady: false }, { manualReconnect: true }, { status: 'timeout' }, { status: 'stopped' }, { stage: 'stopped' },
    { metricsColdStartId: 'stale-launch' }, { metricsColdStartId: undefined },
    { coldStartId: 'launch-1', metricsColdStartId: 'launch-1' },
    { processStopped: false }, { processStarted: false }, { bootId: 'boot-1' }]) {
    assert.equal(assessColdStarts([{ ...samples[0], ...change }, ...samples.slice(1)]), false, JSON.stringify(change));
  }
});

// HDC and the clock are synthetic: no device, status/user files or real sleeps.
function fixture({ metrics = [], stopPids = [''], startPids = ['4321'], listFailures = 0,
  metricReadMs = 0, coldStartId = 'launch-current' } = {}) {
  let time = 0, started = false, stopIndex = 0, pidIndex = 0, metricIndex = 0;
  const commands = [], reads = [];
  return {
    commands, reads,
    options: {
      coldStartId, budgetMs: 60000, now: () => time,
      sleep: async ms => { time += ms; },
      shell(command) {
        commands.push(command);
        if (command.startsWith('aa force-stop ')) return 'stop ability successfully';
        if (command.startsWith('pidof ')) {
          const values = started ? startPids : stopPids;
          const index = started ? pidIndex++ : stopIndex++;
          return values[Math.min(index, values.length - 1)];
        }
        assert.equal(command, 'aa start -a EntryAbility -b io.github.flizzywine.dshtavern.host --ps harmonyColdStartId ' + coldStartId);
        started = true;
        return 'start ability successfully';
      },
      appShell(command) {
        reads.push(command);
        if (command.startsWith('ls -td ')) {
          if (listFailures-- > 0) throw Error('transient listing failure');
          return 'data/storage/el2/base/haps/entry/files/host-100';
        }
        assert.match(command, /^cat .*\/boot-metrics\.json$/);
        time += metricReadMs;
        const metric = metrics[Math.min(metricIndex++, metrics.length - 1)];
        return JSON.stringify(metric);
      }
    }
  };
}
const ready = (overrides = {}) => ({ status: 'passed', stage: 'ready', coldStartId: 'launch-current',
  timing: { bootId: 'boot-current', frontendReady: true }, ...overrides });

test('collector skips stale launch receipts after a listing failure and waits for this launch', async () => {
  const f = fixture({ listFailures: 1, metrics: [ready({ coldStartId: 'old-launch' }), ready()] });
  const sample = await collectColdStart(f.options);
  assert.equal(sample.status, 'passed');
  assert.equal(sample.metricsColdStartId, 'launch-current');
  assert.equal(sample.elapsedMs, 1000);
  assert.equal(sample.processStopped, true);
  assert.equal(sample.processStarted, true);
  assert.equal(f.reads.filter(cmd => cmd.startsWith('cat ')).length, 2);
});

test('collector never promotes stopped, wrong-stage, missing-id or stale-id metrics to passed', async () => {
  for (const metrics of [ready({ status: 'stopped' }), ready({ stage: 'authentication' }),
    ready({ coldStartId: undefined }), ready({ coldStartId: 'old-launch' })]) {
    const f = fixture({ metrics: [metrics] });
    const sample = await collectColdStart(f.options);
    assert.notEqual(sample.status, 'passed', JSON.stringify(metrics));
  }
});

test('collector confirms process absence before launch and requires a live new process', async () => {
  const stopped = fixture({ stopPids: ['111', '111'], metrics: [ready()] });
  assert.equal((await collectColdStart(stopped.options)).status, 'failed');
  assert.equal(stopped.commands.some(cmd => cmd.startsWith('aa start ')), false);
  const absent = fixture({ startPids: [''], metrics: [ready()] });
  assert.notEqual((await collectColdStart(absent.options)).status, 'passed');
  assert.equal(absent.reads.length, 0);
  const delayed = fixture({ stopPids: ['111', ''], startPids: ['', '4321'], metrics: [ready()] });
  assert.equal((await collectColdStart(delayed.options)).status, 'passed');
});

test('collector rejects pid lookup errors, process exit and process replacement', async () => {
  for (const startPids of [['4321', ''], ['4321', '9876'], ['pidof: command not found']]) {
    const f = fixture({ startPids, metrics: [ready()] });
    assert.notEqual((await collectColdStart(f.options)).status, 'passed');
  }
  const f = fixture({ stopPids: ['pidof: command not found'], metrics: [ready()] });
  assert.equal((await collectColdStart(f.options)).status, 'failed');
  assert.equal(f.commands.some(cmd => cmd.startsWith('aa start ')), false);
});

test('all command/read latency counts toward each launch 60-second deadline', async () => {
  const boundary = fixture({ metrics: [ready()], metricReadMs: 60000 });
  assert.equal((await collectColdStart(boundary.options)).status, 'passed');
  const late = fixture({ metrics: [ready()], metricReadMs: 60000.1 });
  const sample = await collectColdStart(late.options);
  assert.notEqual(sample.status, 'passed');
  assert.ok(sample.elapsedMs > 60000);
});

test('five independent collected launches are required; a single ready launch is insufficient', async () => {
  const samples = [];
  for (let index = 0; index < 5; index++) {
    const coldStartId = 'launch-' + index;
    const f = fixture({ coldStartId, metrics: [ready({ coldStartId,
      timing: { bootId: 'boot-' + index, frontendReady: true } })] });
    samples.push(await collectColdStart(f.options));
    assert.equal(assessColdStarts(samples), index === 4);
  }
});
