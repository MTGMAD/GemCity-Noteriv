import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const testsDir = path.join(process.cwd(), 'tests');
const filter = process.argv[2] ?? '';
const files = fs
  .readdirSync(testsDir)
  .filter((f) => f.endsWith('.test.cjs') && (!filter || f.includes(filter)))
  .sort();

if (files.length === 0) {
  console.error('No test files found.');
  process.exit(1);
}

// Ensure main.js is freshly built before running tests
execFileSync(process.execPath, ['esbuild.config.mjs', 'production'], { stdio: 'inherit' });

let passed = 0;
let failed = 0;

for (const file of files) {
  console.log(`\n── ${file} ──`);
  try {
    const out = execFileSync(process.execPath, [path.join(testsDir, file)], {
      encoding: 'utf8',
    });
    process.stdout.write(out);
    passed += (out.match(/^PASS /gm) ?? []).length;
  } catch (error) {
    if (error.stdout) process.stdout.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    passed += ((error.stdout ?? '').match(/^PASS /gm) ?? []).length;
    failed += Math.max(1, ((error.stdout ?? '').match(/^FAIL /gm) ?? []).length);
  }
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
