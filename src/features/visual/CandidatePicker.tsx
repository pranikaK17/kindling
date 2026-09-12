import type { Id } from '@/core/db/models';
import { useEffect, useState } from 'react';
import { proxiedUrl } from './ladder';
import { SearchUnavailableError, livePipelineDeps, liveSearchDeps } from './live';
import { pickCandidate } from './pipeline';
import { type Candidate, findCandidates } from './search';

/**
 * F-8, the candidate picker — rung 5 of the ladder, reached by a person rather
 * than by a job. The choice is the encoding act (§2), so nothing here chooses
 * on the user's behalf: one tap picks, "Keep" leaves the card on its current
 * visual and unlocked, so rung 4 enrichment may still upgrade it.
 *
 * Default export for `React.lazy`: search, the worker client and the pipeline
 * load when the picker opens, not with the app (§9.1).
 */

type State =
  | { phase: 'searching' }
  | {
      phase: 'ready';
      candidates: Candidate[];
      sufficient: boolean;
      /** Why candidates are missing, so an empty picker says something true. */
      inLibrary: number;
      unusable: number;
      choosing: string | null;
    }
  | { phase: 'error'; message: string };

export default function CandidatePicker({
  cardId,
  keywords,
  keepLabel = 'Keep the typeset card',
  onDone,
}: {
  cardId: Id;
  /** What declining means here: a typeset card after a save, the current picture in the card view. */
  keepLabel?: string;
  /** Must be referentially stable — a new array reruns the search. */
  keywords: readonly string[];
  onDone: (picked: boolean) => void;
}) {
  const [state, setState] = useState<State>({ phase: 'searching' });
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setState({ phase: 'searching' });
    findCandidates(keywords, liveSearchDeps()).then(
      ({ candidates, sufficient, excludedAsInLibrary, unusable }) => {
        if (cancelled) return;
        setState({
          phase: 'ready',
          candidates,
          sufficient,
          inLibrary: excludedAsInLibrary,
          unusable,
          choosing: null,
        });
      },
      (error: unknown) => {
        if (cancelled) return;
        const busy = error instanceof SearchUnavailableError && error.busy;
        setState({
          phase: 'error',
          message: busy
            ? 'Image search is busy. Try again in a minute.'
            : 'Image search is unavailable right now.',
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [keywords]);

  async function choose(candidate: Candidate): Promise<void> {
    if (state.phase !== 'ready' || state.choosing) return;
    setState({ ...state, choosing: candidate.id });
    setNotice(null);

    const result = await pickCandidate(livePipelineDeps(), cardId, candidate).catch(
      () => 'unavailable' as const,
    );
    if (result === 'applied') {
      onDone(true);
      return;
    }
    // That image could not be fetched. Drop the tile rather than leave a
    // choice on screen that cannot be made.
    setNotice('That image could not be loaded. Pick another.');
    setState({
      ...state,
      candidates: state.candidates.filter((c) => c.id !== candidate.id),
      choosing: null,
    });
  }

  return (
    <section aria-labelledby="picker-heading" className="mx-auto max-w-xl p-6">
      <h1 id="picker-heading" className="mb-1 text-xl font-semibold tracking-tight">
        Pick its picture
      </h1>
      <p className="mb-5 text-sm opacity-60">
        For “{keywords.join(' + ')}”. The one you choose is how you’ll recognise it later.
      </p>

      {state.phase === 'searching' && (
        <output className="block text-sm opacity-60">Finding images you haven’t used yet…</output>
      )}

      {state.phase === 'error' && (
        <p role="alert" className="text-sm text-red-400">
          {state.message}
        </p>
      )}

      {state.phase === 'ready' && state.candidates.length === 0 && (
        <p className="text-sm opacity-70">
          {state.inLibrary > 0 && state.unusable === 0
            ? 'No new images for these keywords — the matches are already in your library. A stranger keyword finds stranger pictures.'
            : 'No usable images came back for these keywords. Try another, or keep the typeset card.'}
        </p>
      )}

      {state.phase === 'ready' && state.candidates.length > 0 && (
        <>
          {/* Square tiles keep the picker's own grid stable. The card itself
              keeps the image's native ratio (F-14). */}
          <ul className="m-0 grid list-none grid-cols-3 gap-2 p-0">
            {state.candidates.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  disabled={state.choosing !== null}
                  onClick={() => void choose(c)}
                  aria-label={`Choose ${c.title ?? 'this image'}${c.creator ? ` by ${c.creator}` : ''}`}
                  className="block aspect-square w-full overflow-hidden rounded-lg bg-white/5 disabled:opacity-40"
                  style={
                    state.choosing === c.id
                      ? { outline: '2px solid var(--mode-accent)' }
                      : undefined
                  }
                >
                  <img
                    src={proxiedUrl(c.thumbnail)}
                    alt=""
                    width={c.previewWidth}
                    height={c.previewHeight}
                    loading="lazy"
                    decoding="async"
                    className="h-full w-full object-cover"
                  />
                </button>
              </li>
            ))}
          </ul>
          {!state.sufficient && (
            <p className="mt-3 text-xs opacity-50">
              Only {state.candidates.length} usable
              {state.inLibrary > 0 ? ' — other matches are already in your library.' : '.'}
            </p>
          )}
        </>
      )}

      {notice && <output className="mt-3 block text-sm text-amber-300">{notice}</output>}

      <button
        type="button"
        onClick={() => onDone(false)}
        className="mt-6 w-full rounded-lg px-4 py-3 text-sm font-medium ring-1 ring-white/15"
      >
        {keepLabel}
      </button>
      <p className="mt-3 text-xs opacity-40">
        CC-licensed images via Openverse. The credit is saved with the card.
      </p>
    </section>
  );
}
