import { type ChangeEvent, useEffect, useState } from 'react';
import { exportLibrary } from './export';
import { restoreLibrary } from './restore';

/**
 * Back up and restore (§9.4), reached from the view sheet: a tool used rarely
 * and on purpose, so no counts and no progress bar (F-18).
 *
 * Making a backup and saving it are two taps. Assembling the archive can take
 * seconds, and a download started after that wait no longer has the user's
 * activation, which browsers may block; the second tap is a fresh one. It is
 * also where the share sheet is offered, which on a phone is how a backup gets
 * to Drive or to another device.
 *
 * Default export for `React.lazy`.
 */

type Making =
  | { stage: 'idle' }
  | { stage: 'working' }
  | { stage: 'ready'; file: File; url: string; partial: boolean }
  | { stage: 'failed'; reason: string };

type Restoring =
  | { stage: 'idle' }
  | { stage: 'working' }
  | { stage: 'done' }
  | { stage: 'failed'; reason: string };

const PRIMARY = 'inline-block rounded-lg px-4 py-2.5 text-sm font-semibold disabled:opacity-60';
const SECONDARY =
  'inline-block rounded-lg px-4 py-2.5 text-sm ring-1 ring-white/15 focus-within:ring-2 focus-within:ring-[var(--mode-accent)]';
const ACCENT = { background: 'var(--mode-accent)', color: 'var(--mode-ground)' };

const pad = (n: number): string => String(n).padStart(2, '0');

function backupName(now: Date): string {
  return `kindling-backup-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.zip`;
}

const canShareFile = (file: File): boolean =>
  typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });

export default function BackupScreen({ onBack }: { onBack: () => void }) {
  const [making, setMaking] = useState<Making>({ stage: 'idle' });
  const [restoring, setRestoring] = useState<Restoring>({ stage: 'idle' });

  const url = making.stage === 'ready' ? making.url : null;
  useEffect(() => {
    if (!url) return;
    return () => URL.revokeObjectURL(url);
  }, [url]);

  const make = async (): Promise<void> => {
    setMaking({ stage: 'working' });
    try {
      const { file, skipped } = await exportLibrary();
      const named = new File([file], backupName(new Date()), { type: 'application/zip' });
      setMaking({
        stage: 'ready',
        file: named,
        url: URL.createObjectURL(named),
        partial: skipped.length > 0,
      });
    } catch (error) {
      console.warn('[backup] export failed:', error);
      setMaking({
        stage: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const share = async (file: File): Promise<void> => {
    try {
      await navigator.share({ files: [file] });
    } catch (error) {
      // Dismissing the share sheet rejects with AbortError; that is a choice.
      if ((error as { name?: unknown }).name !== 'AbortError') {
        console.warn('[backup] share failed:', error);
      }
    }
  };

  const restore = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.currentTarget.files?.[0];
    // Cleared so choosing the same file again, after a failure, fires again.
    event.currentTarget.value = '';
    if (!file) return;
    setRestoring({ stage: 'working' });
    const outcome = await restoreLibrary(file);
    setRestoring(outcome.ok ? { stage: 'done' } : { stage: 'failed', reason: outcome.reason });
  };

  return (
    <main className="backup-screen mx-auto max-w-xl p-6">
      <button
        type="button"
        onClick={onBack}
        className="mb-4 rounded-lg px-3 py-2 text-sm ring-1 ring-white/15"
      >
        Back
      </button>
      <h1 className="mb-2 text-2xl font-semibold tracking-tight">Backup</h1>
      <p className="mb-8 text-sm leading-relaxed opacity-70">
        Your library lives on this device and nowhere else. A backup is one file holding every card,
        board, mode and picture. Keep it somewhere safe, and restore it here or on any device.
      </p>

      <section aria-labelledby="backup-make" className="mb-10">
        <h2
          id="backup-make"
          className="mb-3 text-xs font-semibold tracking-wider uppercase opacity-50"
        >
          Make a backup
        </h2>
        {making.stage === 'ready' ? (
          <div className="flex flex-wrap gap-2">
            <a href={making.url} download={making.file.name} className={PRIMARY} style={ACCENT}>
              Save the backup
            </a>
            {canShareFile(making.file) && (
              <button type="button" onClick={() => void share(making.file)} className={SECONDARY}>
                Share…
              </button>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => void make()}
            disabled={making.stage === 'working'}
            className={PRIMARY}
            style={ACCENT}
          >
            Make a backup
          </button>
        )}
        <output className="mt-2 block min-h-5 text-sm opacity-70">
          {making.stage === 'working' && 'Preparing your backup…'}
          {making.stage === 'ready' &&
            (making.partial
              ? `${making.file.name} is ready. Some pictures could not be included; their cards are in it.`
              : `${making.file.name} is ready.`)}
        </output>
        {making.stage === 'failed' && (
          <p role="alert" className="mt-2 text-sm text-amber-300">
            Kindling could not make a backup: {making.reason}
          </p>
        )}
      </section>

      <section aria-labelledby="backup-restore">
        <h2
          id="backup-restore"
          className="mb-3 text-xs font-semibold tracking-wider uppercase opacity-50"
        >
          Restore
        </h2>
        <p className="mb-3 text-sm leading-relaxed opacity-70">
          Adds a backup's cards to this library. Nothing here is removed, and where a card is in
          both, the copy changed most recently is kept.
        </p>
        {restoring.stage === 'done' ? (
          // A full load, not a route change: the feed ranks once per epoch from
          // a snapshot of the library (ADR 0008), and the restored cards need a
          // new one.
          <button
            type="button"
            onClick={() => window.location.assign('/')}
            className={PRIMARY}
            style={ACCENT}
          >
            Open your library
          </button>
        ) : (
          <label className={`${SECONDARY} cursor-pointer`}>
            Choose a backup file
            <input
              type="file"
              accept=".zip,application/zip,application/x-zip-compressed"
              className="sr-only"
              disabled={restoring.stage === 'working'}
              onChange={(e) => void restore(e)}
            />
          </label>
        )}
        <output className="mt-2 block min-h-5 text-sm opacity-70">
          {restoring.stage === 'working' && 'Restoring…'}
          {restoring.stage === 'done' && 'Restored.'}
        </output>
        {restoring.stage === 'failed' && (
          <p role="alert" className="mt-2 text-sm text-amber-300">
            {restoring.reason}
          </p>
        )}
      </section>
    </main>
  );
}
