// Quant study, step 2 on every core: starts one run.ts shard per core (leaving two free) and waits for all.
//   node scripts/quantStudy/runAll.mjs <dataDir> <outDir>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

const [dataDir, outDir] = process.argv.slice(2);
if (!dataDir || !outDir) throw new Error('usage: runAll.mjs <dataDir> <outDir>');
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const shards = Math.max(1, os.cpus().length - 2);
const t0 = Date.now();
const codes = await Promise.all(
  Array.from({ length: shards }, (_, k) =>
    new Promise((resolve) => {
      const p = spawn('npx', ['vite-node', 'scripts/quantStudy/run.ts', dataDir, outDir, String(k), String(shards)], { stdio: ['ignore', 'pipe', 'inherit'], shell: true });
      p.stdout.on('data', (d) => {
        const line = String(d).trim().split('\n').pop();
        if (line && /finished/.test(line)) console.log(line);
      });
      p.on('close', resolve);
    }),
  ),
);
console.log(`${shards} shards done in ${Math.round((Date.now() - t0) / 1000)} s; failures: ${codes.filter((c) => c !== 0).length}`);
process.exit(codes.some((c) => c !== 0) ? 1 : 0);
