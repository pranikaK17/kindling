import { type BootResult, boot } from '@/core/platform/boot';
import { capturePaths } from '@/core/platform/capabilities';
import { canInstall, onInstallAvailability, promptInstall } from '@/core/platform/install';
import { useEffect, useState } from 'react';

/**
 * Phase 0 shell.
 *
 * Deliberately not the feed — this surface exists to make the platform layer
 * observable while the rest is built. Which storage tier is live, whether a
 * persistence grant was given, whether a share target is actually registered:
 * all of it is invisible in normal operation and expensive to debug later.
 */
export function App() {
  const [state, setState] = useState<BootResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [installable, setInstallable] = useState(canInstall());

  useEffect(() => {
    boot().then(setState, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    return onInstallAvailability(setInstallable);
  }, []);

  if (error) {
    return (
      <main className="p-6">
        <h1 className="text-lg font-semibold text-red-400">Boot failed</h1>
        <pre className="mt-2 text-sm opacity-70">{error}</pre>
      </main>
    );
  }

  if (!state) return <main className="p-6 opacity-60">Opening library…</main>;

  const { capabilities: caps, storage } = state;

  return (
    <main className="mx-auto max-w-xl p-6">
      <header className="mb-8">
        <h1 className="text-2xl font-semibold tracking-tight">Kindling</h1>
        <p className="mt-1 text-sm opacity-60">
          {state.cardCount === 0 ? 'Empty library — Phase 0 shell.' : `${state.cardCount} cards.`}
        </p>
      </header>

      {installable && (
        <button
          type="button"
          onClick={() => void promptInstall()}
          className="mb-8 w-full rounded-lg px-4 py-3 text-sm font-medium"
          style={{ background: 'var(--mode-accent)', color: 'var(--mode-ground)' }}
        >
          Install Kindling
          <span className="ml-2 font-normal opacity-70">— unlocks the share sheet</span>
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

      <Panel title="Pipeline prerequisites">
        <Row label="OffscreenCanvas (§7.7)" value={caps.offscreenCanvas} />
        <Row label="WebP encode (§7.7)" value={caps.webp} />
        <Row label="Reduced motion (§9.2)" value={caps.reducedMotion} />
      </Panel>

      {state.pendingShares.length > 0 && (
        <Panel title="Inbox">
          <p className="text-sm opacity-70">
            {state.pendingShares.length} pending share(s) drained — Phase 1 will turn these into
            cards.
          </p>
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

function Row({
  label,
  value,
  hint,
}: {
  label: string;
  value: boolean | string;
  hint?: string;
}) {
  const bool = typeof value === 'boolean';
  return (
    <div className="flex items-baseline justify-between gap-4 py-2.5 text-sm">
      <dt className="opacity-70">
        {label}
        {hint && <span className="ml-1.5 text-xs opacity-50">({hint})</span>}
      </dt>
      <dd
        className="shrink-0 font-mono text-xs"
        style={bool ? { color: value ? 'var(--mode-accent)' : undefined } : undefined}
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
