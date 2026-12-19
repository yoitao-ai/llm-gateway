// Tiny shape checks for untrusted JSON. Failures become 400s.
import { BadRequest } from './types.ts';

export type Obj = Record<string, unknown>;

export function asObject(v: unknown, where: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new BadRequest(`${where} must be an object`);
  return v as Obj;
}

export function asArray(v: unknown, where: string): unknown[] {
  if (!Array.isArray(v)) throw new BadRequest(`${where} must be an array`);
  return v;
}

export function asString(v: unknown, where: string): string {
  if (typeof v !== 'string') throw new BadRequest(`${where} must be a string`);
  return v;
}

export function optNumber(v: unknown, where: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new BadRequest(`${where} must be a number`);
  return v;
}

export function rejectUnknown(body: Obj, allowed: Set<string>): void {
  for (const k of Object.keys(body)) {
    if (!allowed.has(k)) throw new BadRequest(`field '${k}' is not supported by this gateway`);
  }
}
