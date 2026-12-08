'use strict';
// OpenLogos 上报器：每个执行的用例向 logos/resources/verify/test-results.jsonl
// 追加一条 JSONL 记录（格式见 logos/spec/test-results.md）。
const fs = require('node:fs');
const path = require('node:path');

const RESULT_PATH = path.resolve(__dirname, '../../../logos/resources/verify/test-results.jsonl');

function record(id, status, durationMs, error) {
  const row = { id, status, duration_ms: durationMs, timestamp: new Date().toISOString(), scenario: 'S01' };
  if (status === 'fail') row.error = String(error ?? 'unknown failure');
  fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });
  fs.appendFileSync(RESULT_PATH, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

// 包装一个 node:test 用例，并按 OpenLogos 用例 ID 上报执行结果。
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
