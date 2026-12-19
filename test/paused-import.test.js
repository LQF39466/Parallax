import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { app } from '../src/server.js';

test('JSONL can import one paused Job without any paid preflight dispatch', async () => {
  const store = new Store(':memory:');
  let calls = 0;
  const scheduler = new Scheduler(store, { call: async () => { calls++; throw Error('must not dispatch'); } });
  const server = app(store, scheduler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/jobs`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-ndjson' },
      body: JSON.stringify({ startPaused: true, submissionKey: 'paused-import-test', config: { provider: 'deepseek', model: 'test' } }) + '\n' +
        JSON.stringify({ id: 'q1', prompt: 'hello' }) + '\n',
    });
    assert.equal(response.status, 201);
    const { id } = await response.json();
    assert.equal(store.summary(id).state, 'paused');
    await scheduler.tick();
    assert.equal(calls, 0);
    assert.equal(store.summary(id).counts.queued, 1);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.db.close();
  }
});

test('invalid startPaused cannot silently dispatch work', () => {
  const store = new Store(':memory:');
  try {
    assert.throws(() => store.begin({ startPaused: 'true', config: { provider: 'deepseek', model: 'test' } }), /startPaused/);
    assert.equal(store.jobs().length, 0);
  } finally { store.db.close(); }
});
