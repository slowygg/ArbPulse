const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

// Server frames are unmasked; extended lengths are measured in UTF-8 bytes.
export function encodeFrame(payload, opcode = 1) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.alloc(body.length < 126 ? 2 : body.length <= 65_535 ? 4 : 10);
  header[0] = 0x80 | opcode;
  header[1] = header.length === 2 ? body.length : header.length === 4 ? 126 : 127;
  if (header.length === 4) header.writeUInt16BE(body.length, 2);
  if (header.length === 10) header.writeBigUInt64BE(BigInt(body.length), 2);
  return Buffer.concat([header, body]);
}

export function sendWebSocket(socket, payload) {
  if (socket.destroyed || socket.writableEnded) return false;
  const frame = encodeFrame(JSON.stringify(payload));
  // A slow client must reconnect for a current snapshot, not accumulate old data.
  if (frame.length + (socket.writableLength ?? 0) > MAX_BUFFERED_BYTES) {
    socket.destroy();
    return false;
  }
  socket.write(frame);
  return true;
}

export function handleWebSocketControls(socket, head = Buffer.alloc(0)) {
  let pending = Buffer.alloc(0);
  const receive = (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    // This is a server-to-client subscription: only small control frames are accepted.
    if (pending.length > 4096) return socket.destroy();
    while (pending.length >= 2) {
      const opcode = pending[0] & 0x0f;
      const length = pending[1] & 0x7f;
      if (!(pending[0] & 0x80) || pending[0] & 0x70 || !(pending[1] & 0x80)
        || ![8, 9, 10].includes(opcode) || length > 125) return socket.destroy();
      if (pending.length < 6 + length) return;
      const mask = pending.subarray(2, 6);
      const body = Buffer.from(pending.subarray(6, 6 + length));
      for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
      pending = pending.subarray(6 + length);
      if (opcode === 8) {
        socket.end(encodeFrame(body, 8));
        return;
      }
      if (opcode === 9) socket.write(encodeFrame(body, 10));
    }
  };
  socket.on('data', receive);
  if (head.length) receive(head);
}
