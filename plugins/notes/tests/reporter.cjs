'use strict';
// OpenLogos reporter: every executed case appends one JSONL record to
// logos/resources/verify/test-results.jsonl (see logos/spec/test-results.md).
const fs = require('node:fs');
const path = require('node:path');

const RESULT_PATH = path.resolve(__dirname, '../../../logos/resources/verify/test-results.jsonl');

function record(id, status, durationMs, error) {
  const row = { id, status, duration_ms: durationMs, timestamp: new Date().toISOString(), scenario: 'S01' };
  if (status === 'fail') row.error = String(error ?? 'unknown failure');
  fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });
  fs.appendFileSync(RESULT_PATH, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

// Wraps a node:test case and reports its outcome under the OpenLogos case ID.
function reported(test, id, name, fn) {
  test(name, async t => {
    const started = Date.now();
    try {
      await fn(t);
      record(id, 'pass', Date.now() - started);
    } catch (error) {
      record(id, 'fail', Date.now() - started, error?.stack ?? error);
      throw error;
    }
  });
}
module.exports = { reported, record, RESULT_PATH };
