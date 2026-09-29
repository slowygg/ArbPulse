import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

// Processes one JSON object at a time.  The last non-blank line is held back so
// an interrupted final write can be distinguished from corruption in the middle.
export async function scanJsonl(file, { onRecord = async () => {}, onMalformed = null } = {}) {
  const diagnostics = { partialFinalLine: false, malformedLines: [] };
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  let pending = null;

  const process = async (item, isFinal) => {
    if (!item) return;
    try {
      await onRecord(JSON.parse(item.line), { file, line: item.lineNumber });
    } catch (error) {
      if (error instanceof SyntaxError) {
        if (isFinal) diagnostics.partialFinalLine = true;
        else diagnostics.malformedLines.push(item.lineNumber);
        await onMalformed?.({ file, line: item.lineNumber, error, final: isFinal });
        return;
      }
      throw error;
    }
  };

  for await (const line of lines) {
    lineNumber += 1;
    if (!line.trim()) continue;
    await process(pending, false);
    pending = { line, lineNumber };
  }
  await process(pending, true);
  return diagnostics;
}
