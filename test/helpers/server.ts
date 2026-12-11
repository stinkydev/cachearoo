// Boots one real Cachearoo server for the whole test run (the app and config
// are module singletons) and gives tests small HTTP and WebSocket clients.
import * as http from 'http';
import WebSocket = require('ws');
import { Cachearoo } from '../../src/cachearoo';
import { getDeviceId } from '../../src/device-id';

export const API_KEY = 'secret';
export const BASIC_AUTH = `Basic ${Buffer.from('admin:pw').toString('base64')}`;

let started: Promise<number> | null = null;
let instance: Cachearoo | null = null;

export function startServer(): Promise<number> {
  if (!started) {
    started = (async () => {
      instance = new Cachearoo();
      await instance.init();
      const server: http.Server = (instance as any).server;
      if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
      return (server.address() as any).port;
    })();
  }
  return started;
}

export function deviceId() {
  return getDeviceId();
}

export async function baseUrl() {
  return `http://127.0.0.1:${await startServer()}`;
}

export interface IRawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
}

// A request with the path sent exactly as given (fetch normalizes '..').
export async function raw(method: string, path: string, headers: Record<string, string> = {}, body?: string | Buffer): Promise<IRawResponse> {
  const port = await startServer();
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body: buf, text: buf.toString() });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export async function api(method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { 'API-Key': API_KEY, ...headers };
  let payload: string | undefined;
  if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    if (!('Content-Type' in h)) h['Content-Type'] = 'application/json';
  }
  return raw(method, path, h, payload);
}

export async function waitFor<T>(check: () => Promise<T | undefined | null | false>, timeoutMs = 5000, what = 'condition'): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await check().catch(() => undefined);
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}

// A WebSocket client that keeps every message and lets a test wait for one.
export class TestClient {
  public messages: any[] = [];
  public binary: Buffer[] = [];
  public socket: WebSocket;
  private waiters: Array<() => void> = [];
  public closed: Promise<void>;

  static async connect(query = 'id=test-client', options: WebSocket.ClientOptions = {}): Promise<TestClient> {
    const port = await startServer();
    const c = new TestClient();
    c.socket = new WebSocket(`ws://127.0.0.1:${port}/?${query}`, options);
    c.closed = new Promise(resolve => c.socket.on('close', () => resolve()));
    c.socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) c.binary.push(Buffer.from(data));
      else c.messages.push(JSON.parse(data.toString()));
      c.waiters.forEach(w => w());
    });
    await new Promise<void>((resolve, reject) => {
      c.socket.once('open', () => resolve());
      c.socket.once('error', reject);
      c.socket.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });
    // The server greets every connection with its device id.
    await c.next(m => m.id !== undefined && Object.keys(m).length === 1);
    return c;
  }

  send(obj: any) {
    this.socket.send(typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
  }

  // Resolves with (and consumes) the first message matching pred.
  next(pred: (m: any) => boolean, timeoutMs = 3000): Promise<any> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const i = this.messages.findIndex(pred);
        if (i === -1) return false;
        const [m] = this.messages.splice(i, 1);
        clearTimeout(timer);
        this.waiters = this.waiters.filter(w => w !== check);
        resolve(m);
        return true;
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w !== check);
        reject(new Error(`No matching message; got ${JSON.stringify(this.messages)}`));
      }, timeoutMs);
      if (!check()) this.waiters.push(check);
    });
  }

  async op(request: any, apiKey: string | null = API_KEY) {
    const id = `${Math.random()}`;
    this.send({ msg: 'datastore-operation', apiKey, request: { id, ...request } });
    return (await this.next(m => m.response && m.response.id === id)).response;
  }

  async register(events: any[], sendValues = true) {
    this.send({ msg: 'register-events', apiKey: API_KEY, events, sendValues });
    // Registration has no reply; a ping round trip shows it was processed.
    await this.roundTrip();
  }

  async roundTrip() {
    this.send({ msg: 'ping' });
    await this.next(m => m.pong !== undefined);
  }

  async quiet(ms = 150) {
    await new Promise(r => setTimeout(r, ms));
    return this.messages.splice(0);
  }

  close() {
    this.socket.close();
    return this.closed;
  }
}
