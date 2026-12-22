// make.fun entrypoint: copy the sealed predicted.gg bind receipt
// (PREDICTED.json at the repo root) to the grader's output directory.
//
// Run by the make.fun harness as: main.ts (Node/Bun, standard library only).
//   MAKEFUN_OUTPUT_DIR overrides /output when set (local runs).

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const src = join(here, 'PREDICTED.json');
if (!existsSync(src)) {
  process.stderr.write('entrypoint: PREDICTED.json missing at repo root\n');
  process.exit(2);
}
const out = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(out, { recursive: true });
copyFileSync(src, join(out, 'PREDICTED.json'));
process.stdout.write(`entrypoint: copied PREDICTED.json to ${join(out, 'PREDICTED.json')}\n`);
