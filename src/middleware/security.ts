import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { ALLOWED_SYMBOL_REGEX, normalizeCanonicalSymbol } from '../bot/marketData.ts';
import type { Candle } from '../bot/types.ts';

export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}

export function requireBotAuth(req: Request, res: Response, next: NextFunction): void {
  const configuredKey = process.env.BOT_API_KEY?.trim();
  if (!configuredKey) {
    next();
    return;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized: Bearer token required' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  const tokenBuf = Buffer.from(token);
  const keyBuf = Buffer.from(configuredKey);

  if (tokenBuf.length !== keyBuf.length || !crypto.timingSafeEqual(tokenBuf, keyBuf)) {
    res.status(401).json({ error: 'Unauthorized: Invalid API token' });
    return;
  }

  next();
}

export function assertValidSymbol(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('symbol must be a string (e.g. BTCUSDT or BTC/USDT:USDT)');
  }
  const trimmed = raw.trim().toUpperCase();
  if (!ALLOWED_SYMBOL_REGEX.test(trimmed)) {
    throw new Error(`Invalid symbol format: ${trimmed}. Expected e.g. BTCUSDT or BTC/USDT:USDT`);
  }
  return normalizeCanonicalSymbol(trimmed);
}

export function assertPositiveNumber(raw: unknown, fieldName: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new Error(`${fieldName} must be a positive finite number`);
  }
  return raw;
}

export function assertValidCandles(raw: unknown): Candle[] {
  if (!Array.isArray(raw) || raw.length < 50 || raw.length > 2000) {
    throw new Error('candles must be an array of 50 to 2000 OHLCV bars');
  }
  return raw.map((item, idx) => {
    if (typeof item !== 'object' || item === null) {
      throw new Error(`Invalid candle at index ${idx}`);
    }
    const c = item as Record<string, unknown>;
    const open = Number(c.open);
    const high = Number(c.high);
    const low = Number(c.low);
    const close = Number(c.close);
    const volume = Number(c.volume ?? 1000);
    const timestamp = Number(c.timestamp ?? Date.now() + idx * 60_000);
    if (
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      !Number.isFinite(volume) ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0 ||
      volume < 0
    ) {
      throw new Error(`Invalid numeric OHLCV values at candle index ${idx}`);
    }
    return { timestamp, open, high, low, close, volume };
  });
}
