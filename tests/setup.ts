import 'fake-indexeddb/auto';

/**
 * `caches` is intentionally left undefined in the Node test environment.
 * That is not a gap in the harness — it is the degraded single-tier path from
 * storage/blobs.ts, and having the default test run exercise it means the
 * fallback cannot silently rot.
 */
