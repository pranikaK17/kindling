import type { Id, InboxItem } from '@/core/db/models';
import { getBlob } from '@/core/storage/blobs';
import { QuoteCard } from '@/features/visual/QuoteCard';
import { offersPicker, proxiedUrl, resolveVisual } from '@/features/visual/ladder';
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { type CaptureDraft, draftFromInbox, draftFromText, draftRefs } from './draft';
import { saveCard } from './save';

/**
 * Lazy: image search, the worker client and the pipeline load when the picker
 * opens, so none of it is paid for by the capture path's first paint (§9.1).
 */
const CandidatePicker = lazy(() => import('@/features/visual/CandidatePicker'));

/**
 * The save sheet (F-1 / F-2 / F-3).
 *
 * The interaction is built around one claim from §3: the act of choosing a
 * keyword is what encodes the memory, so the keyword field is the only thing
 * asked for and it is pre-focused. Everything else is either inferred or
 * optional.
 *
 * F-3 is the exception — a shared image becomes a card *immediately, with no
 * form*. That path does not render this screen at all.
 */

type Status =
  | { state: 'idle' }
  | { state: 'saving' }
  /** Saved on a typeset placeholder; rung 5 is offered, not assigned (F-8). */
  | { state: 'picking'; cardId: Id; keywords: readonly string[] }
  | { state: 'saved'; title: string; rung: number; duplicate: boolean }
  | { state: 'error'; message: string };

export function SaveScreen({
  pendingShares,
  onSaved,
}: {
  pendingShares: readonly InboxItem[];
  onSaved: () => void;
}) {
  const [text, setText] = useState('');
  const [keywords, setKeywords] = useState('');
  const [status, setStatus] = useState<Status>({ state: 'idle' });
  const [sharedImage, setSharedImage] = useState<Blob | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const share = pendingShares[0] ?? null;

  // Prefill from a drained share. The acceptance target for F-1 is the sheet
  // open with title and thumbnail in under 1.5s, so this must not await bytes.
  useEffect(() => {
    if (!share) {
      inputRef.current?.focus();
      return;
    }
    const draft = draftFromInbox(share);
    setText(draft.url ?? draft.note ?? draft.title);

    if (share.imageKey) {
      void getBlob(share.imageKey).then(setSharedImage);
    }
  }, [share]);

  const draft: CaptureDraft | null = useMemo(() => {
    if (share) {
      const base = draftFromInbox(share);
      return text.trim().length > 0 ? { ...draftFromText(text), imageKey: base.imageKey } : base;
    }
    return text.trim().length > 0 ? draftFromText(text) : null;
  }, [text, share]);

  /**
   * Object URL for the shared-image preview.
   *
   * Memoised and revoked on change: calling createObjectURL in the render body
   * mints a fresh URL on every keystroke and leaks a decoded bitmap each time.
   * This is the exact lifecycle problem that the synthetic `/_kindling/blob/`
   * scheme exists to avoid for saved cards (ADR 0003) — but a *preview* has no
   * key yet, so here it has to be managed by hand.
   */
  const sharedImageUrl = useMemo(
    () => (sharedImage ? URL.createObjectURL(sharedImage) : null),
    [sharedImage],
  );
  useEffect(
    () => () => {
      if (sharedImageUrl) URL.revokeObjectURL(sharedImageUrl);
    },
    [sharedImageUrl],
  );

  // Live preview of the ladder's decision. Showing the user what they are about
  // to get is what makes the keyword field feel consequential rather than
  // administrative.
  const preview = useMemo(() => {
    if (!draft) return null;
    const parsedKeywords = splitKeywords(keywords);
    const { url, ref } = draftRefs(draft);
    return resolveVisual({
      type: draft.type,
      ref,
      url,
      title: draft.title,
      quoteText: draft.quoteText,
      keywords: parsedKeywords,
    });
  }, [draft, keywords]);

  async function handleSave(): Promise<void> {
    if (!draft) return;
    setStatus({ state: 'saving' });
    try {
      const result = await saveCard({
        draft,
        keywords: splitKeywords(keywords),
        ...(sharedImage ? { image: sharedImage } : {}),
      });
      setText('');
      setKeywords('');
      setSharedImage(null);

      // The card already exists and is visible — the picker upgrades it, it
      // does not gate the save (§9.1: save → visible in 300ms).
      if (offersPicker(result.card.visual, result.card.keywords)) {
        setStatus({ state: 'picking', cardId: result.card.id, keywords: result.card.keywords });
        return;
      }

      setStatus({
        state: 'saved',
        title: result.card.title,
        rung: result.rung,
        duplicate: result.duplicateOf !== null,
      });
      onSaved();
    } catch (error) {
      setStatus({
        state: 'error',
        message: error instanceof Error ? error.message : 'Could not save that.',
      });
    }
  }

  if (status.state === 'picking') {
    return (
      <Suspense
        fallback={<output className="block p-6 text-sm opacity-60">Opening image search…</output>}
      >
        <CandidatePicker cardId={status.cardId} keywords={status.keywords} onDone={onSaved} />
      </Suspense>
    );
  }

  return (
    <div className="mx-auto max-w-xl p-6">
      <h1 className="mb-1 text-xl font-semibold tracking-tight">Save something</h1>
      <p className="mb-6 text-sm opacity-60">
        {share ? 'Shared from another app.' : 'Paste a link, or just type.'}
      </p>

      <label className="mb-4 block">
        <span className="mb-1.5 block text-xs font-semibold uppercase tracking-wider opacity-50">
          Link or text
        </span>
        <textarea
          ref={inputRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={3}
          placeholder="https://… or a thought worth keeping"
          className="w-full resize-y rounded-lg bg-white/[0.04] px-3 py-2.5 text-sm outline-none ring-1 ring-white/10 focus:ring-2"
          style={{ ['--tw-ring-color' as string]: 'var(--mode-accent)' }}
        />
      </label>

      <label className="mb-6 block">
        <span className="mb-1.5 block text-xs font-semibold uppercase tracking-wider opacity-50">
          Keywords
        </span>
        <input
          value={keywords}
          onChange={(e) => setKeywords(e.target.value)}
          placeholder="octopus, lighthouse"
          className="w-full rounded-lg bg-white/[0.04] px-3 py-2.5 text-sm outline-none ring-1 ring-white/10 focus:ring-2"
          style={{ ['--tw-ring-color' as string]: 'var(--mode-accent)' }}
        />
        {/* F-7: two keywords are intersected, which returns stranger and more
            specific results than either alone. The hint says so, because the
            instinct to describe accurately is exactly what makes the image
            search return stock-photo blandness. */}
        <span className="mt-1.5 block text-xs opacity-50">
          One or two, associative rather than descriptive. These become the tags.
        </span>
      </label>

      {preview && draft && (
        <section className="mb-6">
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider opacity-50">
            Preview · ladder rung {preview.rung}
            {preview.enrichable && <span className="ml-1.5 font-normal">· will enrich</span>}
          </h2>
          <div className="flex gap-4">
            <div className="w-40 shrink-0">
              {preview.visual.kind === 'quote' ? (
                <QuoteCard visual={preview.visual} />
              ) : (
                <img
                  src={
                    preview.visual.remoteUrl
                      ? proxiedUrl(preview.visual.remoteUrl)
                      : (sharedImageUrl ?? '')
                  }
                  alt={preview.visual.alt}
                  width={preview.visual.width}
                  height={preview.visual.height}
                  loading="lazy"
                  decoding="async"
                  className="w-full rounded-xl object-cover"
                  style={{ aspectRatio: `${preview.visual.width}/${preview.visual.height}` }}
                />
              )}
            </div>
            <dl className="min-w-0 flex-1 text-sm">
              <dt className="text-xs uppercase tracking-wider opacity-50">Title</dt>
              <dd className="mb-2 truncate">{draft.title}</dd>
              <dt className="text-xs uppercase tracking-wider opacity-50">Type</dt>
              <dd className="mb-2">{draft.type}</dd>
              {draft.url && (
                <>
                  <dt className="text-xs uppercase tracking-wider opacity-50">URL</dt>
                  <dd className="truncate opacity-70">{draft.url}</dd>
                </>
              )}
            </dl>
          </div>
        </section>
      )}

      <button
        type="button"
        disabled={!draft || status.state === 'saving'}
        onClick={() => void handleSave()}
        className="w-full rounded-lg px-4 py-3 text-sm font-semibold disabled:opacity-40"
        style={{ background: 'var(--mode-accent)', color: 'var(--mode-ground)' }}
      >
        {status.state === 'saving' ? 'Saving…' : 'Save'}
      </button>

      {status.state === 'saved' && (
        <p className="mt-4 text-sm" style={{ color: 'var(--mode-accent)' }}>
          Saved “{status.title}” from rung {status.rung}.
          {status.duplicate && ' You already had this link.'}
        </p>
      )}
      {status.state === 'error' && <p className="mt-4 text-sm text-red-400">{status.message}</p>}
    </div>
  );
}

/** F-7: one or two keywords, comma or newline separated. */
export function splitKeywords(raw: string): string[] {
  return raw
    .split(/[,\n]+/)
    .map((k) => k.trim())
    .filter((k) => k.length > 0)
    .slice(0, 2);
}
