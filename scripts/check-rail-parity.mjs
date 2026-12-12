#!/usr/bin/env node
// Parity between this repo's rail/_ops_incentiv.cjs, its pin (rail/PARITY.json) and, optionally, a monorepo checkout.
//   node scripts/check-rail-parity.mjs                 pin check only (CI)
//   node scripts/check-rail-parity.mjs <monorepo dir>  pin check + byte-for-byte compare with the monorepo copy
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const pin = JSON.parse(fs.readFileSync(path.join(root, 'rail', 'PARITY.json'), 'utf8'));
const here = sha(path.join(root, pin.file));
let bad = 0;
if (here !== pin.sha256) { console.error(`MISMATCH ${pin.file} is ${here}, PARITY.json pins ${pin.sha256}`); bad = 1; }
else console.log(`ok   ${pin.file} matches its pin ${here.slice(0, 16)}`);
const mono = process.argv[2];
if (mono) {
  const other = path.join(mono, pin.monorepo_path);
  if (!fs.existsSync(other)) { console.error(`MISSING ${other}`); bad = 1; }
  else {
    const o = sha(other);
    if (o !== here) { console.error(`DRIFT monorepo copy ${o} differs from ${here}`); bad = 1; }
    else console.log(`ok   monorepo copy is byte-identical`);
  }
}
process.exitCode = bad;
