import { expect } from 'chai';
import * as http from 'http';
import * as net from 'net';
import * as crypto from 'crypto';
import WebSocket = require('ws');
import { SubscriptionIndex } from '../src/api/ws/subscriptions';
import { KeyedMutex, Mutex } from '../src/mutex';
import * as jsonPatch from '../src/json-patch';
import { parseBasicAuth } from '../src/security';
import { WSAPI } from '../src/api/ws/ws-api';
import { waitFor } from './helpers/server';

describe('SubscriptionIndex', () => {
  const matches = (index: SubscriptionIndex<string>, bucket: any, key: any) => {
    const out: string[] = [];
    index.forEachSubscriber(bucket, key, c => out.push(c));
    return out.sort();
  };

  it('matches exact and wildcard registrations, each client once', () => {
    const index = new SubscriptionIndex<string>();
    index.set('exact', [{ bucket: 'b', key: 'k' }]);
    index.set('anyKey', [{ bucket: 'b', key: '*' }]);
    index.set('anyBucket', [{ bucket: '*', key: 'k' }]);
    index.set('all', [{ bucket: '*', key: '*' }]);
    index.set('many', [{ bucket: 'b', key: 'k' }, { bucket: 'b', key: '*' }, { bucket: '*', key: '*' }]);
    index.set('other', [{ bucket: 'b', key: 'other' }, { bucket: 'c', key: 'k' }]);
    expect(matches(index, 'b', 'k')).to.deep.equal(['all', 'anyBucket', 'anyKey', 'exact', 'many']);
    expect(matches(index, 'b', 'x')).to.deep.equal(['all', 'anyKey', 'many']);
    expect(matches(index, 'c', 'k')).to.deep.equal(['all', 'anyBucket', 'many', 'other']);
  });

  it('compares like === did: a number is not the same key as a string', () => {
    const index = new SubscriptionIndex<string>();
    index.set('num', [{ bucket: 'b', key: 1 }]);
    expect(matches(index, 'b', '1')).to.deep.equal([]);
    expect(matches(index, 'b', 1)).to.deep.equal(['num']);
  });

  it('replaces and removes a client\'s registrations', () => {
    const index = new SubscriptionIndex<string>();
    index.set('c', [{ bucket: 'b', key: 'k' }]);
    index.set('c', [{ bucket: 'b2', key: 'k' }]);
    expect(matches(index, 'b', 'k')).to.deep.equal([]);
    expect(matches(index, 'b2', 'k')).to.deep.equal(['c']);
    index.remove('c');
    expect(matches(index, 'b2', 'k')).to.deep.equal([]);
    expect((index as any).index.size).to.equal(0);
  });

  it('registers nothing for registrations that are not objects', () => {
    const index = new SubscriptionIndex<string>();
    index.set('a', undefined);
    index.set('b', 'nonsense');
    index.set('c', [null, 5, { bucket: 'b', key: 'k' }]);
    expect(matches(index, 'b', 'k')).to.deep.equal(['c']);
  });
});

describe('Mutex and KeyedMutex', () => {
  const tick = () => new Promise(r => setImmediate(r));

  it('runs holders of one mutex one at a time, in order', async () => {
    const m = new Mutex();
    const order: string[] = [];
    const work = async (name: string) => {
      const release = await m.acquire();
      order.push(`${name}+`);
      await tick();
      order.push(`${name}-`);
      release();
    };
    await Promise.all([work('a'), work('b'), work('c')]);
    expect(order).to.deep.equal(['a+', 'a-', 'b+', 'b-', 'c+', 'c-']);
  });

  it('lets different keys run at the same time and forgets idle keys', async () => {
    const locks = new KeyedMutex();
    const a = await locks.acquire('a');
    const b = await locks.acquire('b'); // would hang if keys shared a lock
    let secondA = false;
    const waiting = locks.acquire('a').then((r) => { secondA = true; return r; });
    await tick();
    expect(secondA).to.equal(false);
    a();
    const a2 = await waiting;
    expect(secondA).to.equal(true);
    a2();
    b();
    b(); // releasing twice is harmless
    expect(locks.size).to.equal(0);
  });
});

describe('json-patch port', () => {
  it('changes the document in place and accepts a single operation', () => {
    const doc = { a: 1, list: [1, 2] };
    const out = jsonPatch.apply(doc, { op: 'add', path: '/list/-', value: 3 });
    expect(out).to.equal(doc);
    expect(doc).to.deep.equal({ a: 1, list: [1, 2, 3] });
  });

  it('supports every operation', () => {
    const doc = { a: { b: 1 }, c: [1, 2, 3], 'x/y': 1, 'm~n': 2 };
    const out = jsonPatch.apply(doc, [
      { op: 'test', path: '/a', value: { b: 1 } },
      { op: 'copy', from: '/a', path: '/copy' },
      { op: 'move', from: '/c/0', path: '/c/2' },
      { op: 'replace', path: '/x~1y', value: 9 },
      { op: 'remove', path: '/m~0n' },
    ]);
    expect(out).to.deep.equal({ a: { b: 1 }, c: [2, 3, 1], 'x/y': 9, copy: { b: 1 } });
  });

  it('leaves the document alone for a copy or move onto the same path', () => {
    expect(jsonPatch.apply({ a: 1 }, { op: 'copy', from: '/a', path: '/a' })).to.deep.equal({ a: 1 });
    expect(jsonPatch.apply([1, 2], { op: 'copy', from: '/0', path: '/0' })).to.deep.equal([1, 2]);
    expect(jsonPatch.apply({ a: { b: 1 } }, { op: 'move', from: '/a/b', path: '/a/b' })).to.deep.equal({ a: { b: 1 } });
  });

  it('keeps the old errors', () => {
    const err = (patch: any, doc: any = { a: 1 }) => {
      try {
        jsonPatch.apply(doc, patch);
      } catch (e) {
        return `${e.name}: ${e.message}`;
      }
      return 'no error';
    };
    expect(err({ op: 'remove', path: '/b' })).to.equal('PatchConflictError: Value at b does not exist');
    expect(err({ op: 'test', path: '/a', value: 2 })).to.equal('PatchTestFailed: Patch test failed');
    expect(err({ op: 'nope', path: '/a' })).to.equal('InvalidPatch: invalid operation: nope');
    expect(err({ op: 'add', path: 'a', value: 1 })).to.equal('InvalidPointer: Invalid pointer');
    expect(err('x')).to.equal('InvalidPatch: patch must be an object or array');
    expect(err({ op: 'add', path: '/x', value: 1 }, 5)).to.equal('no error');
  });
});

describe('parseBasicAuth', () => {
  const header = (s: string) => `Basic ${Buffer.from(s).toString('base64')}`;
  it('splits at the first colon', () => {
    expect(parseBasicAuth(header('user:pa:ss'))).to.deep.equal({ name: 'user', pass: 'pa:ss' });
    expect(parseBasicAuth(`  bAsIc   ${Buffer.from('u:p').toString('base64')} `)).to.deep.equal({ name: 'u', pass: 'p' });
  });
  it('rejects anything else', () => {
    expect(parseBasicAuth(undefined)).to.equal(undefined);
    expect(parseBasicAuth('Bearer abc')).to.equal(undefined);
    expect(parseBasicAuth(header('nocolon'))).to.equal(undefined);
  });
});

describe('WebSocket keepalive', function () {
  this.timeout(5000);
  let server: http.Server;
  let api: WSAPI;
  let port: number;

  before(async () => {
    server = http.createServer();
    api = new WSAPI({} as any);
    api.init(server, null, false, { keepaliveInterval: 100, keepaliveGracePeriod: 100 });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as any).port;
  });

  after(() => {
    api.close();
    server.close();
  });

  const open = async (options: WebSocket.ClientOptions) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, options);
    await new Promise(resolve => ws.once('open', resolve));
    return ws;
  };

  it('keeps a client that is still sending a long message, though it does not answer pings', async () => {
    // A raw client that never answers pings, like one whose pong is stuck
    // behind its own upload. It sends one text message in many fragments.
    const sock = net.connect(port, '127.0.0.1');
    let closed = false;
    sock.on('close', () => { closed = true; });
    let received = Buffer.alloc(0);
    sock.on('data', (d) => { received = Buffer.concat([received, d]); });
    sock.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await waitFor(async () => received.includes('\r\n\r\n'), 2000, 'handshake');
    const frame = (opcode: number, fin: boolean, text: string) => {
      const payload = Buffer.from(text);
      const mask = crypto.randomBytes(4);
      return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | payload.length]), mask,
        Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))]);
    };
    const message = JSON.stringify({ msg: 'ping', padding: 'x'.repeat(100) });
    const pieces = message.match(/.{1,8}/g);
    // about 1.2 s of sending, while the keepalive allows 0.2 s of silence
    for (let i = 0; i < pieces.length; i += 1) {
      sock.write(frame(i === 0 ? 1 : 0, i === pieces.length - 1, pieces[i]));
      await new Promise(r => setTimeout(r, 1200 / pieces.length));
      expect(closed, `dropped after ${i + 1} of ${pieces.length} fragments`).to.equal(false);
    }
    await waitFor(async () => received.includes('pong'), 2000, 'pong for the whole message');
    // Once it stops sending, it is dropped.
    await waitFor(async () => closed, 2000, 'drop after silence');
  });

  it('drops a client that does not answer pings, and keeps one that does', async () => {
    const silent = await open({ autoPong: false });
    const healthy = await open({});
    const dropped = new Promise(resolve => silent.once('close', resolve));
    await dropped;
    await waitFor(async () => api.getClientConnectionInfo().numberOfClients === 1, 2000, 'server cleanup');
    // well past several ping rounds, the client that answers is still there
    await new Promise(r => setTimeout(r, 500));
    expect(healthy.readyState).to.equal(WebSocket.OPEN);
    expect(api.getClientConnectionInfo().numberOfClients).to.equal(1);
    healthy.close();
  });
});
