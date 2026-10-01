import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createCompactDatabaseCopy } from '../storage/compact_database_copy.js';

const value = (name, fallback) => process.argv.find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1) ?? fallback;
const number = (name, fallback) => {
  const parsed = Number(value(name, fallback));
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer.`);
  return parsed;
};

const sourceFile = resolve(value('--source', 'data/arbpulse.sqlite'));
const targetFile = resolve(value('--target', 'data/arbpulse.compact-candidate.sqlite'));
if (!existsSync(sourceFile)) throw new Error(`Source database not found: ${sourceFile}`);

const result = createCompactDatabaseCopy({
  sourceFile,
  targetFile,
  quotes: number('--quotes', 250_000),
  orderbooks: number('--orderbooks', 250_000),
  onProgress: ({ table, copied }) => process.stderr.write(`compact-copy ${table}: ${copied}\n`)
});
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
