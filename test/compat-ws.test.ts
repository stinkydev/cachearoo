// Black-box tests of the WebSocket API and the replication client, run against
// a real server. They pin down the messages clients see today.
import { expect } from 'chai';
import * as http from 'http';
import * as net from 'net';
import * as crypto from 'crypto';
import WebSocket = require('ws');
import { api, raw, startServer, waitFor, deviceId, TestClient, API_KEY } from './helpers/server';
import { timing as replicationTiming } from '../src/replication-client';

function binaryEvent(bucket: string, key: string, apiKey: string, size = 200): Buffer {
  const buf = Buffer.alloc(size);
  buf[0] = 1;
  buf[1] = Buffer.byteLength(bucket);
  buf[2] = Buffer.byteLength(key);
  buf[3] = Buffer.byteLength(apiKey);
  let o = 4;
  o += buf.write(bucket, o);
  o += buf.write(key, o);
  buf.write(apiKey, o);
  buf[size - 1] = 0xab;
  return buf;
}

interface IFrame { fin: boolean; opcode: number; payload: Buffer }

// A WebSocket client on a plain socket, so a test can see how the server
// split each message into frames.
async function rawClient(port: number) {
  const sock = net.connect(port, '127.0.0.1');
  const key = crypto.randomBytes(16).toString('base64');
  sock.write(`GET /?id=raw HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
    + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  let buf = Buffer.alloc(0);
  let upgraded = false;
  const frames: IFrame[] = [];
  let wake: (() => void) | null = null;
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (!upgraded) {
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      buf = buf.subarray(end + 4);
      upgraded = true;
    }
    for (;;) {
      if (buf.length < 2) break;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) break;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) break;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (buf.length < off + len) break;
      frames.push({ fin: (buf[0] & 0x80) !== 0, opcode: buf[0] & 0x0f, payload: Buffer.from(buf.subarray(off, off + len)) });
      buf = buf.subarray(off + len);
    }
    if (wake) wake();
  });

  return {
    // frames of the next whole message
    async message(timeoutMs = 3000): Promise<IFrame[]> {
      const end = Date.now() + timeoutMs;
      for (;;) {
        const last = frames.findIndex(f => f.fin);
        if (last !== -1) return frames.splice(0, last + 1);
        if (Date.now() > end) throw new Error('No whole message arrived');
        await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, 50); });
      }
    },
    sendText(text: string) {
      const payload = Buffer.from(text);
      const mask = crypto.randomBytes(4);
      const head = payload.length < 126
        ? Buffer.from([0x81, 0x80 | payload.length])
        : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
      const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
      sock.write(Buffer.concat([head, mask, masked]));
    },
    close() {
      sock.destroy();
    },
  };
}

function expectFramed(frames: IFrame[]) {
  expect(frames.length).to.be.greaterThan(1);
  frames.forEach((f, i) => {
    expect(f.payload.length).to.be.at.most(16 * 1024);
    expect(f.opcode).to.equal(i === 0 ? 1 : 0); // text, then continuations
    expect(f.fin).to.equal(i === frames.length - 1);
  });
  return JSON.parse(Buffer.concat(frames.map(f => f.payload)).toString());
}

describe('compat: WebSocket API', function () {
  this.timeout(10000);
  const clients: TestClient[] = [];
  const connect = async (query?: string) => {
    const c = await TestClient.connect(query);
    clients.push(c);
    return c;
  };

  before(async () => {
    await startServer();
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map(c => c.close()));
  });

  it('greets a connection with the device id', async () => {
    const port = await startServer();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?id=greet`);
    const first = await new Promise<any>(resolve => ws.once('message', d => resolve(JSON.parse(d.toString()))));
    expect(first).to.deep.equal({ id: deviceId() });
    ws.close();
  });

  it('accepts a connection on any path and without an id', async () => {
    const port = await startServer();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/some/path`);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.close();
  });

  it('accepts a client that asks for a subprotocol, without choosing one', async () => {
    const port = await startServer();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, ['some-proto']);
    const result = await new Promise<string>((resolve) => {
      ws.once('open', () => resolve(`open:${ws.protocol}`));
      ws.once('error', (e) => resolve(`error:${e.message}`));
    });
    ws.close();
    // A server that ignores the requested protocol makes the ws client fail the
    // handshake; browsers do the same. Pin down whatever happens today.
    expect(result).to.equal('error:Server sent no subprotocol');
  });

  it('rejects a connection that uses the server\'s own device id', async () => {
    const err = await TestClient.connect(`id=${deviceId()}`).then(() => null, e => e);
    expect(err).to.be.instanceOf(Error);
    expect(err.message).to.equal('HTTP 403');
  });

  it('survives a client that resets the connection it was turned away on', async () => {
    const sock = net.connect(await startServer(), '127.0.0.1');
    sock.on('error', () => {});
    sock.write(`GET /?id=${deviceId()} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    const reply = await new Promise<string>(resolve => sock.once('data', d => resolve(d.toString())));
    expect(reply).to.match(/^HTTP\/1\.1 403/);
    sock.resetAndDestroy();
    await new Promise(r => setTimeout(r, 200));
    expect((await api('GET', '/_ping')).status).to.equal(200);
  });

  it('sends large messages in frames of at most 16 KiB, as before', async () => {
    // Clients built on the 'websocket' package refuse a frame over 1 MiB.
    const big = { s: 'x'.repeat(100000), multibyte: 'åäö€'.repeat(5000) };
    await api('PUT', '/_data/frames/big', big);
    const raw = await rawClient(await startServer());
    try {
      const greeting = await raw.message();
      expect(greeting).to.have.length(1);

      raw.sendText(JSON.stringify({ msg: 'datastore-operation', apiKey: API_KEY, request: { id: 'r1', op: 'read', bucket: 'frames', key: 'big' } }));
      const reply = expectFramed(await raw.message());
      expect(reply.response.value).to.deep.equal(big);

      raw.sendText(JSON.stringify({ msg: 'register-events', apiKey: API_KEY, events: [{ bucket: 'frames', key: '*' }], sendValues: true }));
      raw.sendText(JSON.stringify({ msg: 'ping' }));
      expect(JSON.parse((await raw.message())[0].payload.toString())).to.have.key('pong');
      await api('PUT', '/_data/frames/big', big);
      const ev = expectFramed(await raw.message());
      expect(ev.value).to.deep.equal(big);
    } finally {
      raw.close();
    }
  });

  it('answers ping with pong', async () => {
    const c = await connect();
    c.send({ msg: 'ping' });
    const m = await c.next(x => x.pong !== undefined);
    expect(new Date(m.pong).toString()).to.not.equal('Invalid Date');
  });

  it('answers a message that is not JSON', async () => {
    const c = await connect();
    c.send('{nope');
    expect(await c.next(() => true)).to.deep.equal({ response: { error: 'Message is not valid JSON' } });
  });

  it('refuses datastore operations without the API key', async () => {
    const c = await connect();
    const res = await c.op({ op: 'read', bucket: 'w1', key: 'k' }, 'wrong');
    expect(res.error).to.deep.equal({ code: 403, message: 'Not authorized' });
  });

  it('writes, reads, patches, filters and removes', async () => {
    const c = await connect();
    const w = await c.op({ op: 'write', bucket: 'w1', key: 'k', value: { a: 1 } });
    expect(w).to.deep.equal({ id: w.id, location: '/_data/w1/k' });
    expect((await c.op({ op: 'read', bucket: 'w1', key: 'k' })).value).to.deep.equal({ a: 1 });
    const p = await c.op({ op: 'patch', bucket: 'w1', key: 'k', patch: [{ op: 'add', path: '/b', value: 2 }] });
    expect(p.value).to.deep.equal({ a: 1, b: 2 });
    await c.op({ op: 'write', bucket: 'w1', key: 'k2', value: { c: 3 } });
    // The filter is a prefix, and a key equal to it matches.
    const f = await c.op({ op: 'filter', bucket: 'w1', filter: 'k', keysOnly: true });
    expect(f.value.map((o: any) => o.key)).to.deep.equal(['k', 'k2']);
    const exact = await c.op({ op: 'filter', bucket: 'w1', filter: 'k2' });
    expect(exact.value.map((o: any) => o.key)).to.deep.equal(['k2']);
    expect(exact.value[0].content).to.deep.equal({ c: 3 });
    const list = await c.op({ op: 'read', bucket: 'w1' });
    expect(list.value[0].content).to.deep.equal({ a: 1, b: 2 });
    await c.op({ op: 'remove', bucket: 'w1', key: 'k2' });
    expect(await c.op({ op: 'remove', bucket: 'w1', key: 'k' })).to.have.keys('id');
    expect((await c.op({ op: 'read', bucket: 'w1', key: 'k' })).error.code).to.equal(404);
  });

  it('patches one record one at a time, whether its key comes as a number or a string', async () => {
    // LevelDB keys are strings, so key 1 over the socket and '1' over REST are the same record
    const c = await connect();
    await api('PUT', '/_data/numkey/1', { list: [] });
    await Promise.all(Array.from({ length: 30 }, (_, i) => [
      c.op({ op: 'patch', bucket: 'numkey', key: 1, patch: [{ op: 'add', path: '/list/-', value: `ws${i}` }] }),
      api('PATCH', '/_data/numkey/1', [{ op: 'add', path: '/list/-', value: `rest${i}` }]),
    ]).flat());
    const list = JSON.parse((await api('GET', '/_data/numkey/1')).text).list;
    expect(list).to.have.length(60);
  });

  it('generates a key for a write without one', async () => {
    const c = await connect();
    const w = await c.op({ op: 'write', bucket: 'w1', value: { g: 1 } });
    expect(w.location).to.match(/^\/_data\/w1\/gen_\d+/);
  });

  it('broadcasts changes to subscribers, but not to the writer', async () => {
    const writer = await connect();
    const sub = await connect();
    const other = await connect();
    await writer.register([{ bucket: 'ev', key: '*' }]);
    await sub.register([{ bucket: 'ev', key: 'k' }]);
    await other.register([{ bucket: 'ev', key: 'other' }]);

    const w = await writer.op({ op: 'write', bucket: 'ev', key: 'k', value: { v: 1 } });
    const ev = await sub.next(m => m.bucket === 'ev');
    expect(ev).to.have.keys('bucket', 'key', 'timestamp', 'value', 'originRequestId', 'clientId');
    expect(ev).to.deep.include({ bucket: 'ev', key: 'k', value: { v: 1 }, originRequestId: w.id, clientId: 'test-client' });
    expect(await writer.quiet()).to.deep.equal([]);
    expect(await other.quiet()).to.deep.equal([]);
  });

  it('leaves clientId out when the writer connected without an id', async () => {
    const writer = await connect('');
    const sub = await connect();
    await sub.register([{ bucket: 'ev6', key: '*' }]);
    await writer.op({ op: 'write', bucket: 'ev6', key: 'k', value: 1 });
    const ev = await sub.next(m => m.bucket === 'ev6');
    expect(ev).to.not.have.property('clientId');
  });

  it('broadcasts a patch like a write, and keeps the key\'s expiry', async () => {
    const writer = await connect();
    const sub = await connect();
    await sub.register([{ bucket: 'pt', key: '*' }]);
    await writer.op({ op: 'write', bucket: 'pt', key: 's', value: { a: 1 }, expire: 'session' });
    await sub.next(m => m.bucket === 'pt');

    const p = await writer.op({ op: 'patch', bucket: 'pt', key: 's', patch: [{ op: 'add', path: '/b', value: 2 }] });
    const ev = await sub.next(m => m.bucket === 'pt');
    expect(ev).to.deep.include({ key: 's', value: { a: 1, b: 2 }, originRequestId: p.id, clientId: 'test-client' });
    expect(ev.timestamp).to.be.a('string');
    expect((await api('GET', '/_data/pt/s')).headers['x-write-timestamp']).to.equal(ev.timestamp);

    // the expiry is what removes the key at the next start if it is still there
    const meta = JSON.parse((await api('GET', '/_data/pt?keysOnly=true')).text);
    expect(meta.find((o: any) => o.key === 's').expire).to.equal('session');

    // a key without an expiry still has none after a patch
    await api('PUT', '/_data/pt/plain', { a: 1 });
    await sub.next(m => m.key === 'plain');
    await api('PATCH', '/_data/pt/plain', [{ op: 'add', path: '/b', value: 2 }]);
    const restEv = await sub.next(m => m.key === 'plain');
    expect(restEv.timestamp).to.be.a('string');
    expect(restEv.originRequestId).to.equal(null);
    const meta2 = JSON.parse((await api('GET', '/_data/pt?keysOnly=true')).text);
    expect(meta2.find((o: any) => o.key === 'plain').expire).to.equal(null);
  });

  it('broadcasts REST writes and deletes too', async () => {
    const sub = await connect();
    await sub.register([{ bucket: '*', key: '*' }]);
    await api('PUT', '/_data/ev2/k', { v: 2 });
    const ev = await sub.next(m => m.bucket === 'ev2');
    expect(ev).to.deep.include({ bucket: 'ev2', key: 'k', value: { v: 2 } });
    await api('DELETE', '/_data/ev2/k');
    const del = await sub.next(m => m.bucket === 'ev2');
    expect(del).to.deep.include({ bucket: 'ev2', key: 'k', isDeleted: true, value: null });
  });

  it('leaves the value out for a subscriber that asks for no values', async () => {
    const sub = await connect();
    await sub.register([{ bucket: 'ev3', key: '*' }], false);
    await api('PUT', '/_data/ev3/k', { v: 3 });
    const ev = await sub.next(m => m.bucket === 'ev3');
    expect(ev).to.have.keys('bucket', 'key', 'timestamp', 'originRequestId');
    expect(ev.originRequestId).to.equal(null);
  });

  it('a new registration replaces the old one', async () => {
    const sub = await connect();
    await sub.register([{ bucket: 'ev4', key: '*' }]);
    await sub.register([{ bucket: 'ev5', key: '*' }]);
    await api('PUT', '/_data/ev4/k', { v: 4 });
    await api('PUT', '/_data/ev5/k', { v: 5 });
    const ev = await sub.next(m => m.bucket !== undefined);
    expect(ev.bucket).to.equal('ev5');
    expect(await sub.quiet()).to.deep.equal([]);
  });

  it('relays event-broadcast messages', async () => {
    const sender = await connect();
    const sub = await connect();
    await sender.register([{ bucket: 'bc', key: '*' }]);
    await sub.register([{ bucket: 'bc', key: '*' }]);
    sender.send({ msg: 'event-broadcast', apiKey: API_KEY, event: { bucket: 'bc', key: 'e', value: { hello: 1 } } });
    const ev = await sub.next(m => m.bucket === 'bc');
    expect(ev).to.deep.include({ bucket: 'bc', key: 'e', value: { hello: 1 } });
    expect(await sender.quiet()).to.deep.equal([]);
    sender.send({ msg: 'event-broadcast', apiKey: 'wrong', event: { bucket: 'bc', key: 'e', value: 1 } });
    expect(await sender.next(() => true)).to.deep.equal({ response: { error: 'Not authorized to send event' } });
  });

  it('relays binary events to subscribers', async () => {
    const sender = await connect();
    const sub = await connect();
    await sub.register([{ bucket: 'bin', key: 'k' }]);
    const payload = binaryEvent('bin', 'k', API_KEY);
    sender.send(payload);
    await waitFor(async () => sub.binary.length > 0, 3000, 'binary event');
    expect(sub.binary[0].equals(payload)).to.equal(true);
    expect(sender.binary).to.deep.equal([]);
  });

  it('removes session-expiring keys when their writer disconnects', async () => {
    const c = await TestClient.connect();
    await c.op({ op: 'write', bucket: 'sess', key: 'mine', value: { a: 1 }, expire: 'session' });
    expect((await api('GET', '/_data/sess/mine')).status).to.equal(200);
    await c.close();
    await waitFor(async () => (await api('GET', '/_data/sess/mine')).status === 404, 3000, 'session key removal');
  });

  it('sends a replication client the whole bucket when it registers', async () => {
    await api('PUT', '/_data/rsrc/a', { n: 1 });
    const c = await connect();
    c.send({ msg: 'register-replication-client', apiKey: API_KEY, events: [{ bucket: 'rsrc', key: '*' }] });
    const sync = await c.next(m => m.bucket === 'rsrc' && m.data);
    expect(sync.data.map((o: any) => o.key)).to.deep.equal(['a']);
    expect(sync.data[0].content).to.deep.equal({ n: 1 });
  });

  it('lists connections in /_status', async () => {
    await connect('id=listed');
    const status = JSON.parse((await raw('GET', '/_status')).text);
    const ids = status.webSocketConnections.clients.map((c: any) => c.clientId);
    expect(ids).to.include('listed');
  });
});

describe('compat: replication client', function () {
  this.timeout(15000);
  let master: WebSocket.Server;
  let httpServer: http.Server;
  let masterPort: number;
  const connections: Array<{ ws: WebSocket; req: http.IncomingMessage; messages: any[] }> = [];

  before(async () => {
    await startServer();
    httpServer = http.createServer();
    master = new WebSocket.Server({ server: httpServer });
    master.on('connection', (ws, req) => {
      const entry = { ws, req, messages: [] as any[] };
      ws.on('message', d => entry.messages.push(JSON.parse(d.toString())));
      connections.push(entry);
    });
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
    masterPort = (httpServer.address() as any).port;
  });

  after(async () => {
    await api('PUT', '/_data/_bucket_config/repl', { replication: false });
    master.close();
    httpServer.close();
  });

  it('connects to the master, registers, and applies what it sends', async () => {
    await api('PUT', '/_data/_bucket_config/repl', {
      replication: true,
      replicationURI: `ws://127.0.0.1:${masterPort}/`,
      apiKey: 'master-key',
    });
    const conn = await waitFor(async () => connections.find(c => c.messages.length > 0), 5000, 'replication connect');
    expect(conn.req.url).to.equal(`/?id=${deviceId()}`);
    expect(conn.req.headers['api-key']).to.equal('master-key');
    expect(conn.messages[0]).to.deep.equal({
      msg: 'register-replication-client',
      apiKey: 'master-key',
      events: [{ bucket: 'repl', key: '*' }],
    });

    await api('PUT', '/_data/repl/local-only', { gone: true });
    conn.ws.send(JSON.stringify({ bucket: 'repl', data: [{ key: 'x', content: { n: 1 }, timestamp: new Date().toISOString() }] }));
    await waitFor(async () => (await api('GET', '/_data/repl/x')).status === 200, 3000, 'synced key');
    await waitFor(async () => (await api('GET', '/_data/repl/local-only')).status === 404, 3000, 'local key removed');

    conn.ws.send(JSON.stringify({ bucket: 'repl', key: 'y', value: { n: 2 }, timestamp: new Date().toISOString() }));
    await waitFor(async () => (await api('GET', '/_data/repl/y')).status === 200, 3000, 'replicated key');
    expect(JSON.parse((await api('GET', '/_data/repl/y')).text)).to.deep.equal({ n: 2 });

    conn.ws.send(JSON.stringify({ bucket: 'repl', key: 'y', isDeleted: true }));
    await waitFor(async () => (await api('GET', '/_data/repl/y')).status === 404, 3000, 'replicated delete');

    const status = JSON.parse((await api('GET', '/_data/_bucket_config/repl')).text);
    expect(status.status.replicationConnected).to.equal(true);
  });

  it('keeps the connection when another bucket\'s config is written', async () => {
    const before = connections.length;
    const current = connections[connections.length - 1].ws;
    await api('PUT', '/_data/_bucket_config/unrelated', { anything: 1 });
    await new Promise(r => setTimeout(r, 300));
    expect(connections.length).to.equal(before);
    expect(current.readyState).to.equal(WebSocket.OPEN);
  });

  it('reconnects after the master drops the connection', async () => {
    const before = connections.length;
    connections[connections.length - 1].ws.close();
    await waitFor(async () => connections.length > before, 9000, 'reconnect');
  });

  it('resyncs a bucket that is deleted and re-created with the same config', async () => {
    const config = { replication: true, replicationURI: `ws://127.0.0.1:${masterPort}/`, apiKey: 'master-key' };
    await api('PUT', '/_data/_bucket_config/repl', config);
    const before = connections.length;
    expect((await api('DELETE', '/_data/_bucket_config/repl')).status).to.be.below(300);
    await api('PUT', '/_data/_bucket_config/repl', config);
    // a new connection registers, so the master sends the whole bucket again
    const conn = await waitFor(async () => connections.slice(before).find(c => c.messages.length > 0), 5000, 'reconnect');
    expect(conn.messages[0].msg).to.equal('register-replication-client');
    conn.ws.send(JSON.stringify({ bucket: 'repl', data: [{ key: 'again', content: { n: 3 }, timestamp: new Date().toISOString() }] }));
    await waitFor(async () => (await api('GET', '/_data/repl/again')).status === 200, 3000, 'resynced key');
    await waitFor(async () => JSON.parse((await api('GET', '/_data/_bucket_config/repl')).text).status.replicationConnected === true,
      3000, 'status on the new bucket');
  });

  it('resyncs a bucket when it moves to or from memory', async () => {
    const config = { replication: true, replicationURI: `ws://127.0.0.1:${masterPort}/`, apiKey: 'master-key' };
    const before = connections.length;
    await api('PUT', '/_data/_bucket_config/repl', { ...config, persistenceDisabled: true });
    await waitFor(async () => connections.slice(before).find(c => c.messages.length > 0), 5000, 'reconnect');
    const after = connections.length;
    await api('PUT', '/_data/_bucket_config/repl', config);
    await waitFor(async () => connections.slice(after).find(c => c.messages.length > 0), 5000, 'reconnect');
  });

  it('disconnects when replication is turned off', async () => {
    const last = connections[connections.length - 1];
    const closed = new Promise(resolve => last.ws.once('close', resolve));
    await api('PUT', '/_data/_bucket_config/repl', { replication: false });
    await closed;
  });

  // Last: writing a bucket config restarts every replication connection.
  it('keeps the API key out of the status when the URI is malformed', async () => {
    // over wss:// the key goes in the query string, and ws quotes the whole
    // address in its invalid-URL error
    await api('PUT', '/_data/_bucket_config/badrepl', { replication: true, replicationURI: 'wss://bad host/', apiKey: 'topsecret' });
    try {
      const status = await waitFor(async () => {
        const s = JSON.parse((await api('GET', '/_data/_bucket_config/badrepl')).text).status.replicationStatus;
        return s && s !== 'not started' ? s : null;
      }, 3000, 'replication status');
      expect(status).to.include('api-key=***');
      expect(status).to.not.include('topsecret');
    } finally {
      await api('PUT', '/_data/_bucket_config/badrepl', { replication: false });
    }
  });
});

describe('compat: replication client keepalive', function () {
  this.timeout(15000);
  let master: WebSocket.Server;
  let httpServer: http.Server;
  let masterPort: number;
  const saved = { ...replicationTiming };
  const connections: WebSocket[] = [];

  before(async () => {
    await startServer();
    Object.assign(replicationTiming, { keepaliveInterval: 200, keepaliveGracePeriod: 200, keepaliveCheck: 25, reconnectDelay: 200 });
    httpServer = http.createServer();
    // A master that never answers pings, like one whose pong is stuck behind a long sync.
    master = new WebSocket.Server({ server: httpServer, autoPong: false });
    master.on('connection', ws => connections.push(ws));
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
    masterPort = (httpServer.address() as any).port;
  });

  after(async () => {
    await api('PUT', '/_data/_bucket_config/replslow', { replication: false });
    Object.assign(replicationTiming, saved);
    master.close();
    httpServer.close();
  });

  it('stays connected through a long bucket sync, and reconnects once the master falls silent', async () => {
    await api('PUT', '/_data/_bucket_config/replslow', { replication: true, replicationURI: `ws://127.0.0.1:${masterPort}/` });
    const ws = await waitFor(async () => connections[0], 5000, 'replication connect');

    // about 1.5 s of sending, while the keepalive allows 0.4 s without a pong
    const sync = Buffer.from(JSON.stringify({ bucket: 'replslow', data: [{ key: 'x', content: { s: 'y'.repeat(30000) }, timestamp: new Date().toISOString() }] }));
    const pieces = 15;
    const size = Math.ceil(sync.length / pieces);
    for (let i = 0; i < pieces; i += 1) {
      ws.send(sync.subarray(i * size, (i + 1) * size), { binary: false, fin: i === pieces - 1 });
      await new Promise(r => setTimeout(r, 100));
      expect(ws.readyState, `dropped after ${i + 1} of ${pieces} pieces`).to.equal(WebSocket.OPEN);
    }
    await waitFor(async () => (await api('GET', '/_data/replslow/x')).status === 200, 3000, 'synced key');
    expect(connections).to.have.length(1);

    // Silent from now on, and still no pongs: the client drops and reconnects.
    await waitFor(async () => connections.length > 1, 5000, 'reconnect');
  });
});
