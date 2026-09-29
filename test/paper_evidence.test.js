import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEvidence } from '../scripts/paper-evidence.js';

test('evidence model keeps provenance and conservative blockers', () => { const e = buildEvidence({ health: { mode: 'paper', services: { bookmaker: { status: 'ONLINE' }, polymarket: { status: 'ONLINE' }, trading: { liveTradingEnabled: false, autoExecution: false } } }, soak: { sessionId: 's', sessionComplete: false, observedMs: 100, uniqueCandidates: 0, candidateObservations: 0, dataQualityFlags: [] }, latency: { byBookmaker: {}, transport: 'N/A' } }); assert.equal(e.session.status, 'INCOMPLETE'); assert.equal(e.realMoneyReady, 'NO'); assert.equal(e.provenance.session, 'paper-soak JSONL'); assert.equal(e.systemHealth.paperMode, true); assert.ok(e.dataQuality.includes('W1W2_UNVERIFIED')); });
