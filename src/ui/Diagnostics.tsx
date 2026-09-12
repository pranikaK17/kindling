import { jobs } from '@/core/db/jobs';
import type { JobState } from '@/core/db/models';
import type { BootResult } from '@/core/platform/boot';
import { capturePaths } from '@/core/platform/capabilities';
import { useEffect, useState } from 'react';

/**
 * Which storage tier is live, whether persistence was granted, whether the
 * share target is registered, how many pipeline jobs are waiting. Invisible in
 * normal use and expensive to debug after the fact.
 *
 * This was the home screen until the feed. It moved here, behind the view
 * sheet, because counts on the home surface are exactly what F-18 rules out.
 * Default export for `React.lazy`.
 */
export default function Diagnostics({ state, onBack }: { state: BootResult; onBack: () => void }) {
  const [jobCounts, setJobCounts] = useState<Record<JobState, number> | null>(null);
  useEffect(() => {
    void jobs.counts().then(setJobCounts);
  }, []);

  const { capabilities: caps, storage } = state;

  return (
    <main className="mx-auto max-w-xl p-6">
      <button
        type="button"
        onClick={onBack}
        className="mb-4 rounded-lg px-3 py-2 text-sm ring-1 ring-white/15"
      >
        Back
      </button>
      <h1 className="mb-6 text-2xl font-semibold tracking-tight">Diagnostics</h1>

      <Panel title="Delivery context">
        <Row
          label="Running as"
          value={caps.installed ? `installed app (${caps.displayMode})` : 'website (tab)'}
        />
        <Row label="Share target (F-1)" value={caps.shareTarget} hint="needs install + Chromium" />
        <Row label="Capture paths" value={capturePaths(caps).join(' → ')} />
      </Panel>

      <Panel title="Storage tiers">
        <Row label="Cards" value={String(state.cardCount)} />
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
