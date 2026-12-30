const { once } = require('node:events');

const HEADER_LIMIT = 16_384;

async function serveAgent(socket, handle) {
  const connection = new AbortController();
  const disconnect = () => connection.abort(new Error('Relay client disconnected'));
  socket.on('end', disconnect);
  socket.on('close', disconnect);
  socket.on('error', () => socket.destroy());
  socket.setTimeout(125_000, () => socket.destroy());

  async function read(signal) {
    while (true) {
      signal.throwIfAborted();
      const chunk = socket.read();
      if (chunk !== null) return chunk;
      await once(socket, 'readable', { signal });
    }
  }

  let header = Buffer.alloc(0);
  try {
    let remainder;
    while (true) {
      const chunk = await read(connection.signal);
      const newline = chunk.indexOf(10);
      const length = newline < 0 ? chunk.length : newline;
      if (header.length + length > HEADER_LIMIT * 4) throw new Error('Relay request header is too large');
      header = Buffer.concat([header, chunk.subarray(0, length)]);
      if (newline < 0) continue;
      remainder = chunk.subarray(newline + 1);
      break;
    }
    const json = header.toString('utf8');
    if (json.length > HEADER_LIMIT) throw new Error('Relay request header is too large');
    const message = JSON.parse(json);
    const value = await handle(message, {
      signal: connection.signal,
      async *readUpload(signal) {
        socket.write(JSON.stringify({ ready: true }) + '\n');
        let remaining = message.bytes;
        let chunk = remainder;
        while (remaining || chunk.length) {
          signal.throwIfAborted();
          if (!chunk.length) chunk = await read(signal);
          if (chunk.length > remaining) throw new Error('Upload exceeds the declared size');
          remaining -= chunk.length;
          yield chunk;
          chunk = Buffer.alloc(0);
        }
      }
    });
    if (!socket.destroyed) socket.end(JSON.stringify({ ok: true, value }) + '\n');
  } catch (error) {
    if (!socket.destroyed) socket.end(JSON.stringify({
      ok: false, error: connection.signal.aborted ? connection.signal.reason.message : error.message
    }) + '\n');
  }
}

module.exports = { serveAgent };
