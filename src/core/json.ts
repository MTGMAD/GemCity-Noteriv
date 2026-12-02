/** Type-safe helpers for reading untrusted external JSON (data.json, API responses, etc.). */

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function readString(obj: JsonRecord, key: string, fallback: string): string {
  const value = obj[key];
  return typeof value === 'string' ? value : fallback;
}

export function readNumber(
  obj: JsonRecord,
  key: string,
  fallback: number,
  min?: number,
  max?: number
): number {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  let result = value;
  if (min !== undefined && result < min) result = min;
  if (max !== undefined && result > max) result = max;
  return result;
}

export function readBoolean(obj: JsonRecord, key: string, fallback: boolean): boolean {
  const value = obj[key];
  return typeof value === 'boolean' ? value : fallback;
}

export function readOneOf<T extends string>(
  obj: JsonRecord,
  key: string,
  allowed: readonly T[],
  fallback: T
): T {
  const value = obj[key];
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export function readStringArray(obj: JsonRecord, key: string, fallback: string[]): string[] {
  const value = obj[key];
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((item): item is string => typeof item === 'string');
}
