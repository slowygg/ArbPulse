import { normalizedEventKey } from '../normalization/events.js';

export function matchEvents(bookmakerEvent, polymarketEvent) {
  return normalizedEventKey(bookmakerEvent) === normalizedEventKey(polymarketEvent);
}
