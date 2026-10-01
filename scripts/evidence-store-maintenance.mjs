import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EvidenceStoreMaintenance } from '../storage/evidence_store_maintenance.js';

const args = new Set(process.argv.slice(2));
const value = (name, fallback = null) => process.argv.find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1) ?? fallback;
const file = resolve(value('--file', 'data/arbpulse.sqlite'));
const apply = args.has('--apply');

if (!existsSync(file)) throw new Error(`Database not found: ${file}`);
const database = new DatabaseSync(file, apply ? {} : { readOnly: true });
const maintenance = new EvidenceStoreMaintenance({ database, databaseFile: file, directory: resolve(value('--archive-dir', 'data/evidence-archive')) });
try {
  const result = apply ? maintenance.runSlice() : maintenance.status();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally {
  database.close();
}
