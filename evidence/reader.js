import { validateEvent } from './schema.js';
import { scanJsonl } from './jsonl.js';

export async function scanJournal(file, { onEvent = async () => {} } = {}) {
  const reasons = [];
  const base = await scanJsonl(file, {
    onRecord: async (event, meta) => {
      const eventReasons = validateEvent(event);
      if (eventReasons.length) reasons.push({ line: meta.line, reasons: eventReasons });
      else await onEvent(event, meta);
    }
  });
  return { ...base, reasons };
}

// Collection remains available for small callers and backwards compatibility.
// Large report paths use scanJournal instead.
export async function readJournal(file, { collectEvents = true } = {}) {
  const events = [];
  const diagnostics = await scanJournal(file, { onEvent: async (event) => { if (collectEvents) events.push(event); } });
  if (collectEvents) events.sort((a, b) => a.seq - b.seq);
  return { events, diagnostics };
}
