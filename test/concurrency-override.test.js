import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';

test('explicit provider startup concurrency takes effect immediately and retains cooldown', () => {
  const old = process.env.PROVIDER_CONCURRENCY_OVERRIDES;
  const store = new Store(':memory:');
  try {
    process.env.PROVIDER_CONCURRENCY_OVERRIDES = JSON.stringify({ deepseek: 5, mimo: 5 });
    store.run('INSERT INTO controls VALUES(?,?)', 'deepseek', JSON.stringify({ version: 2, mode: 'adaptive', cap: 1, interval: 2000, cooldown: 0 }));
    store.run('INSERT INTO controls VALUES(?,?)', 'mimo', JSON.stringify({ version: 2, mode: 'adaptive', cap: 1, interval: 2000, cooldown: 20000 }));
    const scheduler = new Scheduler(store, { globalMax: 10, probeMax: 5, probeInterval: 250, clock: () => 10000 });
    assert.equal(scheduler.control('deepseek').cap, 5);
    assert.equal(scheduler.control('deepseek').interval, 250);
    assert.equal(scheduler.control('mimo').cap, 5);
    assert.equal(scheduler.control('mimo').cooldown, 20000);
    assert.equal(scheduler.control('mimo').interval, 2000);
    assert.ok(scheduler.control('mimo').next >= 20000);
  } finally {
    store.db.close();
    if (old === undefined) delete process.env.PROVIDER_CONCURRENCY_OVERRIDES;
    else process.env.PROVIDER_CONCURRENCY_OVERRIDES = old;
  }
});

test('provider overrides cannot exceed the configured concurrency ceiling', () => {
  const old = process.env.PROVIDER_CONCURRENCY_OVERRIDES;
  const store = new Store(':memory:');
  try {
    process.env.PROVIDER_CONCURRENCY_OVERRIDES = JSON.stringify({ deepseek: 6 });
    assert.throws(() => new Scheduler(store, { globalMax: 10, probeMax: 5 }), /PROVIDER_CONCURRENCY_OVERRIDES/);
  } finally {
    store.db.close();
    if (old === undefined) delete process.env.PROVIDER_CONCURRENCY_OVERRIDES;
    else process.env.PROVIDER_CONCURRENCY_OVERRIDES = old;
  }
});
