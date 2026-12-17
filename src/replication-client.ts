import WebSocket = require('ws');
import { DataStore } from './datastore/datastore';
import { IBucket } from './datastore/idatastore';
import { getDeviceId } from './device-id';
import { logger } from './logger';
// Ping the master after keepaliveInterval without hearing from it, and drop
// the connection if it still says nothing within keepaliveGracePeriod. Any
// bytes from the master count, not just whole messages: during a long bucket
// sync its pong waits behind the data. Exported so tests can shorten them.
export const timing = {
  reconnectDelay: 5000,
  keepaliveInterval: 5000,
  keepaliveGracePeriod: 10000,
  keepaliveCheck: 1000,
};
const maxMessageSize = 128 * 1024 * 1024;
const clients = new Map<string, ReplicationClient>();

class ReplicationClient {
  public uri: string;
  // what the connection was made from; see replicationSetup()
  public setup: string;
  private safeUri: string;
  private socket: WebSocket | null = null;

  private doReconnect: boolean;
  private _status: string;
  private _connected: boolean;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private lastSeen = 0;
  private pingSentAt = 0;

  private callback;

  public readonly bucket: IBucket;

  public get status() { return this._status }
  public get connected() { return this._connected }

  constructor(uri: string, bucket: IBucket, callback) {
    this.uri = uri;
    this.safeUri = redactUri(uri);
    this.doReconnect = true;
    this._status = 'not started';
    this._connected = false;
    this.callback = callback;
    this.bucket = bucket;
  }

  public disconnect() {
    this.doReconnect = false;
    this._connected = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.socket) {
      if (this.socket.readyState === WebSocket.OPEN) {
        this.socket.close();
      } else {
        this.socket.terminate();
      }
    }
  }

  public connect() {
    this.tryConnect();
  }

  private setFailed(message: string) {
    this._connected = false;
    this.bucket.status.replicationConnected = false;
    this.bucket.status.replicationStatus = message;
    this._status = message;
  }

  // new WebSocket() throws synchronously for a malformed/relative URI. Treat
  // that like any other connect failure (log + schedule reconnect) so one bad
  // bucket URI can't crash the server.
  private tryConnect() {
    this.reconnectTimer = null;
    if (!this.doReconnect) return;

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.uri, {
        headers: this.handshakeHeaders(),
        maxPayload: maxMessageSize,
        perMessageDeflate: false,
      });
    } catch (err) {
      // ws puts the whole address in an invalid-URL error, api-key included
      const message = redactUri((err instanceof Error) ? err.message : String(err));
      logger.error(`Replication connect error for ${this.bucket.key}: ${message}`);
      this.setFailed(message);
      this.reconnect();
      return;
    }
    this.socket = socket;
    let opened = false;
    let raw: NodeJS.EventEmitter | null = null;
    socket.once('upgrade', (res) => { raw = res.socket; });

    socket.on('open', () => {
      opened = true;
      // Any bytes from the master show it is there: a frame of a long sync, a
      // pong, anything. (By 'open', ws has attached its own reader.)
      if (raw) raw.on('data', () => this.seen());
      logger.info(`Replication connected for ${this.bucket.key} to ${this.safeUri}`);
      this.bucket.status.replicationConnected = true;
      this.bucket.status.replicationStatus = `connected to ${this.safeUri}`;
      this._status = `connected to ${this.safeUri}`;
      this._connected = true;
      this.startKeepalive(socket);
      socket.send(JSON.stringify({
        msg: 'register-replication-client',
        apiKey: this.bucket.config.apiKey,
        events: [{ bucket: this.bucket.key, key: '*' }],
      }));
    });

    // On a failed connect ws emits 'error' and then 'close'; 'close' reconnects.
    socket.on('error', (error) => {
      if (opened) {
        logger.error(`ws client error ${redactUri(String(error))}`);
      } else if (this.doReconnect) {
        const message = redactUri(error.toString());
        logger.error(`Replication connect error ${message}`);
        this.setFailed(message);
      }
    });

    socket.on('close', () => {
      this.stopKeepalive();
      if (this.socket === socket) this.socket = null;
      if (opened) {
        this.bucket.status.replicationConnected = false;
        this.bucket.status.replicationStatus = `disconnected - ${this.safeUri}`;
        logger.warn('ws client closed');
        this._status = 'closed';
      }
      this._connected = false;
      this.reconnect();
    });

    socket.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) return;
      const text = data.toString();
      try {
        const msg = JSON.parse(text);
        if ((msg) && (msg.bucket)) {
          this.callback(msg);
        } else if (msg.response?.error) {
          this.bucket.status.replicationStatus = msg.response.error;
        }
      } catch (err) {
        logger.error(`Replication client failed to receive message: ${text.substring(0, 200)}`);
      }
    });
  }

  private seen() {
    this.lastSeen = Date.now();
    this.pingSentAt = 0;
  }

  private startKeepalive(socket: WebSocket) {
    this.stopKeepalive();
    this.lastSeen = Date.now();
    this.pingSentAt = 0;
    this.keepaliveTimer = setInterval(() => {
      const now = Date.now();
      if (this.pingSentAt === 0) {
        if (now - this.lastSeen >= timing.keepaliveInterval) {
          this.pingSentAt = now;
          socket.ping();
        }
      } else if (now - this.pingSentAt >= timing.keepaliveGracePeriod) {
        logger.warn(`Replication master ${this.safeUri} did not answer keepalive, reconnecting`);
        socket.terminate();
      }
    }, timing.keepaliveCheck);
    this.keepaliveTimer.unref();
  }

  private stopKeepalive() {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
  }

  // Send the bucket's API key on the WebSocket upgrade request so proxies or
  // auth layers in front of the master can check it. The master itself still
  // validates the key from the register-replication-client message.
  private handshakeHeaders(): Record<string, string> | undefined {
    const apiKey = this.bucket.config.apiKey;
    if (!apiKey) return undefined;
    return { 'API-Key': apiKey, 'x-api-key': apiKey };
  }

  private reconnect() {
    if (!this.doReconnect) {
      logger.debug('Skip reconnect');
      return;
    }
    if (this.reconnectTimer) return;
    logger.info(`reconnecting in ${timing.reconnectDelay}ms`);
    this.reconnectTimer = setTimeout(() => { this.tryConnect(); }, timing.reconnectDelay);
  }
}

export function initReplicationClients(buckets, datastore: DataStore) {
  for (let i = 0; i < buckets.length; i += 1) {
    if ((buckets[i].config.replication === true) && (!buckets[i].config.disabled)) {
      const client = clients.get(buckets[i].key);
      if (client) {
        // Any bucket config write lands here for every bucket; keep a
        // connection unless its setup changed or the bucket was deleted and
        // re-created (a new bucket object). Connecting again makes the master
        // send the whole bucket, which those cases need.
        if (client.bucket === buckets[i] && client.setup === replicationSetup(buckets[i])) continue;
        killWebSocket(buckets[i].key);
      }
      setupWebSocket(buildReplicationUri(buckets[i]), buckets[i], (replObj) => {
        datastore.receiveReplicationMessage(replObj);
      });
    } else {
      killWebSocket(buckets[i].key);
    }
  }
}

// What a bucket's replication connection is made from, plus where its data
// is kept: a bucket moved to or from memory starts empty and needs the
// master's full sync. client.uri can't be compared with the configured URI:
// it has ?id=... (and maybe api-key) added.
function replicationSetup(bucket: IBucket): string {
  return JSON.stringify([bucket.config.replicationURI, bucket.config.apiKey ?? null,
    !!bucket.config.persistenceDisabled]);
}

// Master connection URI: device id always; api-key only when the bucket is
// secured with an API key AND the connection is TLS (wss://). Query strings
// end up in proxy/access logs, so never put the key in one over plain ws://.
function buildReplicationUri(bucket: IBucket): string {
  const base: string = bucket.config.replicationURI;
  let uri = `${base}?id=${getDeviceId()}`;
  if (bucket.config.apiKey) {
    if (isTlsUri(base)) {
      uri += `&api-key=${encodeURIComponent(bucket.config.apiKey)}`;
    } else {
      logger.warn(`Replication for ${bucket.key}: not sending api-key query param over non-TLS URI`);
    }
  }
  return uri;
}

function isTlsUri(uri: string): boolean {
  return /^wss:\/\//i.test(uri.trim());
}

// URI safe for logs and status output (api-key value masked).
function redactUri(uri: string): string {
  return uri.replace(/([?&]api-key=)[^&\s]*/g, '$1***');
}

function disconnectIfOpen(key: string) {
  const client = clients.get(key);
  if (client) {
    client.disconnect();
  }
}

function setupWebSocket(uri, bucket: IBucket, callback) {
  disconnectIfOpen(bucket.key);
  const client = new ReplicationClient(uri, bucket, callback);
  client.setup = replicationSetup(bucket);
  clients.set(bucket.key, client);
  client.connect();
}

function killWebSocket(key: string) {
  const client = clients.get(key);
  if (!client) return;

  client.disconnect();
  clients.delete(key);
}


export function getReplicationStatus(bucket: IBucket) {
  const client = clients.get(bucket.key)
  if (!client) {
    return [false, 'disabled'];
  }
  
  return [client.connected, client.status];
}
