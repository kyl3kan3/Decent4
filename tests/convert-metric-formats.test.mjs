import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Exercise the CLI, including its final catch, without loading pg or the host environment.
const source = readFileSync(new URL('../convert-metric-formats.js', import.meta.url), 'utf8');
const isolated = source.replace(/^import pg from 'pg';$/m, '');
assert.notEqual(isolated, source);
const script = new vm.Script(isolated, { filename: 'convert-metric-formats.js' });

async function run(fail = [], rows = [
  { id: 1, type: 'weight' },
  { id: 2, type: 'Sleep Duration' },
  { id: 3, type: 'unmapped' },
  { id: 4, type: 'heart-rate' }
]) {
  const calls = [], updates = [], logs = [], errors = [];
  const process = { env: { DATABASE_URL: 'mock-only' }, exitCode: 0, exit(code) { this.exitCode = code; } };
  const record = op => {
    calls.push(op);
    if (fail.includes(op)) throw new Error(op);
  };
  const client = {
    async query(sql, params) {
      assert.equal(this, client);
      if (sql.startsWith('SELECT')) {
        record('read');
        return { rows };
      }
      if (sql.startsWith('UPDATE')) {
        assert.equal(sql, 'UPDATE health_metrics SET type = $1 WHERE id = $2');
        updates.push([...params]);
        record('write' + updates.length);
        return;
      }
      record(sql);
    },
    release(discard) {
      assert.equal(this, client);
      record(discard ? 'discard' : 'release');
    }
  };
  class Pool {
    constructor(options) {
      assert.equal(options.connectionString, 'mock-only');
    }
    async connect() { record('connect'); return client; }
    query() { assert.fail('pool.query can leave the transaction session'); }
    async end() { record('end'); }
  }
  await script.runInNewContext({
    pg: { Pool }, process,
    console: { log: line => logs.push(line), error: (...args) => errors.push(args) }
  });
  const completed = logs.some(line => line.includes('Migration completed.'));
  return { calls, updates, errors, completed, status: process.exitCode };
}

test('one client handles the full transaction and skips already converted or unknown types', async () => {
  const result = await run();
  assert.deepEqual(result.calls, ['connect', 'BEGIN', 'read', 'write1', 'write2', 'COMMIT', 'release', 'end']);
  assert.deepEqual(result.updates, [['Weight', 1], ['Heart Rate', 4]]);
  assert.deepEqual(result.errors, []);
  assert.equal(result.completed, true);
  assert.equal(result.status, 0);
});

test('an empty read commits without updates', async () => {
  const result = await run([], []);
  assert.deepEqual(result.calls, ['connect', 'BEGIN', 'read', 'COMMIT', 'release', 'end']);
  assert.equal(result.completed, true);
});

for (const [failure, order] of [
  ['connect', 'connect end'],
  ['BEGIN', 'connect BEGIN discard end'],
  ['read', 'connect BEGIN read ROLLBACK discard end'],
  ['write1', 'connect BEGIN read write1 ROLLBACK discard end'],
  ['write2', 'connect BEGIN read write1 write2 ROLLBACK discard end'],
  ['COMMIT', 'connect BEGIN read write1 write2 COMMIT ROLLBACK discard end'],
  ['release', 'connect BEGIN read write1 write2 COMMIT release end'],
  ['end', 'connect BEGIN read write1 write2 COMMIT release end']
]) {
  test(failure + ' failure exits unsuccessfully without claiming completion', async () => {
    const result = await run([failure]);
    assert.equal(result.calls.join(' '), order);
    assert.equal(result.status, 1);
    assert.equal(result.completed, false);
    assert.equal(result.errors.at(-1)[1].message, failure);
    assert.equal(result.errors.some(([line]) => line.includes('Verify the outcome')), failure === 'COMMIT');
  });
}

test('the original write error survives rollback, release and close failures', async () => {
  const failures = ['write2', 'ROLLBACK', 'discard', 'end'];
  const result = await run(failures);
  assert.deepEqual(result.calls, ['connect', 'BEGIN', 'read', 'write1', 'write2', 'ROLLBACK', 'discard', 'end']);
  assert.deepEqual(Array.from(result.errors.at(-1)[1].errors, err => err.message), failures);
  assert.equal(result.status, 1);
  assert.equal(result.completed, false);
});
