import { BookmakerConnector } from './base.js';

const mockEvents = [
  { id: 'pin-cs2-spirit-navi', sport: 'esports', league: 'CS2', homeTeam: 'Team Spirit', awayTeam: 'NAVI', startsAt: '2026-09-22T18:00:00.000Z', market: 'Winner', outcome: 'Team Spirit', odds: 1.72, maxStakeRub: 10_000 },
  { id: 'pin-cs2-g2-vitality', sport: 'esports', league: 'CS2', homeTeam: 'G2', awayTeam: 'Vitality', startsAt: '2026-09-22T19:00:00.000Z', market: 'Winner', outcome: 'G2', odds: 1.88, maxStakeRub: 7_000 },
  { id: 'pin-dota-spirit-falcons', sport: 'esports', league: 'Dota 2', homeTeam: 'Team Spirit', awayTeam: 'Falcons', startsAt: '2026-09-22T20:00:00.000Z', market: 'Winner', outcome: 'Team Spirit', odds: 1.67, maxStakeRub: 15_000 }
];

export class MockPinnacleConnector extends BookmakerConnector {
  constructor() {
    super('Pinnacle');
    this.tick = 0;
  }

  async getEvents() { return mockEvents.map((event) => ({ ...event })); }

  async getQuotes() {
    this.tick += 1;
    const now = Date.now();
    return mockEvents.map((event, index) => {
      const drift = Math.sin(this.tick / 2 + index) * 0.025;
      return {
        ...event,
        odds: Math.max(1.35, Number((event.odds + drift).toFixed(3))),
        timestamp: now - 45 - index * 14,
        receivedTimestamp: now - 9,
        processedTimestamp: now,
        stakeStepRub: 10,
        url: 'https://www.pinnacle.com/'
      };
    });
  }

  async getLimit(quote) { return { maxStakeRub: quote.maxStakeRub, stakeStepRub: quote.stakeStepRub }; }

  getStatus() {
    return { source: 'mock', connected: true, realtime: true, bookmaker: 'Pinnacle', lastError: null, fixtureCount: mockEvents.length };
  }
}
