import { readJournal } from './reader.js'; import { validateEvent } from './schema.js';
const same = (left, right) => left === null || left === undefined || right === null || right === undefined || String(left).toLowerCase() === String(right).toLowerCase();

export function validateReferentialIntegrity(events = []) {
  const reasons = []; const quotes = new Map(); const polymarketBooks = new Map(); const attempts = new Map();
  for (const event of events) {
    if (event.eventType === 'BOOKMAKER_QUOTE_VERSION') quotes.set(event.eventId, event);
    if (event.eventType === 'POLYMARKET_BOOK_VERSION') polymarketBooks.set(event.eventId, event);
    if (event.eventType === 'TELEGRAM_ALERT_ATTEMPT' && event.payload?.signalId) attempts.set(event.eventId, event);
  }
  for (const event of events) {
    const root = event.payload ?? {};
    const payloads = [root, root.snapshot, root.before, root.after].filter(Boolean);
    for (const raw of payloads) {
    const payload = { ...raw, eventId: raw.providerEventId ?? raw.eventId, bookmaker: typeof raw.bookmaker === 'object' ? raw.bookmaker.name : raw.bookmaker, outcomeKey: raw.bookmakerOutcomeKey ?? raw.bookmaker?.outcomeKey ?? raw.outcomeKey, tokenId: raw.polymarket?.tokenId ?? raw.tokenId };
    if (payload.bookmakerQuoteEventId) {
      const quote = quotes.get(payload.bookmakerQuoteEventId);
      if (!quote) reasons.push({ eventId: event.eventId, reasons: ['missing bookmakerQuoteEventId reference'] });
      else {
        for (const field of ['eventId', 'bookmaker', 'outcomeKey']) {
          if (!same(payload[field], quote.payload?.[field])) reasons.push({ eventId: event.eventId, reasons: [`bookmaker quote ${field} mismatch`] });
        }
      }
    }
    if (payload.polymarketBookEventId) {
      const book = polymarketBooks.get(payload.polymarketBookEventId);
      if (!book) reasons.push({ eventId: event.eventId, reasons: ['missing polymarketBookEventId reference'] });
      else {
        const expected = payload.polymarketTokenId ?? payload.tokenId;
        if (expected !== undefined && !same(expected, book.payload?.tokenId)) reasons.push({ eventId: event.eventId, reasons: ['polymarket book tokenId mismatch'] });
      }
    }
    if (payload.telegramAlertAttemptEventId) {
      const attempt = attempts.get(payload.telegramAlertAttemptEventId);
      if (!attempt) reasons.push({ eventId: event.eventId, reasons: ['missing telegramAlertAttemptEventId reference'] });
      else if (!same(payload.signalId, attempt.payload?.signalId)) reasons.push({ eventId: event.eventId, reasons: ['signalId mismatch with Telegram attempt'] });
      else if (payload.bookmakerQuoteEventId && !same(payload.bookmakerQuoteEventId, attempt.payload?.bookmakerQuoteEventId)) reasons.push({ eventId: event.eventId, reasons: ['bookmaker quote mismatch with Telegram attempt'] });
    }
    }
  }
  return reasons;
}

export async function validateJournal(file){const r=await readJournal(file);const reasons=[...r.diagnostics.reasons,...r.diagnostics.malformedLines.map((line)=>({line,reasons:['malformed']}))];const ids=new Set();let prev=0;for(const e of r.events){if(ids.has(e.eventId))reasons.push({eventId:e.eventId,reasons:['duplicate eventId']});ids.add(e.eventId);if(e.seq<=prev)reasons.push({eventId:e.eventId,reasons:['non-monotonic seq']});prev=e.seq;reasons.push(...validateEvent(e).map((x)=>({eventId:e.eventId,reasons:[x]})));}reasons.push(...validateReferentialIntegrity(r.events));return {status:reasons.length?'INVALID':'VALID',events:r.events,diagnostics:r.diagnostics,reasons};}
