import { jobs } from '@/core/db/jobs';
import type { JobState } from '@/core/db/models';
import { type BootResult, boot } from '@/core/platform/boot';
import { capturePaths } from '@/core/platform/capabilities';
import { canInstall, onInstallAvailability, promptInstall } from '@/core/platform/install';
import { SaveScreen } from '@/features/capture/SaveScreen';
import { useRoute } from '@/ui/router';
import { useCallback, useEffect, useState } from 'react';

/**
 * Two surfaces so far: the diagnostic shell and the save sheet.
 *
 * The feed is deliberately still absent — §7.1's design note is explicit that
 * under ~150 cards ranking barely matters and the feed feels repetitive within
 * a week regardless, so capture volume is the real dependency and the feed is
 * not worth building against an empty library.
 */
export function App() {
  const [state, setState] = useState<BootResult | null>(null);
  const [jobCounts, setJobCounts] = useState<Record<JobState, number> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [installable, setInstallable] = useState(canInstall());
  const { path, navigate } = useRoute();

  const refresh = useCallback(() => {
    boot().then(
      (result) => {
        setState(result);
        void jobs.counts().then(setJobCounts);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);

  useEffect(() => {
    refresh();
    return onInstallAvailability(setInstallable);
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
            navigate('/');
          }}
        />
      </main>
    );
  }

  const { capabilities: caps, storage } = state;

  return (
    <main className="mx-auto max-w-xl p-6">
      <header className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight">Kindling</h1>
        <p className="mt-1 text-sm opacity-60">
          {state.cardCount === 0 ? 'Empty library.' : `${state.cardCount} cards.`}
        </p>
      </header>

      <button
        type="button"
        onClick={() => navigate('/save')}
        className="mb-4 w-full rounded-lg px-4 py-3 text-sm font-semibold"
        style={{ background: 'var(--mode-accent)', color: 'var(--mode-ground)' }}
      >
        Save something
      </button>

      {installable && (
        <button
          type="button"
          onClick={() => void promptInstall()}
          className="mb-8 w-full rounded-lg px-4 py-3 text-sm font-medium ring-1 ring-white/15"
        >
          Install Kindling
          <span className="ml-2 font-normal opacity-60">— unlocks the share sheet</span>
        </button>
      )}

      <Panel title="Delivery context">
        <Row
          label="Running as"
          value={caps.installed ? `installed app (${caps.displayMode})` : 'website (tab)'}
        />
        <Row label="Share target (F-1)" value={caps.shareTarget} hint="needs install + Chromium" />
        <Row label="Capture paths" value={capturePaths(caps).join(' → ')} />
      </Panel>

      <Panel title="Storage tiers">
        <Row label="IndexedDB — records + originals" value={caps.indexedDB} />
        <Row label="Cache API — derived variants" value={caps.cacheStorage} />
        <Row
          label="Service worker controlling"
          value={caps.swControlling}
          hint={caps.swControlling ? 'synthetic blob URLs active' : 'falling back to blob: URLs'}
        />
        <Row
          label="Persistent (not evictable)"
          value={storage.persisted}
          hint="requested on first save"
        />
        <Row
          label="Usage"
          value={
            storage.ratio === null
              ? 'not reported'
              : `${fmtBytes(storage.usage)} / ${fmtBytes(storage.quota)} (${(storage.ratio * 100).toFixed(1)}%)`
          }
        />
      </Panel>

      <Panel title="Image pipeline (§7.7)">
        <Row
          label="Worker available"
          value={caps.offscreenCanvas}
          hint={caps.offscreenCanvas ? 'OffscreenCanvas' : 'jobs wait for a capable browser'}
        />
        <Row label="WebP encode" value={caps.webp} />
        {jobCounts && (
          <>
            <Row label="Jobs pending" value={String(jobCounts.pending)} />
            <Row label="Jobs running" value={String(jobCounts.running)} />
            <Row label="Jobs failed" value={String(jobCounts.failed)} />
          </>
        )}
        <Row label="Reduced motion (§9.2)" value={caps.reducedMotion} />
      </Panel>

      {state.pendingShares.length > 0 && (
        <Panel title="Inbox">
          <Row
            label="Pending shares"
            value={String(state.pendingShares.length)}
            hint="open Save to turn into cards"
          />
        </Panel>
      )}
    </main>
  );
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-6">
      <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider opacity-50">{title}</h2>
      <dl className="divide-y divide-white/5 rounded-lg bg-white/[0.03] px-3">{children}</dl>
    </section>
  );
}

function Row({ label, value, hint }: { label: string; value: boolean | string; hint?: string }) {
  const bool = typeof value === 'boolean';
  return (
    <div className="flex items-baseline justify-between gap-4 py-2.5 text-sm">
      <dt className="opacity-70">
        {label}
        {hint && <span className="ml-1.5 text-xs opacity-50">({hint})</span>}
      </dt>
      <dd
        className="shrink-0 font-mono text-xs"
        style={bool && value ? { color: 'var(--mode-accent)' } : undefined}
      >
        {bool ? (value ? 'yes' : 'no') : value}
      </dd>
    </div>
  );
}

function fmtBytes(n: number): string {
  if (n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
