import type { Board, Card, Id, Visual } from '@/core/db/models';
import { repo } from '@/core/db/repo';
import { MAX_BOARD_NAME, checkBoardName, newBoard } from '@/features/boards/boards';
import { splitKeywords } from '@/features/capture/SaveScreen';
import { QuoteCard } from '@/features/visual/QuoteCard';
import {
  Suspense,
  type SyntheticEvent,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { fallbackQuote } from './Tile';
import type { NameProblem } from './modes';
import { placeholderUrl } from './placeholder';
import { BoardChips, nameProblemText } from './sheetParts';
import { useImageChain } from './useImageChain';

/**
 * The card view: what a tap on a tile opens (F-15), and the way to give an
 * existing card a picture — the candidate picker (F-8) and F-6's explicit
 * "replace image", with confirmation.
 *
 * Default export for `React.lazy`. Nothing here is needed to paint the feed.
 */

const CandidatePicker = lazy(() => import('@/features/visual/CandidatePicker'));

type ImageVisual = Extract<Visual, { kind: 'image' }>;

type Stage =
  | { name: 'view' }
  | { name: 'confirm' }
  | { name: 'keywords' }
  | { name: 'picking'; keywords: readonly string[] };

/**
 * F-6: a visual is immutable once *chosen*. A picked picture is chosen, and so
 * is a screenshot the user shared — it is their own image, even though no
 * picker was involved and the card is not locked.
 */
function isChosen(card: Card): boolean {
  const { visual } = card;
  return (
    card.visualLocked ||
    (visual.kind === 'image' && (visual.source === 'shared' || visual.source === 'upload'))
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export default function CardView({ id, onClose }: { id: Id; onClose: () => void }) {
  const [card, setCard] = useState<Card | null | undefined>(undefined);
  const [stage, setStage] = useState<Stage>({ name: 'view' });
  const [draft, setDraft] = useState('');
  const headingRef = useRef<HTMLHeadingElement>(null);
  const opened = useRef<Id | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  // A modal <dialog> sits in the top layer and makes everything behind it
  // inert — the focus trap §9.2 needs, from the platform. Unmounting removes it
  // from the top layer, so there is no close() to race the route change.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  // Live, so a picked picture appears here as soon as it is written.
  useEffect(() => repo.observeCards([id], (cards) => setCard(cards[0] ?? null)), [id]);

  // One open per card per visit. The ref, not the effect, is the guard:
  // StrictMode runs effects twice, and two opens would pass the quality prior's
  // "opened more than once".
  useEffect(() => {
    if (opened.current === id) return;
    opened.current = id;
    void repo.markOpened(id);
  }, [id]);

  const loaded = card !== undefined;
  const picking = stage.name === 'picking';
  useEffect(() => {
    if (loaded && !picking) headingRef.current?.focus();
  }, [loaded, picking]);

  const proceed = (current: Card): void => {
    if (current.keywords.length > 0) setStage({ name: 'picking', keywords: current.keywords });
    else setStage({ name: 'keywords' });
  };

  // Escape steps back one stage before it leaves the card.
  const onCancel = (e: SyntheticEvent<HTMLDialogElement>): void => {
    e.preventDefault();
    if (stage.name === 'view') onClose();
    else setStage({ name: 'view' });
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="card-view-title"
      className="card-view"
      onCancel={onCancel}
      // The browser may still close a modal dialog on a repeated Escape. Leave
      // the route with it, so the view and the URL never disagree.
      onClose={onClose}
    >
      <div className="mx-auto max-w-2xl px-4 pt-3 pb-16">
        <button
          type="button"
          onClick={onClose}
          className="mb-3 rounded-lg px-3 py-2 text-sm ring-1 ring-white/15"
        >
          Back
        </button>

        {card === undefined && <output className="block text-sm opacity-60">Opening…</output>}

        {card === null && (
          <p id="card-view-title" className="text-sm opacity-70">
            This card is no longer in your library.
          </p>
        )}

        {card && stage.name === 'picking' && (
          <Suspense
            fallback={<output className="block text-sm opacity-60">Opening image search…</output>}
          >
            <CandidatePicker
              cardId={card.id}
              keywords={stage.keywords}
              keepLabel="Keep the current picture"
              onDone={() => setStage({ name: 'view' })}
            />
          </Suspense>
        )}

        {card && stage.name !== 'picking' && (
          <article>
            <figure className="m-0">
              {card.visual.kind === 'quote' ? (
                <div
                  className="mx-auto"
                  style={{ width: `min(100%, calc(70vh * ${card.visual.ratio}))` }}
                >
                  <QuoteCard visual={card.visual} />
                </div>
              ) : (
                <DetailImage visual={card.visual} card={card} />
              )}
              {card.visual.kind === 'image' && card.visual.attribution && (
                <figcaption className="mt-2 text-xs opacity-50">
                  {card.visual.attribution}
                </figcaption>
              )}
            </figure>

            <h1
              id="card-view-title"
              ref={headingRef}
              tabIndex={-1}
              className="mt-5 text-xl font-semibold tracking-tight"
            >
              {card.title.trim() || 'Untitled'}
            </h1>

            {card.keywords.length > 0 && (
              <ul aria-label="Keywords" className="m-0 mt-2 flex list-none flex-wrap gap-1.5 p-0">
                {card.keywords.map((k) => (
                  <li key={k} className="rounded-full bg-white/[0.06] px-2.5 py-1 text-xs">
                    {k}
                  </li>
                ))}
              </ul>
            )}

            {card.note?.trim() && (
              <p className="mt-4 whitespace-pre-wrap text-sm leading-relaxed opacity-80">
                {card.note}
              </p>
            )}

            {card.url && (
              <a
                href={card.url}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-4 inline-block text-sm underline underline-offset-4"
                style={{ color: 'var(--mode-accent)' }}
              >
                Open {hostOf(card.url)}
              </a>
            )}

            {stage.name === 'view' && <CardBoards card={card} />}

            <section aria-label="Picture" className="mt-8">
              {stage.name === 'view' && (
                <button
                  type="button"
                  onClick={() => (isChosen(card) ? setStage({ name: 'confirm' }) : proceed(card))}
                  className="w-full rounded-lg px-4 py-3 text-sm font-medium ring-1 ring-white/15"
                >
                  {isChosen(card)
                    ? 'Replace picture'
                    : card.visual.kind === 'quote'
                      ? 'Give it a picture'
                      : 'Choose a different picture'}
                </button>
              )}

              {stage.name === 'confirm' && (
                <div
                  role="alertdialog"
                  aria-labelledby="replace-question"
                  className="rounded-lg p-4 ring-1 ring-white/15"
                >
                  <p id="replace-question" className="m-0 text-sm">
                    This picture is how you recognise this card. Replace it?
                  </p>
                  <div className="mt-3 flex gap-2">
                    {/* The safe choice takes focus (F-6). */}
                    <button
                      type="button"
                      // biome-ignore lint/a11y/noAutofocus: a confirmation must focus its safe choice
                      autoFocus
                      onClick={() => setStage({ name: 'view' })}
                      className="flex-1 rounded-lg px-4 py-2.5 text-sm ring-1 ring-white/15"
                    >
                      Keep it
                    </button>
                    <button
                      type="button"
                      onClick={() => proceed(card)}
                      className="flex-1 rounded-lg px-4 py-2.5 text-sm font-semibold"
                      style={{ background: 'var(--mode-accent)', color: 'var(--mode-ground)' }}
                    >
                      Replace it
                    </button>
                  </div>
                </div>
              )}

              {stage.name === 'keywords' && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const keywords = splitKeywords(draft);
                    if (keywords.length === 0) return;
                    // F-10: the search words become the card's tags.
                    void repo.setKeywords(card.id, keywords).then((updated) => {
                      if (updated) setStage({ name: 'picking', keywords: updated.keywords });
                    });
                  }}
                >
                  <label className="block">
                    <span className="mb-1.5 block text-xs font-semibold tracking-wider uppercase opacity-50">
                      Keywords
                    </span>
                    <input
                      // biome-ignore lint/a11y/noAutofocus: the field is the only thing this step asks for
                      autoFocus
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      placeholder="octopus, lighthouse"
                      className="w-full rounded-lg bg-white/[0.04] px-3 py-2.5 text-sm ring-1 ring-white/10"
                    />
                    <span className="mt-1.5 block text-xs opacity-50">
                      One or two, associative rather than descriptive. These become its tags.
                    </span>
                  </label>
                  <button
                    type="submit"
                    className="mt-3 w-full rounded-lg px-4 py-3 text-sm font-semibold"
                    style={{ background: 'var(--mode-accent)', color: 'var(--mode-ground)' }}
                  >
                    Find pictures
                  </button>
                </form>
              )}
            </section>
          </article>
        )}
      </div>
    </dialog>
  );
}

/**
 * §5: a card may belong to several boards. Toggled in place, and a new board
 * can be made here and the card put on it in one step, so boards grow out of
 * saving as modes do out of browsing (F-20).
 */
function CardBoards({ card }: { card: Card }) {
  const [boards, setBoards] = useState<Board[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [problem, setProblem] = useState<NameProblem | null>(null);

  const load = useCallback(async () => {
    const all = await repo.allBoards();
    setBoards(all.sort((a, b) => a.createdAt - b.createdAt));
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (boards === null) return null;

  const add = async (): Promise<void> => {
    const found = checkBoardName(name, boards);
    setProblem(found);
    if (found) return;
    const board = newBoard(name, Date.now());
    await repo.putBoard(board);
    await repo.setCardBoards(card.id, [...card.boardIds, board.id]);
    setName('');
    setAdding(false);
    await load();
  };

  return (
    <section aria-label="Boards" className="card-boards mt-6">
      <BoardChips
        boards={boards}
        selected={card.boardIds}
        legend="On boards"
        onChange={(next) => void repo.setCardBoards(card.id, next)}
      />
      {adding ? (
        <form
          className="mt-3"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <div className="flex gap-2">
            <input
              // biome-ignore lint/a11y/noAutofocus: the field is what New board was tapped for
              autoFocus
              aria-label="New board name"
              value={name}
              maxLength={MAX_BOARD_NAME}
              onChange={(e) => {
                setName(e.target.value);
                setProblem(null);
              }}
              placeholder="Kitchen"
              aria-invalid={problem !== null}
              className="min-w-0 flex-1 rounded-lg bg-white/[0.04] px-3 py-2.5 text-sm ring-1 ring-white/10"
            />
            <button
              type="submit"
              className="rounded-lg px-4 py-2.5 text-sm font-semibold"
              style={{ background: 'var(--mode-accent)', color: 'var(--mode-ground)' }}
            >
              Add
            </button>
          </div>
          {problem && (
            <p role="alert" className="mt-2 text-sm text-amber-300">
              {nameProblemText(problem, 'board', MAX_BOARD_NAME)}
            </p>
          )}
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setAdding(true)}
          className="mt-3 text-sm underline underline-offset-4 opacity-80"
        >
          {boards.length === 0 ? 'Put it on a board' : 'New board'}
        </button>
      )}
    </section>
  );
}

function DetailImage({ visual, card }: { visual: ImageVisual; card: Card }) {
  const chain = useImageChain(visual, true);
  const ratio = visual.width / visual.height;

  if (chain.exhausted) {
    const quote = fallbackQuote(card);
    return (
      <div className="mx-auto" style={{ width: `min(100%, calc(70vh * ${quote.ratio}))` }}>
        <QuoteCard visual={quote} />
      </div>
    );
  }

  const placeholder = placeholderUrl(visual.thumbhash);
  return (
    <div
      className="mx-auto overflow-hidden rounded-xl"
      style={{
        // Sized from the stored dimensions before the image loads (§7.3).
        width: `min(100%, calc(70vh * ${ratio}))`,
        aspectRatio: `${visual.width} / ${visual.height}`,
        backgroundColor: visual.dominant[0],
        ...(placeholder
          ? { backgroundImage: `url("${placeholder}")`, backgroundSize: 'cover' }
          : {}),
      }}
    >
      {chain.src && (
        <img
          className="feed-image"
          src={chain.src}
          alt={visual.alt}
          width={visual.width}
          height={visual.height}
          decoding="async"
          data-loaded={chain.loaded}
          onLoad={chain.onLoad}
          onError={chain.onError}
        />
      )}
    </div>
  );
}
