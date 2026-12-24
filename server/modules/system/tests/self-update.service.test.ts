import assert from 'node:assert/strict';
import test from 'node:test';

import { createSelfUpdateService } from '../self-update.service.js';

type Dependencies = Parameters<typeof createSelfUpdateService>[0];

/** Lets everything queued on already settled promises run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function createHarness(overrides: Partial<Dependencies> = {}) {
  const live = { sessions: 0, terminals: 0 };
  let restarts = 0;
  let nextPoll: (() => void) | null = null;
  const service = createSelfUpdateService({
    isSupported: () => true,
    stage: async (onOutput) => {
      onOutput('installed');
      return '1.0.0-fork.2';
    },
    getLiveWork: () => ({ ...live }),
    restart: async () => {
      restarts += 1;
    },
    wait: () => new Promise((resolve) => {
      nextPoll = resolve;
    }),
    logInfo: () => undefined,
    logError: () => undefined,
    ...overrides,
  });
  return {
    service,
    live,
    restartCount: () => restarts,
    async poll(times: number) {
      for (let count = 0; count < times; count += 1) {
        await settle();
        nextPoll?.();
      }
      await settle();
    },
  };
}

test('an update never restarts while a session or terminal is in use', async () => {
  const { service, live, poll, restartCount } = createHarness();
  live.sessions = 1;
  service.start();
  await poll(50);
  assert.equal(service.getStatus().phase, 'waiting');

  live.sessions = 0;
  live.terminals = 1;
  await poll(50);
  assert.equal(restartCount(), 0);

  live.terminals = 0;
  await poll(10);
  assert.equal(restartCount(), 1);
});

test('work that starts again in a quiet moment starts the wait over', async () => {
  const { service, live, poll, restartCount } = createHarness();
  live.sessions = 1;
  service.start();
  await poll(1);
  live.sessions = 0;
  await poll(3);
  live.sessions = 1;
  await poll(1);
  live.sessions = 0;
  await poll(4);
  assert.equal(restartCount(), 0);
  await poll(1);
  assert.equal(restartCount(), 1);
});

test('restartNow skips the wait, and only works while one is on', async () => {
  const { service, live, poll, restartCount } = createHarness();
  assert.equal(service.restartNow(), false);
  live.sessions = 2;
  service.start();
  await settle();
  assert.equal(service.restartNow(), true);
  await poll(1);
  assert.equal(restartCount(), 1);
});

test('a second start joins the update under way', async () => {
  let stages = 0;
  const { service } = createHarness({
    stage: () => {
      stages += 1;
      return new Promise(() => undefined);
    },
  });
  service.start();
  assert.equal(service.start().phase, 'installing');
  assert.equal(stages, 1);
});

test('a failed install is reported, restarts nothing and can be tried again', async () => {
  const { service, restartCount } = createHarness({
    stage: async () => {
      throw new Error('disk full');
    },
  });
  service.start();
  await settle();
  assert.equal(service.getStatus().phase, 'failed');
  assert.equal(service.getStatus().error, 'disk full');
  assert.equal(restartCount(), 0);
  assert.equal(service.start().phase, 'installing');
});
