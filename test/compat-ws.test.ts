// Black-box tests of the WebSocket API and the replication client, run against
// a real server. They pin down the messages clients see today.
import { expect } from 'chai';
import * as http from 'http';
import WebSocket = require('ws');
import { api, raw, startServer, waitFor, deviceId, TestClient, API_KEY } from './helpers/server';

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

  it('reconnects after the master drops the connection', async () => {
    const before = connections.length;
    connections[connections.length - 1].ws.close();
    await waitFor(async () => connections.length > before, 9000, 'reconnect');
  });

  it('disconnects when replication is turned off', async () => {
    const last = connections[connections.length - 1];
    const closed = new Promise(resolve => last.ws.once('close', resolve));
    await api('PUT', '/_data/_bucket_config/repl', { replication: false });
    await closed;
  });
});
