import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The reporter appends one line per case; a full run starts from a clean file.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
await rm(path.join(root, 'logos/resources/verify/test-results.jsonl'), { force: true });
console.log('Cleared test-results.jsonl');
