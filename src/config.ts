import { DataStoreType } from './datastore/idatastore';
import * as fs from 'fs';
import * as path from 'path';

const pjson = require('../package.json');

const version = pjson.version;

// Settings come from environment variables first, then from the config file.
// Values from the environment are strings; values from the file keep their
// JSON type. (This is how nconf.env().file() behaved.)
class SettingsSource {
  private file: Record<string, any> = {};

  public loadFile(fn: string) {
    if (!fs.existsSync(fn)) {
      this.file = {};
      return;
    }
    try {
      let text = fs.readFileSync(fn, 'utf8');
      if (text.charAt(0) === '﻿') text = text.substring(1);
      this.file = JSON.parse(text) ?? {};
    } catch (ex) {
      throw new Error(`Error parsing your configuration file: [${fn}]: ${ex.message}`);
    }
  }

  public get(name: string): any {
    const env = process.env[name];
    if (env !== undefined) return env;
    return this.file[name];
  }
}

const settings = new SettingsSource();

export class Config {
  public httpServerPort: number;
  public storageKind: DataStoreType;
  public AZURE_STORAGE_CONNECTION_STRING: string;
  public apiKey: string;
  public publicRead: boolean;
  public bucketDir: string;
  public logPath: string;
  public logLevel: string;
  public indexRedirect: string;
  public replicationKeepLocalObjects: boolean;
  public version: string = version;

  constructor() {
    readArguments();
    // config use ENV variables first, if they does not exist, use config file values instead
    settings.loadFile('./config.json');
    this.readSettings();
  }

  public setConfigFile(fn: string) {
    settings.loadFile(fn);
    this.readSettings();
  }

  private readSettings() {
    const defaultBucketPath = path.join(process.cwd(), 'buckets');
    const defaultLogPath = path.join(process.cwd(), 'logs');
    this.httpServerPort = settings.get('PORT') || 4300;
    this.storageKind = settings.get('CACHEAROO_STORAGE_KIND') || 'leveldb'; // 'leveldb' or 'azure-table'
    this.AZURE_STORAGE_CONNECTION_STRING = settings.get('AZURE_STORAGE_CONNECTION_STRING');
    this.apiKey = settings.get('CACHEAROO_API_KEY');
    this.publicRead = !!settings.get('CACHEAROO_PUBLIC_READ');
    // bucket paths are built by concatenation, so bucketDir must end with a separator
    const bucketDir: string = settings.get('CACHEAROO_BUCKET_DIR') || defaultBucketPath;
    this.bucketDir = (bucketDir.endsWith('/') || bucketDir.endsWith('\\')) ? bucketDir : `${bucketDir}/`;
    this.logPath = settings.get('CACHEAROO_LOG_PATH') || defaultLogPath;
    this.logLevel = settings.get('CACHEAROO_LOG_LEVEL') || 'info';
    this.indexRedirect = settings.get('CACHEAROO_INDEX_REDIRECT') || '/_admin';
    this.replicationKeepLocalObjects = (settings.get('CACHEAROO_REPLICATION_KEEP_LOCAL_OBJECTS') === '1') || false;
  }

  public getUsers() {
    try {
      const users = JSON.parse(settings.get('CACHEAROO_USERS'));

      if (Object.prototype.toString.call(users) === '[object Array]') {
        return users;
      }
      throw new Error('Users not an array');

    } catch (e) {
      return [];
    }
  }
}

function readArguments() {
  const args = process.argv;
  args.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if ((args[i] === '-p') && (i < args.length)) {
      process.env['PORT'] = args[i + 1];
    }
  }
}

export const config = new Config();
