import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { encodeFrame, sendWebSocket, handleWebSocketControls } from '../app/websocket.js';

for (const length of [0, 125, 126, 65_535, 65_536, 300_000]) {
  test(`WebSocket frame encodes ${length} bytes`, () => {
    const body = Buffer.alloc(length, 42);
    const frame = encodeFrame(body);
    const headerLength = length < 126 ? 2 : length <= 65_535 ? 4 : 10;
    const decodedLength = headerLength === 2 ? frame[1] : headerLength === 4 ? frame.readUInt16BE(2) : Number(frame.readBigUInt64BE(2));
    assert.equal(decodedLength, length);
    assert.deepEqual(frame.subarray(headerLength), body);
  });
}

test('slow WebSocket consumers are disconnected instead of buffering indefinitely', () => {
  let destroyed = false;
  const socket = { writableLength: 8 * 1024 * 1024, destroy() { destroyed = true; }, write() { assert.fail('must not write'); } };
  assert.equal(sendWebSocket(socket, { ok: true }), false);
  assert.equal(destroyed, true);
});

test('native WebSocket receives a large UTF-8 snapshot and closes cleanly', { timeout: 5_000 }, async (t) => {
  const payload = { type: 'opportunities', data: 'котировка'.repeat(20_000) };
  const server = createServer();
  const sockets = new Set();
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  server.on('upgrade', (request, socket, head) => {
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    handleWebSocketControls(socket, head);
    sendWebSocket(socket, payload);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  const [message] = await once(client, 'message');
  assert.deepEqual(JSON.parse(message.data), payload);
  const closed = once(client, 'close');
  client.close(1000);
  const [event] = await closed;
  assert.equal(event.wasClean, true);
});
