import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const testsDir = resolve(__dirname, '..', 'tests');

const files = readdirSync(testsDir)
  .filter((name) => name.endsWith('.js'))
  .sort();

const failed = [];
for (const name of files) {
  console.log(`=== node tests/${name} ===`);
  const res = spawnSync(process.execPath, [join(testsDir, name)], {
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    failed.push(name);
  }
}

if (failed.length > 0) {
  console.error(`\nFailed JS test suites (${failed.length}): ${failed.join(', ')}`);
  process.exit(1);
}
console.log(`\nAll ${files.length} JS test suites passed.`);
