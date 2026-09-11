import { v7 as uuidv7 } from 'uuid';
import type { Id } from './models';

/**
 * UUIDv7 — the first 48 bits are a Unix-millis timestamp, so ids sort by
 * creation time. That gives us stable, collision-free, client-generated keys
 * (required for offline writes and for a v2 sync) while keeping the natural
 * ordering an autoincrement key would have given us.
 */
export const newId = (): Id => uuidv7() as Id;

/** Recover the creation instant from an id, without reading the row. */
export function idTimestamp(id: Id): number {
  return Number.parseInt(id.replace(/-/g, '').slice(0, 12), 16);
}
