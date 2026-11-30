import net from 'node:net';

const MAX_INFO_BYTES = 64 * 1024;
const CONNECT_TIMEOUT_MS = 3000;
const INFO_SERVER = '*2\r\n$4\r\nINFO\r\n$6\r\nserver\r\n';
const PROXY_HOST = '127.0.0.1';

/** Leave a verified socket open and paused for the proxy, with the INFO reply consumed. */
function verifyRedisIdentity(socket, endpoint, expectedRunId) {
  return new Promise((resolve, reject) => {
    let response = Buffer.alloc(0);
    const finish = (matches) => {
      clearTimeout(timeout);
      socket.pause();
      socket.off('error', fail);
      socket.off('end', fail);
      socket.off('close', fail);
      socket.off('data', read);
      if (matches) resolve();
      else reject(new Error('TEST NETWORK DENIED: disposable Redis identity could not be verified'));
    };
    const fail = () => finish(false);
    const read = (chunk) => {
      if (response.length + chunk.length > MAX_INFO_BYTES) return fail();
      response = Buffer.concat([response, chunk]);
      const headerEnd = response.indexOf('\r\n');
      if (headerEnd < 0) {
        if (response.length > 7) fail();
        return;
      }
      const header = /^\$([1-9]\d{0,4})$/.exec(response.toString('latin1', 0, headerEnd));
      if (!header || header[0].length !== headerEnd) return fail();
      const bodyStart = headerEnd + 2;
      const bodyEnd = bodyStart + Number(header[1]);
      if (bodyEnd + 2 > MAX_INFO_BYTES) return fail();
      if (response.length < bodyEnd + 2) return;
      if (response.length !== bodyEnd + 2 || response[bodyEnd] !== 13 || response[bodyEnd + 1] !== 10) return fail();
      const identities = response.toString('latin1', bodyStart, bodyEnd).split('\r\n')
        .filter((line) => line.startsWith('run_id:'));
      finish(identities.length === 1 && identities[0] === `run_id:${expectedRunId}`);
    };
    const timeout = setTimeout(fail, CONNECT_TIMEOUT_MS);
    socket.once('error', fail);
    socket.once('end', fail);
    socket.once('close', fail);
    socket.on('data', read);
    try {
      socket.connect(endpoint, () => socket.write(INFO_SERVER));
    } catch {
      fail();
    }
  });
}

/** Each app connection uses the same upstream socket that proved the Redis run_id. */
export async function startRedisIdentityProxy({ endpoint, expectedRunId, createUpstream }) {
  // Fail before exposing a listener to the app if the container is already unavailable or wrong.
  const probe = createUpstream();
  probe.on('error', () => probe.destroy());
  try { await verifyRedisIdentity(probe, endpoint, expectedRunId); }
  finally { probe.destroy(); }

  const active = new Set();
  let closed = false;
  const server = net.createServer({ pauseOnConnect: true }, (client) => {
    if (closed) { client.destroy(); return; }
    const upstream = createUpstream();
    const closePair = () => {
      if (!active.delete(closePair)) return;
      client.destroy();
      upstream.destroy();
    };
    active.add(closePair);
    for (const socket of [client, upstream]) {
      socket.on('error', closePair);
      socket.once('end', closePair);
      socket.once('close', closePair);
    }
    verifyRedisIdentity(upstream, endpoint, expectedRunId).then(() => {
      if (client.destroyed || upstream.destroyed) return closePair();
      upstream.pipe(client);
      client.pipe(upstream);
    }, closePair);
  });
  const close = () => {
    if (closed) return;
    closed = true;
    for (const closePair of active) closePair();
    if (server.listening) server.close();
  };
  server.on('error', close);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: PROXY_HOST, port: 0 }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || address.address !== PROXY_HOST) {
    close();
    throw new Error('TEST NETWORK DENIED: Redis identity proxy must bind only to loopback');
  }
  server.unref();
  return {
    port: address.port,
    url: `redis://${PROXY_HOST}:${address.port}`,
    isListening: () => !closed && server.listening,
    close,
  };
}
