import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 上报器每执行一个用例就追加一行；完整跑一轮之前先清空结果文件。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
await rm(path.join(root, 'logos/resources/verify/test-results.jsonl'), { force: true });
console.log('Cleared test-results.jsonl');
