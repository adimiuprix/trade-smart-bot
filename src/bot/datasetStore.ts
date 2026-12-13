import fs from 'node:fs';
import path from 'node:path';
import type { Candle, Timeframe } from './types.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const SAFE_FILENAME_REGEX = /^[a-zA-Z0-9._-]{3,80}\.json$/;

export interface ExportedOhlcvDataset {
  exchange: 'bitget';
  provider: 'ccxt';
  marketType: 'perpetual';
  symbol: string;
  ccxtSymbol: string;
  timeframe: Timeframe;
  periodDays: number;
  from: string;
  to: string;
  count: number;
  fundingRatePct: number;
  exportedAt: string;
  candles: Candle[];
}

export function resolveSafeDatasetPath(filename: string): string {
  const cleaned = filename.trim();
  if (!SAFE_FILENAME_REGEX.test(cleaned)) {
    throw new Error('Invalid dataset filename; use alphanumeric, dot, underscore, or dash ending in .json');
  }
  const resolved = path.resolve(DATA_DIR, cleaned);
  if (!resolved.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Dataset path escapes allowed data directory');
  }
  return resolved;
}

export function saveOhlcvDataset(
  filename: string,
  payload: ExportedOhlcvDataset,
): { filePath: string; relativePath: string; bytes: number } {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const targetPath = resolveSafeDatasetPath(filename);
  const serialized = JSON.stringify(payload, null, 2);
  fs.writeFileSync(targetPath, serialized, 'utf8');
  return {
    filePath: targetPath,
    relativePath: path.relative(process.cwd(), targetPath),
    bytes: Buffer.byteLength(serialized, 'utf8'),
  };
}

export function loadOhlcvDataset(filename: string): ExportedOhlcvDataset {
  const targetPath = resolveSafeDatasetPath(filename);
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Dataset file not found: ${filename}`);
  }
  const raw = fs.readFileSync(targetPath, 'utf8');
  const parsed = JSON.parse(raw) as ExportedOhlcvDataset;
  if (!parsed || !Array.isArray(parsed.candles) || parsed.candles.length === 0) {
    throw new Error(`Invalid OHLCV dataset in ${filename}`);
  }
  return parsed;
}
