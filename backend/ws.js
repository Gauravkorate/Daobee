'use strict';

const crypto = require('crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_PAYLOAD = 128 * 1024; // 128 KB cap per WS message

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function attachWebSocketServer(httpServer, { path = '/ws', authenticate, isOriginAllowed, onConnection }) {
  const clients = new Set();

  const heartbeat = setInterval(() => {
    clients.forEach((ws) => {
      if (!ws.isAlive) {
        ws.destroy();
        return;
      }
      ws.isAlive = false;
      ws.ping();
    });
  }, 25000);
  heartbeat.unref?.();

  httpServer.on('upgrade', async (req, socket) => {
    const reqPath = (req.url || '').split('?')[0];
    if (reqPath !== path) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (origin && isOriginAllowed && !isOriginAllowed(origin, req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (!key || upgrade !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    let user = null;
    try {
      user = authenticate ? await authenticate(req) : null;
    } catch {
      user = null;
    }
    if (socket.destroyed) return;
    if (!user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'),
    );

    socket.setNoDelay(true);

    let buffer = Buffer.alloc(0);
    let closed = false;
    let fragmentOpcode = null;
    let fragmentChunks = [];
    let fragmentBytes = 0;
    const listeners = { message: [], close: [] };

    const ws = {
      user,
      isAlive: true,
      send(obj) {
        if (closed || socket.destroyed) return;
        const data = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
        socket.write(encodeFrame(0x1, data));
      },
      ping() {
        if (closed || socket.destroyed) return;
        socket.write(encodeFrame(0x9, Buffer.alloc(0)));
      },
      close(code = 1000) {
        if (closed || socket.destroyed) return;
        const buf = Buffer.alloc(2);
        buf.writeUInt16BE(code, 0);
        socket.write(encodeFrame(0x8, buf));
        closed = true;
        clients.delete(ws);
        socket.end();
        listeners.close.forEach((fn) => fn());
      },
      destroy() {
        if (closed) return;
        closed = true;
        clients.delete(ws);
        socket.destroy();
        listeners.close.forEach((fn) => fn());
      },
      on(event, fn) {
        if (listeners[event]) listeners[event].push(fn);
      },
    };

    clients.add(ws);

    function parseFrames() {
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (!masked) {
          // RFC 6455: client frames MUST be masked
          ws.close(1002);
          return;
        }

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_FRAME_PAYLOAD)) {
            ws.close(1009);
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > MAX_FRAME_PAYLOAD) {
          ws.close(1009);
          return;
        }

        const frameTotal = offset + 4 + payloadLen;
        if (buffer.length < frameTotal) return;

        const mask = buffer.subarray(offset, offset + 4);
        const rawPayload = buffer.subarray(offset + 4, frameTotal);
        const payload = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = rawPayload[i] ^ mask[i & 3];
        }
        buffer = buffer.subarray(frameTotal);

        if (opcode === 0x8) {
          ws.close(1000);
          return;
        }
        if (opcode === 0x9) {
          if (!closed && !socket.destroyed) {
            socket.write(encodeFrame(0xa, payload));
          }
          continue;
        }
        if (opcode === 0xa) {
          ws.isAlive = true;
          continue;
        }
        if (opcode === 0x1) {
          ws.isAlive = true;
          if (fin) {
            fragmentOpcode = null;
            fragmentChunks = [];
            fragmentBytes = 0;
            const text = payload.toString('utf8');
            listeners.message.forEach((fn) => fn(text));
          } else {
            fragmentOpcode = 0x1;
            fragmentChunks = [payload];
            fragmentBytes = payload.length;
          }
          continue;
        }
        if (opcode === 0x0) {
          ws.isAlive = true;
          if (fragmentOpcode !== 0x1) continue;
          fragmentBytes += payload.length;
          if (fragmentBytes > MAX_FRAME_PAYLOAD) {
            ws.close(1009);
            return;
          }
          fragmentChunks.push(payload);
          if (fin) {
            const text = Buffer.concat(fragmentChunks).toString('utf8');
            fragmentOpcode = null;
            fragmentChunks = [];
            fragmentBytes = 0;
            listeners.message.forEach((fn) => fn(text));
          }
        }
      }
    }

    socket.on('data', (chunk) => {
      if (closed) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_FRAME_PAYLOAD * 2) {
        ws.close(1009);
        return;
      }
      parseFrames();
    });

    socket.on('close', () => {
      if (closed) return;
      closed = true;
      clients.delete(ws);
      listeners.close.forEach((fn) => fn());
    });

    socket.on('error', () => {
      ws.destroy();
    });

    onConnection(ws);
  });

  function closeAll() {
    clearInterval(heartbeat);
    clients.forEach((ws) => ws.destroy());
    clients.clear();
  }

  return { clients, closeAll };
}

module.exports = { attachWebSocketServer };
