/// <reference lib="webworker" />
import { expose } from 'comlink';
import { createEngineCore } from './search-engine';

/**
 * The search worker (§7.5): the index and every query against it, off the main
 * thread. It never opens IndexedDB (ADR 0003); the page sends it projections.
 */
expose(createEngineCore());
