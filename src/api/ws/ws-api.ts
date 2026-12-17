import { WebSocketServer, WebSocket, RawData } from 'ws';
import { IncomingMessage, Server } from 'http';
import { Duplex } from 'stream';
import { WSAPIDataStoreOperations } from './ws-datastore-operations';
import { SubscriptionIndex } from './subscriptions';

import { getDeviceId } from '../../device-id';

import { DataStore } from '../../datastore/datastore';
import { logger } from '../../logger';
import { FORBIDDEN } from '../../store-error';

const MAX_OBJ_SIZE = 1024 * 1024 * 128;

// A client that sends nothing for KEEPALIVE_INTERVAL is pinged, and dropped
// if it still sends nothing (not even the pong) within KEEPALIVE_GRACE.
// Any bytes from the client count, not just whole messages: during a long
// upload its pong waits behind the data. These are the defaults, and the
// behaviour, of the 'websocket' package the server used before.
const KEEPALIVE_INTERVAL = 20000;
const KEEPALIVE_GRACE = 10000;

// The 'websocket' package the server used before sent every message in frames
// of at most 16 KiB, and clients built on that package (the cachearoo client
// library, older replicas) refuse a single frame over 1 MiB by default. So
// larger messages go out in frames of this size, as before.
export const FRAME_SIZE = 16 * 1024;

// A message ready to send: small text as a string, anything that may need
// more than one frame as bytes. A UTF-16 code unit is at most 3 bytes of UTF-8.
type Outgoing = string | Buffer;

function prepareText(text: string): Outgoing {
  return text.length * 3 <= FRAME_SIZE ? text : Buffer.from(text);
}

function sendFramed(socket: WebSocket, data: Outgoing, binary: boolean) {
  if (typeof data === 'string' || data.length <= FRAME_SIZE) {
    socket.send(data, { binary });
    return;
  }
  // Sent in one synchronous loop, so no other message can come in between.
  for (let offset = 0; offset < data.length; offset += FRAME_SIZE) {
    const end = Math.min(offset + FRAME_SIZE, data.length);
    socket.send(data.subarray(offset, end), { binary, fin: end === data.length });
  }
}

interface IBroadcastObject {
  bucket: string;
  key: string;
  timestamp: string;
  originRequestId: string;
  clientId?: string;
  isDeleted?: boolean;
  value?: any;
}

interface IConnectionInfo {
  clientId: string;
  bytesSent: number;
  reads: number;
  writes: number;
  events: number;
  connectedSince: string;
  remoteAddress: string;
}

interface IBinaryHeader {
  type: number;
  bucket: string;
  key: string;
  apiKey: string;
}

export interface IWSAPIOptions {
  keepaliveInterval?: number;
  keepaliveGracePeriod?: number;
}

// One connected client. Other modules hold on to it as the "connection": the
// datastore operations reply through send(), and it is the userdata of the
// writes it makes, which is how a client is spared the echo of its own write.
export class WSClient {
  public info: IConnectionInfo;
  // as the client sent them; the replication sync reads this
  public registeredEvents: any = [];
  public isReplication = false;
  public sendValues = true;
  public callback: any = null;

  public lastSeen = Date.now();
  public pingSentAt = 0;

  constructor(public readonly socket: WebSocket, info: IConnectionInfo) {
    this.info = info;
  }

  // A string goes as a text message, a Buffer as binary unless binary is false.
  public send(payload: string | Buffer, binary = typeof payload !== 'string') {
    sendFramed(this.socket, typeof payload === 'string' ? prepareText(payload) : payload, binary);
  }
}

function bufferToHeader(buffer: Buffer): IBinaryHeader {
  const bucketLength = buffer[1];
  const keyLength = buffer[2];
  const apiKeyLength = buffer[3];
  const res: IBinaryHeader = {
    type: buffer[0],
    bucket: '',
    key: '',
    apiKey: '',
  };

  let offset = 4;
  res.bucket = buffer.toString('utf-8', offset, offset + bucketLength);
  offset += bucketLength;

  res.key = buffer.toString('utf-8', offset, offset + keyLength);
  offset += keyLength;

  res.apiKey = buffer.toString('utf-8', offset, offset + apiKeyLength);

  return res;
}

function queryParam(url: string | undefined, name: string): string | undefined {
  try {
    const value = new URL(url || '/', 'http://localhost').searchParams.get(name);
    return value === null ? undefined : value;
  } catch (e) {
    return undefined;
  }
}

// Node takes the HTTP server's 'error' listener off the socket before it
// emits 'upgrade', so add one: a client that resets the connection would
// otherwise crash the process. Destroy the socket once the reply is written,
// as ws does, so a client that never closes its side can't hold it open.
function rejectUpgrade(socket: Duplex, status: number, reason: string) {
  socket.on('error', () => socket.destroy());
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export class WSAPI {
  private wsServer: WebSocketServer;
  private wsClients = new Set<WSClient>();
  private subscriptions = new SubscriptionIndex<WSClient>();
  private dsOperations: WSAPIDataStoreOperations;
  private apiKey: string | null;
  private publicReadOk: boolean;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private httpServer: Server | null = null;
  private onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => this.handleUpgrade(req, socket, head);

  public onSynchronizeReplicationClient: any = null;

  constructor(datastore: DataStore) {
    this.dsOperations = new WSAPIDataStoreOperations(datastore);
  }

  public init(server: Server, apiKey: string | null, publicReadOk: boolean, options: IWSAPIOptions = {}) {
    this.apiKey = apiKey;
    this.publicReadOk = publicReadOk;

    this.wsServer = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      maxPayload: MAX_OBJ_SIZE,
      perMessageDeflate: false,
      // Accept without choosing a subprotocol, as before.
      handleProtocols: () => false,
    });
    this.httpServer = server;
    server.on('upgrade', this.onUpgrade);

    const interval = options.keepaliveInterval ?? KEEPALIVE_INTERVAL;
    const grace = options.keepaliveGracePeriod ?? KEEPALIVE_GRACE;
    this.keepaliveTimer = setInterval(() => this.checkKeepalive(interval, grace), Math.max(20, Math.min(interval, grace) / 4));
    this.keepaliveTimer.unref();
  }

  public close() {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
    if (this.httpServer) this.httpServer.off('upgrade', this.onUpgrade);
    for (const client of this.wsClients) client.socket.terminate();
  }

  private checkKeepalive(interval: number, grace: number) {
    const now = Date.now();
    for (const client of this.wsClients) {
      if (client.pingSentAt === 0) {
        if (now - client.lastSeen >= interval) {
          client.pingSentAt = now;
          try {
            client.socket.ping();
          } catch (e) {
            // the socket is closing; its 'close' cleans up
          }
        }
      } else if (now - client.pingSentAt >= grace) {
        logger.warn(`ws client (${client.info.remoteAddress}) did not answer keepalive, dropping it`);
        client.socket.terminate();
      }
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (queryParam(req.url, 'id') === getDeviceId()) {
      logger.warn('Rejecting connection with same id');
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    this.wsServer.handleUpgrade(req, socket, head, ws => this.onConnection(ws, req, socket));
  }

  private onConnection(socket: WebSocket, request: IncomingMessage, raw: Duplex) {
    const connection = new WSClient(socket, {
      clientId: queryParam(request.url, 'id'),
      bytesSent: 0,
      reads: 0,
      writes: 0,
      events: 0,
      connectedSince: new Date().toISOString(),
      remoteAddress: (request.headers['x-forwarded-for'] || request.socket.remoteAddress) as string,
    });
    connection.callback = this.onSynchronizeReplicationClient;
    this.wsClients.add(connection);

    try {
      connection.send(JSON.stringify({ id: getDeviceId() }));
    } catch (e) {
      logger.error(`Could not send device id: ${e.message}`);
    }

    // Any bytes from the client show it is there: a frame of a long message,
    // a pong, anything. (ws has already attached its own reader.)
    raw.on('data', () => {
      connection.lastSeen = Date.now();
      connection.pingSentAt = 0;
    });

    socket.on('message', (data: RawData, isBinary: boolean) => {
      // binaryType is the default 'nodebuffer', so data is a Buffer
      const buffer = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
      if (isBinary) {
        this.onBinaryMessage(connection, buffer);
      } else {
        this.onTextMessage(connection, buffer.toString('utf8'));
      }
    });

    // A socket error (e.g. a client with a poor connection that resets) emits
    // 'error'; without a listener the process would crash. Log it and let the
    // following 'close' clean up.
    socket.on('error', (err: Error) => {
      logger.warn(`ws client error (${connection.info.remoteAddress}): ${err && err.message ? err.message : err}`);
    });

    socket.on('close', () => {
      this.dsOperations.deleteSessionExpiringKeys(connection);
      this.subscriptions.remove(connection);
      this.wsClients.delete(connection);
    });
  }

  private onBinaryMessage(connection: WSClient, data: Buffer) {
    try {
      if (data.length >= 128) {
        const header = bufferToHeader(data.subarray(0, 127));
        if ((this.apiKey) && (this.apiKey !== header.apiKey)) {
          return connection.send(JSON.stringify({ response: { error: 'Not authorized to send event' } }));
        }
        this.wsBroadcastBinary(header.bucket, header.key, data, connection);
      }
    } catch (err) {
      logger.error(err);
    }
  }

  private onTextMessage(connection: WSClient, text: string) {
    try {
      connection.info.bytesSent = connection.info.bytesSent + text.length;
      const obj = JSON.parse(text);
      if (obj.msg === 'register-events') {
        if ((this.apiKey) && ((this.apiKey !== obj.apiKey) && (!this.publicReadOk))) {
          return;
        }
        this.register(connection, obj.events, false);
        connection.sendValues = obj.sendValues;
      }

      if (obj.msg === 'register-replication-client') {
        if ((this.apiKey) && (this.apiKey !== obj.apiKey)) {
          if (!this.publicReadOk) {
            return connection.send(JSON.stringify({ response: { error: 'Not authorized' } }));
          }
        }
        this.register(connection, obj.events, true);
        if (connection.callback != null) {
          connection.callback(connection, sendBucket);
        }
      }

      if (obj.msg === 'datastore-operation') {
        if ((this.apiKey) && ((this.apiKey !== obj.apiKey))) {
          const isRead = this.dsOperations.isReadOperation(obj);
          if ((!isRead) || (isRead && !this.publicReadOk)) {
            return connection.send(JSON.stringify({ response: { id: obj.request.id, error: { code: FORBIDDEN, message: 'Not authorized' } } }));
          }
        }

        this.dsOperations.processOperation(obj, connection)
          .catch(err => logger.error(`WSAPI datastore operation error: ${err.stack}`));
      }

      if (obj.msg === 'event-broadcast') {
        if ((this.apiKey) && (this.apiKey !== obj.apiKey)) {
          return connection.send(JSON.stringify({ response: { error: 'Not authorized to send event' } }));
        }

        if (obj.event.bucket) {
          obj.event.bucket = `${obj.event.bucket}`;
        }
        this.wsBroadcastChange(
          obj.event.bucket,
          obj.event.key,
          obj.event.value,
          false,
          connection,
          new Date().toISOString(),
        );
      }

      if (obj.msg === 'ping') {
        connection.send(JSON.stringify({ pong: new Date().toISOString() }));
      }

    } catch (e) {
      logger.error(e);
      connection.send(JSON.stringify({ response: { error: 'Message is not valid JSON' } }));
    }
  }

  // Exposed for the benchmark and tests.
  public register(connection: WSClient, events: any, isReplication: boolean) {
    connection.registeredEvents = events;
    connection.isReplication = isReplication;
    this.subscriptions.set(connection, events);
  }

  public getClientConnectionInfo() {
    const res = { numberOfClients: this.wsClients.size, clients: [] as any[] };
    this.wsClients.forEach(client => res.clients.push(client.info));
    return res;
  }

  public setSynchronizeReplicationClientCallback (func: any) {
    this.onSynchronizeReplicationClient = func;
  }

  // Send to one subscriber without letting a failure (e.g. a dead/poor socket)
  // abort the broadcast loop or propagate back into the datastore write path.
  private safeSend(destination: WSClient, payload: Outgoing, binary: boolean) {
    try {
      destination.send(payload, binary);
      destination.info.events++;
    } catch (err) {
      logger.warn(`Failed to send to ws client (${destination.info.remoteAddress}): ${err && (err as Error).message ? (err as Error).message : err}`);
    }
  }

  public wsBroadcastBinary(bucket: string, key: string, value: Buffer, originConnection: any) {
    this.subscriptions.forEachSubscriber(bucket, key, (destination) => {
      if (destination === originConnection) return;
      this.safeSend(destination, value, true);
    });
  }

  public wsBroadcastChange(bucket: string, key: string, value: any, isDeleted: boolean,
      originConnection: any, timestamp: string, originRequestId?: string) {

    const base: IBroadcastObject = { bucket, key, timestamp, originRequestId };
    // the id the writing client connected with (?id=...), if it gave one
    if (originConnection && originConnection.info) {
      base.clientId = originConnection.info.clientId;
    }
    if (isDeleted) {
      base.isDeleted = true;
    }

    // The payload only varies by whether `value` is included, so serialize at
    // most twice and reuse the strings across every matching subscriber.
    let strWithValue: Outgoing | null = null;
    let strWithoutValue: Outgoing | null = null;

    this.subscriptions.forEachSubscriber(bucket, key, (destination) => {
      if (destination === originConnection) return;

      const sendValue = destination.isReplication || destination.sendValues;
      let payload: Outgoing;
      if (sendValue) {
        // encoded once, here, rather than once per subscriber
        if (strWithValue === null) strWithValue = prepareText(JSON.stringify({ ...base, value }));
        payload = strWithValue;
      } else {
        if (strWithoutValue === null) strWithoutValue = prepareText(JSON.stringify(base));
        payload = strWithoutValue;
      }
      this.safeSend(destination, payload, false);
    });
  }
}

function sendBucket(connection: WSClient, bucket: string, data: any) {
  connection.send(JSON.stringify({ bucket, data }));
}
