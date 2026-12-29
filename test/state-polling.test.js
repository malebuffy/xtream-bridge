import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStatePolling } from '../public/state-polling.js';

const offline = () => Object.assign(new Error('Failed to fetch'), { retryable: true });

function harness(load) {
  const timers = new Map(), applied = [], connected = [], errors = [];
  const polling = createStatePolling({
    load,
    isActive: snapshot => snapshot.active,
    apply: snapshot => applied.push(snapshot),
    connection: online => connected.push(online),
    onError: error => errors.push(error),
    setTimer: (fn, delay) => { timers.set(fn, delay); return fn; },
    clearTimer: fn => timers.delete(fn),
  });
  return {
    ...polling, timers, applied, connected, errors,
    async tick(expectedDelay) {
      assert.equal(timers.size, 1);
      const [[fn, delay]] = timers;
      assert.equal(delay, expectedDelay);
      timers.delete(fn);
      await fn();
    },
  };
}

test('a transient disconnect does not stop progress polling, and completion stops it', async () => {
  const running = { active: true, checked: 1 }, complete = { active: false, checked: 2 };
  const responses = [running, offline(), offline(), complete];
  const state = harness(async () => {
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  });
  await state.refresh();
  await state.tick(1500);
  assert.deepEqual(state.applied, [running]);
  await state.tick(1500);
  await state.tick(3000);
  assert.deepEqual(state.connected, [true, false, false, true]);
  assert.deepEqual(state.applied, [running, complete]);
  assert.equal(state.timers.size, 0);
  assert.deepEqual(state.errors, []);
});

test('retry follows a submitted background request even if the last state was idle', async () => {
  const idle = { active: false }, running = { active: true };
  const responses = [idle, offline(), running];
  const state = harness(async () => {
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  });
  await state.refresh();
  await state.refresh({ followRequest: true });
  await state.tick(1500);
  assert.deepEqual(state.applied, [idle, running]);
  state.stop();
  assert.equal(state.timers.size, 0);
});

test('sign-out and newer responses invalidate late status requests', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const latest = { active: false };
  const responses = [promise, latest, promise];
  const state = harness(() => responses.shift());
  const old = state.refresh();
  await state.refresh();
  const after = state.refresh();
  state.stop();
  resolve({ active: true });
  await Promise.all([old, after]);
  assert.deepEqual(state.applied, [latest]);
  assert.equal(state.timers.size, 0);
});
