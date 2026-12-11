// Black-box tests of the REST API and static file serving, run against a real
// server. They pin down what clients see today, so a change of library under
// the server shows up here as a failure.
import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import { api, raw, startServer, waitFor, BASIC_AUTH, API_KEY } from './helpers/server';
import { config } from '../src/config';

const bucketDir = () => process.env.CACHEAROO_BUCKET_DIR;

describe('compat: REST API', function () {
  this.timeout(10000);

  before(async () => {
    await startServer();
  });

  it('adds the standard headers and CORS headers to every response', async () => {
    const res = await raw('GET', '/_ping');
    expect(res.status).to.equal(200);
    expect(res.headers['x-served-by']).to.match(/^Cachearoo ver /);
    expect(new Date(res.headers['x-timestamp'] as string).toString()).to.not.equal('Invalid Date');
    expect(res.headers['access-control-allow-origin']).to.equal('*');
    expect(res.headers['access-control-allow-methods']).to.equal('GET,PUT,POST,DELETE,OPTIONS,PATCH');
    expect(res.headers['access-control-expose-headers']).to.equal('X-Timestamp');
    const body = JSON.parse(res.text);
    expect(body).to.have.keys('httpRequestCount', 'httpRequestsPerSec', 'timestamp', 'backend');
  });

  it('answers OPTIONS with 200 and no body on any path', async () => {
    const res = await raw('OPTIONS', '/_data/anything/at/all');
    expect(res.status).to.equal(200);
    expect(res.text).to.equal('');
  });

  it('requires the API key for data', async () => {
    const res = await raw('GET', '/_data/b1/k');
    expect(res.status).to.equal(401);
    expect(res.text).to.equal('401 Unauthorized');
    const lower = await raw('GET', '/_DATA/b1/k');
    expect(lower.status).to.equal(401);
  });

  it('allows reads without the key when public read is on, but not writes', async () => {
    await api('PUT', '/_data/pub/k', { a: 1 });
    config.publicRead = true;
    try {
      expect((await raw('GET', '/_data/pub/k')).status).to.equal(200);
      expect((await raw('PUT', '/_data/pub/k', { 'Content-Type': 'application/json' }, '{}')).status).to.equal(401);
    } finally {
      config.publicRead = false;
    }
  });

  it('rejects writes that are not JSON', async () => {
    const res = await raw('PUT', '/_data/b1/k', { 'API-Key': API_KEY, 'Content-Type': 'text/plain' }, 'x');
    expect(res.status).to.equal(400);
    expect(res.text).to.equal('Wrong content type text/plain');
  });

  it('writes and reads a key', async () => {
    const put = await api('PUT', '/_data/b1/k', { a: 1, b: [1, 2] });
    expect(put.status).to.equal(200);
    expect(put.text).to.equal('');
    const get = await api('GET', '/_data/b1/k');
    expect(get.status).to.equal(200);
    expect(get.headers['content-type']).to.equal('application/json; charset=utf-8');
    expect(get.headers['x-write-timestamp']).to.be.a('string');
    expect(JSON.parse(get.text)).to.deep.equal({ a: 1, b: [1, 2] });
  });

  it('matches routes case-insensitively and with a trailing slash', async () => {
    await api('PUT', '/_data/b1/case', { c: 1 });
    expect(JSON.parse((await api('GET', '/_DATA/b1/case')).text)).to.deep.equal({ c: 1 });
    expect(JSON.parse((await api('GET', '/_data/b1/case/')).text)).to.deep.equal({ c: 1 });
  });

  it('decodes percent-encoded bucket and key names', async () => {
    await api('PUT', '/_data/b%20x/a%20b', { s: 1 });
    const list = JSON.parse((await api('GET', '/_data/b%20x?keysOnly=true')).text);
    expect(list.map((o: any) => o.key)).to.deep.equal(['a b']);
  });

  it('answers HEAD like GET without a body', async () => {
    const res = await api('HEAD', '/_data/b1/k');
    expect(res.status).to.equal(200);
    expect(res.text).to.equal('');
  });

  it('PUT and POST to a key are the same', async () => {
    await api('POST', '/_data/b1/viapost', { p: 1 });
    expect(JSON.parse((await api('GET', '/_data/b1/viapost')).text)).to.deep.equal({ p: 1 });
  });

  it('only accepts objects and arrays as JSON bodies', async () => {
    expect((await api('PUT', '/_data/b1/num', '5')).status).to.equal(400);
    expect((await api('PUT', '/_data/b1/str', '"x"')).status).to.equal(400);
    expect((await api('PUT', '/_data/b1/bad', '{nope')).status).to.equal(400);
    const arr = await api('PUT', '/_data/b1/arr', [1, 2]);
    expect(arr.status).to.equal(200);
  });

  it('stores an empty JSON body as an empty object', async () => {
    const res = await raw('PUT', '/_data/b1/empty', { 'API-Key': API_KEY, 'Content-Type': 'application/json' });
    expect(res.status).to.equal(200);
    expect(JSON.parse((await api('GET', '/_data/b1/empty')).text)).to.deep.equal({});
  });

  it('refuses a body over 10 MB', async () => {
    const big = JSON.stringify({ s: 'x'.repeat(10 * 1024 * 1024 + 10) });
    expect((await api('PUT', '/_data/b1/big', big)).status).to.equal(413);
  });

  it('POST to a bucket generates a key and returns its location', async () => {
    const res = await api('POST', '/_data/b%20x', { g: 1 });
    expect(res.status).to.equal(201);
    expect(res.text).to.equal('Created');
    expect(res.headers.location).to.match(/^\/_data\/b%20x\/gen_\d+/);
    expect(res.headers['access-control-expose-headers']).to.equal('Location');
  });

  it('refuses session-expiring keys over REST', async () => {
    const res = await api('PUT', '/_data/b1/s', { a: 1 }, { Expire: 'session' });
    expect(res.status).to.equal(400);
    expect(res.text).to.equal('Session expiration keys cannot be written with REST protocol');
  });

  it('answers 412 for FailIfExists on an existing key', async () => {
    const res = await api('PUT', '/_data/b1/k', { a: 2 }, { FailIfExists: 'true' });
    expect(res.status).to.equal(412);
    expect(JSON.parse(res.text)).to.deep.equal({ error: 'Key k already exists', code: 412 });
    const fresh = await api('PUT', '/_data/b1/fresh', { a: 2 }, { FailIfExists: 'true' });
    expect(fresh.status).to.equal(200);
  });

  it('answers 404 with a JSON error for a missing key', async () => {
    const res = await api('GET', '/_data/b1/missing');
    expect(res.status).to.equal(404);
    expect(JSON.parse(res.text).code).to.equal(404);
  });

  it('lists a bucket, with filter and keysOnly', async () => {
    await api('PUT', '/_data/lst/a1', { n: 1 });
    await api('PUT', '/_data/lst/a2', { n: 2 });
    await api('PUT', '/_data/lst/b1', { n: 3 });
    const all = JSON.parse((await api('GET', '/_data/lst')).text);
    expect(all.map((o: any) => o.key)).to.deep.equal(['a1', 'a2', 'b1']);
    expect(all[0].content).to.deep.equal({ n: 1 });
    const filtered = JSON.parse((await api('GET', '/_data/lst?filter=a')).text);
    expect(filtered.map((o: any) => o.key)).to.deep.equal(['a1', 'a2']);
    // a key equal to the filter matches it
    const exact = JSON.parse((await api('GET', '/_data/lst?filter=a2')).text);
    expect(exact.map((o: any) => o.key)).to.deep.equal(['a2']);
    const exactKeys = JSON.parse((await api('GET', '/_data/lst?filter=a2&keysOnly=true')).text);
    expect(exactKeys.map((o: any) => o.key)).to.deep.equal(['a2']);
    const exactMeta = JSON.parse((await api('GET', '/_meta/lst?filter=b1')).text);
    expect(exactMeta.map((o: any) => o.key)).to.deep.equal(['b1']);
    const keys = JSON.parse((await api('GET', '/_data/lst?keysOnly=true')).text);
    expect(keys[0]).to.have.keys('key', 'timestamp', 'size', 'expire');
    const meta = JSON.parse((await api('GET', '/_meta/lst')).text);
    expect(meta.map((o: any) => o.key)).to.deep.equal(['a1', 'a2', 'b1']);
  });

  it('patches a key with JSON Patch', async () => {
    await api('PUT', '/_data/b1/p', { a: 1, list: [1, 2] });
    const res = await api('PATCH', '/_data/b1/p', [
      { op: 'replace', path: '/a', value: 5 },
      { op: 'add', path: '/list/-', value: 3 },
    ]);
    expect(res.status).to.equal(200);
    expect(JSON.parse(res.text)).to.deep.equal({ a: 5, list: [1, 2, 3] });
    expect(JSON.parse((await api('GET', '/_data/b1/p')).text)).to.deep.equal({ a: 5, list: [1, 2, 3] });
    const quiet = await api('PATCH', '/_data/b1/p', { op: 'remove', path: '/a' }, { RemoveDataFromReply: 'true' });
    expect(JSON.parse(quiet.text)).to.deep.equal({});
    expect(JSON.parse((await api('GET', '/_data/b1/p')).text)).to.deep.equal({ list: [1, 2, 3] });
  });

  it('applies concurrent patches to one key one after another', async () => {
    await api('PUT', '/_data/conc/k', { list: [] });
    await api('PUT', '/_data/conc/other', { list: [] });
    await Promise.all(Array.from({ length: 25 }, (_, i) => [
      api('PATCH', '/_data/conc/k', [{ op: 'add', path: '/list/-', value: i }]),
      api('PATCH', '/_data/conc/other', [{ op: 'add', path: '/list/-', value: i }]),
    ]).flat());
    for (const key of ['k', 'other']) {
      const list = JSON.parse((await api('GET', `/_data/conc/${key}`)).text).list;
      expect(list.slice().sort((a: number, b: number) => a - b)).to.deep.equal(Array.from({ length: 25 }, (_, i) => i));
    }
  });

  it('saves a patch that replaces the whole value', async () => {
    await api('PUT', '/_data/b1/root', { a: 1 });
    const res = await api('PATCH', '/_data/b1/root', [{ op: 'replace', path: '', value: { b: 2 } }]);
    expect(JSON.parse(res.text)).to.deep.equal({ b: 2 });
    expect(JSON.parse((await api('GET', '/_data/b1/root')).text)).to.deep.equal({ b: 2 });
    await api('PATCH', '/_data/b1/root', [{ op: 'add', path: '', value: [3] }]);
    expect(JSON.parse((await api('GET', '/_data/b1/root')).text)).to.deep.equal([3]);
  });

  it('answers 500 for a patch that does not apply', async () => {
    const res = await api('PATCH', '/_data/b1/p', [{ op: 'remove', path: '/nothing' }]);
    expect(res.status).to.equal(500);
    expect(JSON.parse(res.text)).to.deep.equal({ error: 'Value at nothing does not exist', code: 500 });
    const bad = await api('PATCH', '/_data/b1/p', [{ op: 'frobnicate', path: '/a' }]);
    expect(JSON.parse(bad.text).error).to.equal('invalid operation: frobnicate');
  });

  it('deletes a key and a bucket', async () => {
    await api('PUT', '/_data/del/k', { a: 1 });
    const res = await api('DELETE', '/_data/del/k');
    expect(res.status).to.equal(200);
    expect(res.text).to.equal('ok');
    expect((await api('GET', '/_data/del/k')).status).to.equal(404);
    const bucket = await api('DELETE', '/_data/del');
    expect(bucket.text).to.equal('ok');
  });

  it('protects /_auth and /_admin with basic auth', async () => {
    const res = await raw('GET', '/_auth');
    expect(res.status).to.equal(401);
    expect(res.headers['www-authenticate']).to.equal('Basic realm=Authorization Required');
    expect((await raw('GET', '/_auth', { Authorization: `Basic ${Buffer.from('admin:wrong').toString('base64')}` })).status).to.equal(401);
    const ok = await raw('GET', '/_auth', { Authorization: BASIC_AUTH });
    expect(ok.status).to.equal(200);
    expect(JSON.parse(ok.text)).to.deep.equal({ apiKey: API_KEY, version: config.version });
    expect((await raw('GET', '/_admin/')).status).to.equal(401);
  });

  it('serves the device id and status', async () => {
    const id = JSON.parse((await raw('GET', '/_id')).text);
    expect(id).to.have.keys('id');
    const status = JSON.parse((await raw('GET', '/_status')).text);
    expect(status.webSocketConnections).to.have.keys('numberOfClients', 'clients');
  });

  it('redirects / to the admin page', async () => {
    const res = await raw('GET', '/');
    expect(res.status).to.equal(302);
    expect(res.headers.location).to.equal('/_admin');
  });

  it('answers 404 for an unknown path', async () => {
    expect((await raw('GET', '/no/such/thing')).status).to.equal(404);
  });
});

describe('compat: static files', function () {
  this.timeout(10000);
  let wwwDir: string;

  before(async () => {
    await startServer();
    wwwDir = path.join(bucketDir(), 'site', 'www');
    fs.mkdirSync(path.join(wwwDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(wwwDir, 'index.html'), '<h1>site</h1>');
    fs.writeFileSync(path.join(wwwDir, 'a.txt'), '0123456789');
    fs.writeFileSync(path.join(wwwDir, '.hidden'), 'secret');
    fs.writeFileSync(path.join(wwwDir, 'sub', 'index.html'), 'sub');
    // Writing a bucket's config is what makes the server add its static route.
    await api('PUT', '/_data/_bucket_config/site', {});
    await waitFor(async () => (await raw('GET', '/site/a.txt')).status === 200, 5000, 'bucket route');
  });

  it('serves index.html for a directory, and redirects to add the slash', async () => {
    const res = await raw('GET', '/site/');
    expect(res.status).to.equal(200);
    expect(res.text).to.equal('<h1>site</h1>');
    expect(res.headers['content-type']).to.equal('text/html; charset=utf-8');
    const redirect = await raw('GET', '/site/sub');
    expect(redirect.status).to.equal(301);
    expect(redirect.headers.location).to.equal('/site/sub/');
  });

  it('sends caching headers and honours If-None-Match', async () => {
    const res = await raw('GET', '/site/a.txt');
    expect(res.text).to.equal('0123456789');
    expect(res.headers['accept-ranges']).to.equal('bytes');
    expect(res.headers['last-modified']).to.be.a('string');
    const again = await raw('GET', '/site/a.txt', { 'If-None-Match': res.headers.etag as string });
    expect(again.status).to.equal(304);
  });

  it('serves byte ranges', async () => {
    const res = await raw('GET', '/site/a.txt', { Range: 'bytes=2-5' });
    expect(res.status).to.equal(206);
    expect(res.text).to.equal('2345');
    expect(res.headers['content-range']).to.equal('bytes 2-5/10');
    expect((await raw('GET', '/site/a.txt', { Range: 'bytes=50-60' })).status).to.equal(416);
  });

  it('does not serve dotfiles or leave the folder', async () => {
    expect((await raw('GET', '/site/.hidden')).status).to.equal(404);
    expect((await raw('GET', '/site/../site/a.txt')).status).to.be.oneOf([200, 403, 404]);
    expect((await raw('GET', '/site/sub/../../../config.json')).status).to.be.oneOf([403, 404]);
    expect((await raw('GET', '/site/%2e%2e/%2e%2e/x')).status).to.be.oneOf([403, 404]);
  });

  it('serves a virtual path', async () => {
    await api('PUT', '/_data/_virtual_paths_config/vp', { virtualPath: 'vp', physicalPath: wwwDir });
    await waitFor(async () => (await raw('GET', '/vp/a.txt')).status === 200, 5000, 'virtual path');
    expect((await raw('GET', '/vp/a.txt')).text).to.equal('0123456789');
  });
});
