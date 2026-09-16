import type { Id } from '@/core/db/models';
import { type BootResult, boot } from '@/core/platform/boot';
import { SaveScreen } from '@/features/capture/SaveScreen';
import { FeedScreen } from '@/features/feed/FeedScreen';
import { useRoute } from '@/ui/router';
import { Suspense, lazy, useCallback, useEffect, useState } from 'react';

const Diagnostics = lazy(() => import('@/ui/Diagnostics'));
const BackupScreen = lazy(() => import('@/features/backup/BackupScreen'));
const BoardsScreen = lazy(() => import('@/features/boards/BoardsScreen'));

const CARD_PATH = /^\/card\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * The feed is home (§12.1; ADR 0009). The save sheet, backup and diagnostics
 * are their own routes; a card opens over the feed at `/card/{id}`, so Back
 * closes it and the feed underneath keeps its place.
 */
export function App() {
  const [state, setState] = useState<BootResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const route = useRoute();
  const { path, leave } = route;

  const refresh = useCallback(() => {
    boot().then(setState, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // §7.7: start the job runner once the database is open. A dynamic import, so
  // the runner, the handlers and the worker client are not initial JS (§9.1).
  const booted = state !== null;
  useEffect(() => {
    if (!booted) return;
    void import('@/features/visual/start').then((m) => m.startPipeline());
  }, [booted]);

  if (error) {
    return (
      <main className="p-6">
        <h1 className="text-lg font-semibold text-red-400">Boot failed</h1>
        <pre className="mt-2 whitespace-pre-wrap text-sm opacity-70">{error}</pre>
      </main>
    );
  }

  if (!state) return <main className="p-6 opacity-60">Opening library…</main>;

  if (path === '/save') {
    return (
      <main>
        <SaveScreen
          pendingShares={state.pendingShares}
          onSaved={() => {
            refresh();
            leave('/');
          }}
        />
      </main>
    );
  }

  if (path === '/backup') {
    return (
      <Suspense fallback={<main className="p-6 opacity-60">Opening…</main>}>
        <BackupScreen onBack={() => leave('/')} />
      </Suspense>
    );
  }

  if (path === '/boards') {
    return (
      <Suspense fallback={<main className="p-6 opacity-60">Opening…</main>}>
        <BoardsScreen onBack={() => leave('/')} />
      </Suspense>
    );
  }

  if (path === '/diagnostics') {
    return (
      <Suspense fallback={<main className="p-6 opacity-60">Opening…</main>}>
        <Diagnostics state={state} onBack={() => leave('/')} />
      </Suspense>
    );
  }

  const cardId = (path.match(CARD_PATH)?.[1] ?? null) as Id | null;
  return (
    <FeedScreen
      route={route}
      touch={state.capabilities.touch}
      cardId={cardId}
      pendingShare={state.pendingShares.length > 0}
    />
  );
}
