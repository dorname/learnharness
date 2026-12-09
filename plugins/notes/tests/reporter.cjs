'use strict';
// OpenLogos 上报器：每个执行的用例向 logos/resources/verify/test-results.jsonl
// 追加一条 JSONL 记录（格式见 logos/spec/test-results.md）。
const fs = require('node:fs');
const path = require('node:path');

const RESULT_PATH = path.resolve(__dirname, '../../../logos/resources/verify/test-results.jsonl');

// scenario 由用例 ID 推导：形如 (UT|ST)-S<两位数字>-<编号> 的 ID 取其中的 S<两位数字>
//（UT-S02-01 → S02）；不符合该形状的 ID 保持旧行为，上报为 S01。
// 任何形状的 ID 都照常上报，绝不因形状抛错或丢报。
function scenarioOf(id) {
  const matched = /^(?:UT|ST)-(S\d{2})-\d{2,3}$/.exec(String(id ?? ''));
  return matched ? matched[1] : 'S01';
}

function record(id, status, durationMs, error) {
  const row = { id, status, duration_ms: durationMs, timestamp: new Date().toISOString(), scenario: scenarioOf(id) };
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
