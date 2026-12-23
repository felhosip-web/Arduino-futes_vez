import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface AuthOptions {
  host?: string;
  apiKey?: string;
  /** Auth-megtagadás naplózása (opcionális, a httpás bridge felé) */
  onUnauthorized?: (req: Request) => void;
}

export function isLocalHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export function isValidBearerToken(authHeader: string | undefined, expectedKey: string): boolean {
  if (!authHeader || !expectedKey) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const providedBuf = Buffer.from(match[1].trim(), 'utf8');
  const expectedBuf = Buffer.from(expectedKey, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

export function getClientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/** Socket.IO auth.token vagy Authorization fejléc elfogadása */
export function isAuthorizedSocketConnection(
  handshakeAuth: unknown,
  authHeader: string | undefined,
  expectedKey: string
): boolean {
  if (!expectedKey) return true;
  const token =
    handshakeAuth && typeof handshakeAuth === 'object' && 'token' in handshakeAuth
      ? (handshakeAuth as { token?: unknown }).token
      : undefined;
  if (typeof token === 'string' && isValidBearerToken(`Bearer ${token}`, expectedKey)) {
    return true;
  }
  return isValidBearerToken(authHeader, expectedKey);
}

export function createAuthHelpers(options: AuthOptions = {}) {
  const host = (options.host ?? process.env.HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const apiKey = (options.apiKey ?? process.env.HEATING_API_KEY ?? '').trim();
  const isLocalhost = isLocalHost(host);

  const deny = (req: Request, res: Response): void => {
    options.onUnauthorized?.(req);
    res.status(401).json({ error: 'Unauthorized' });
  };

  // Minden POST /api/heating/:id/* végpont védelme Bearer tokennel
  const requireBearerAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (!apiKey && isLocalhost) {
      next();
      return;
    }
    if (!isValidBearerToken(req.headers.authorization, apiKey)) {
      deny(req, res);
      return;
    }
    next();
  };

  // GET végpontok: localhoston mindig szabad, távoli kötésnél Bearer kötelező
  const requireGetAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (isLocalhost) {
      next();
      return;
    }
    if (!isValidBearerToken(req.headers.authorization, apiKey)) {
      deny(req, res);
      return;
    }
    next();
  };

  return { host, apiKey, isLocalhost, requireBearerAuth, requireGetAuth };
}

/** Egyszerű, memóriabeli csúszóablakos rate limiter (IP-nként) */
export function createRateLimiter(windowMs: number, maxRequests: number) {
  const hits = new Map<string, number[]>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const ip = getClientIp(req);
    const now = Date.now();
    const timestamps = (hits.get(ip) ?? []).filter((t) => now - t < windowMs);
    if (timestamps.length >= maxRequests) {
      res.setHeader('Retry-After', String(Math.ceil(windowMs / 1000)));
      res.status(429).json({ error: 'Too many requests' });
      return;
    }
    timestamps.push(now);
    hits.set(ip, timestamps);
    next();
  };
}
