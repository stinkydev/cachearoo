import { Request, Response, NextFunction } from 'express';
import { config } from './config';

const users = config.getUsers();

// Credentials from an "Authorization: Basic ..." header, parsed as the
// basic-auth package did: the password is everything after the first colon.
const BASIC_SCHEME = /^ *(?:[Bb][Aa][Ss][Ii][Cc]) +([A-Za-z0-9._~+/-]+=*) *$/;

export function parseBasicAuth(header: string | undefined): { name: string; pass: string } | undefined {
  if (typeof header !== 'string') return undefined;
  const match = BASIC_SCHEME.exec(header);
  if (!match) return undefined;
  const decoded = Buffer.from(match[1], 'base64').toString();
  const colon = decoded.indexOf(':');
  if (colon === -1) return undefined;
  return { name: decoded.slice(0, colon), pass: decoded.slice(colon + 1) };
}

export function authentication(req: Request, res: Response, next: NextFunction) {
  if ((users === null) || (users.length === 0)) return next();

  function unauthorized(res: Response) {
    res.set('WWW-Authenticate', 'Basic realm=Authorization Required');
    return res.status(401).end();
  }

  const user = parseBasicAuth(req.headers.authorization);

  if (!user || !user.name || !user.pass) {
    return unauthorized(res);
  }
  for (const i in users) {
    if (user.name === users[i].name && user.pass === users[i].pass) {
      return next();
    }
  }
  return unauthorized(res);
}

export function checkAPIKey(req: Request, res: Response, next: NextFunction) {
  if (config.apiKey) {
    if (req.header('API-Key') !== config.apiKey) {
      if ((!config.publicRead) || (req.method !== 'GET')) {
        res.status(401).send('401 Unauthorized');
        return;
      }
    }
  }
  next();
}

export function apiKeyOrAuthenticate(req: Request, res: Response, next: NextFunction) {
  if ((req.header('API-Key')) && (req.header('API-Key') !== '')) {
    exports.checkAPIKey(req, res, next);
  } else {
    exports.authentication(req, res, next);
  }
}
