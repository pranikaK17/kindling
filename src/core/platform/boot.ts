import { db } from '@/core/db/db';
import { newId } from '@/core/db/ids';
import { type InboxItem, LIVE } from '@/core/db/models';
import { DEFAULT_MODE_NAME, seedModes } from '@/core/db/seed';
import { type Capabilities, detectCapabilities } from '@/core/platform/capabilities';
import { type StorageStatus, evictIfNeeded, storageStatus } from '@/core/storage/quota';
import { getSetting, reseed, sessionExpired, setSetting } from '@/core/storage/settings';

export interface BootResult {
  capabilities: Capabilities;
  storage: StorageStatus;
  activeModeId: string;
  pendingShares: InboxItem[];
  cardCount: number;
}

/**
 * Boot sequence. Ordered so the first paint is never blocked on anything that
 * can be done later:
 *
 *  1. Capabilities and settings — synchronous, needed to render at all.
 *  2. Open the DB and seed modes — needed before the feed can rank.
 *  3. Drain the share inbox — the user may have arrived *from* a share, so
 *     this is on the critical path for that entry point only.
 *  4. Eviction — deliberately last and unawaited by callers that do not care.
 */
export async function boot(): Promise<BootResult> {
  const capabilities = detectCapabilities();

  await db.open();
  const modes = await seedModes();

  // A stored mode id can dangle if the user deleted that mode on another
  // visit, so fall back rather than render an empty feed.
  const storedModeId = getSetting('activeModeId');
  const active =
    modes.find((m) => m.id === storedModeId && m.deletedAt === LIVE) ??
    modes.find((m) => m.name === DEFAULT_MODE_NAME) ??
    modes[0];

  if (!active) throw new Error('Mode seeding produced no modes');
  if (active.id !== storedModeId) setSetting('activeModeId', active.id);

  // F-17: a new session gets a fresh shuffle. Within one — a reload, or the OS
  // restoring a backgrounded PWA — the seed persists, so the order does not
  // move under the user (§7.2).
  if (sessionExpired()) reseed();

  const pendingShares = await drainInbox();
  const cardCount = await db.cards.where('deletedAt').equals(LIVE).count();
  const storage = await storageStatus();

  void evictIfNeeded();

  return { capabilities, storage, activeModeId: active.id, pendingShares, cardCount };
}

/**
 * Take everything the service worker stashed from share-target POSTs.
 *
 * Read-and-delete in one transaction: a share must be processed exactly once,
 * and two tabs booting simultaneously would otherwise both claim it.
 */
export async function drainInbox(): Promise<InboxItem[]> {
  return db.transaction('rw', db.inbox, async () => {
    const items = await db.inbox.orderBy('receivedAt').toArray();
    if (items.length > 0) await db.inbox.bulkDelete(items.map((i) => i.id));
    return items;
  });
}

/**
 * §7.8: ask for a persistence grant on first *save*, not at boot.
 *
 * Timing is the whole point. At boot the user has no investment and browsers
 * weigh engagement heavily, so an early ask is a likely denial that we cannot
 * retry. After a deliberate save it is usually granted — silently, in an
 * installed PWA.
 */
export async function onFirstSave(): Promise<boolean> {
  if (getSetting('persistenceAsked')) return false;
  const { requestPersistence } = await import('@/core/storage/quota');
  const granted = await requestPersistence();
  setSetting('persistenceAsked', true);
  return granted;
}

/** Placeholder id factory re-export, so features do not reach into db/. */
export { newId };
