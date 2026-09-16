import type { Board, Mode } from '@/core/db/models';
import { type SyntheticEvent, useEffect, useRef, useState } from 'react';
import { MAX_MODE_NAME, type ModeEdit, type NameProblem } from './modes';
import {
  BoardChips,
  KeywordChips,
  LEGEND,
  TriState,
  nameProblemText,
  useKeywordSuggestions,
} from './sheetParts';

/**
 * Rename, retune or delete a mode (F-19, F-20; ADR 0012).
 *
 * Opened from the view sheet by a tap, which replaces that sheet rather than
 * stacking on it: one modal at a time, shown with the user's activation, so one
 * Escape or Back closes one dialog (CLAUDE.md, search's close-watcher rule).
 *
 * The weights are §7.1.3's composite, named for what they do to the feed. No
 * values are printed (F-18); the slider's position is the setting.
 *
 * Default export for `React.lazy`.
 */

type Weight = keyof Mode['weights'];

const SLIDERS: { key: Weight; label: string; hint: string; inverted?: boolean }[] = [
  { key: 'affinity', label: 'Its own tags', hint: 'How strongly it leans towards what it is for' },
  {
    key: 'staleness',
    label: 'The forgotten',
    hint: 'Bring back what you have not seen in a while',
  },
  { key: 'quality', label: 'Cards you return to', hint: 'Favour cards with notes, opened often' },
  { key: 'jitter', label: 'Shuffle', hint: 'Mix up cards that are otherwise equal' },
  // MMR's λ: 1 is pure relevance, so variety is its complement (§7.1.4).
  { key: 'lambda', label: 'Variety', hint: 'Keep similar cards apart', inverted: true },
];

const round = (x: number): number => Math.round(x * 100) / 100;

export default function ModeEditor({
  mode,
  boards,
  canDelete,
  onSave,
  onDelete,
  onClose,
}: {
  mode: Mode;
  boards: readonly Board[];
  canDelete: boolean;
  onSave: (edit: ModeEdit) => Promise<NameProblem | null>;
  onDelete: () => Promise<void>;
  onClose: () => void;
}) {
  const keywords = useKeywordSuggestions();
  const [edit, setEdit] = useState<ModeEdit>({
    name: mode.name,
    weights: mode.weights,
    filters: mode.filters,
  });
  const [problem, setProblem] = useState<NameProblem | null>(null);
  const [confirming, setConfirming] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    headingRef.current?.focus();
  }, []);

  const setFilters = (patch: Partial<ModeEdit['filters']>): void =>
    setEdit((e) => ({ ...e, filters: { ...e.filters, ...patch } }));

  // Escape steps back out of the confirmation before it leaves the editor.
  const onCancel = (e: SyntheticEvent<HTMLDialogElement>): void => {
    e.preventDefault();
    if (confirming) setConfirming(false);
    else onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="mode-editor-title"
      className="view-sheet mode-editor"
      onCancel={onCancel}
      onClose={onClose}
    >
      <form
        className="px-5 pt-4 pb-8"
        onSubmit={(e) => {
          e.preventDefault();
          void onSave(edit).then(setProblem);
        }}
      >
        <div className="flex items-center justify-between gap-3">
          <h2
            id="mode-editor-title"
            ref={headingRef}
            tabIndex={-1}
            className="m-0 min-w-0 truncate text-lg font-semibold tracking-tight"
          >
            Edit {mode.name}
          </h2>
          <button type="button" onClick={onClose} className="header-button">
            Cancel
          </button>
        </div>

        <label className="mt-4 block">
          <span className={`block ${LEGEND}`}>Name</span>
          <input
            name="mode-name"
            value={edit.name}
            maxLength={MAX_MODE_NAME}
            onChange={(e) => {
              const name = e.target.value;
              setEdit((x) => ({ ...x, name }));
              setProblem(null);
            }}
            aria-invalid={problem !== null}
            aria-describedby={problem ? 'mode-edit-problem' : undefined}
            className="w-full rounded-lg bg-white/[0.04] px-3 py-2.5 text-sm ring-1 ring-white/10"
          />
        </label>
        {problem && (
          <p id="mode-edit-problem" role="alert" className="mt-2 text-sm text-amber-300">
            {nameProblemText(problem, 'mode', MAX_MODE_NAME)}
          </p>
        )}

        <fieldset className="m-0 mt-6 border-0 p-0">
          <legend className={LEGEND}>Tuning</legend>
          {SLIDERS.map(({ key, label, hint, inverted }) => {
            const stored = edit.weights[key];
            return (
              <label key={key} className="mt-3 block">
                <span className="block text-sm">{label}</span>
                <span className="block text-xs opacity-50">{hint}</span>
                <input
                  type="range"
                  name={key}
                  min={0}
                  max={1}
                  step={0.05}
                  value={inverted ? round(1 - stored) : stored}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setEdit((x) => ({
                      ...x,
                      weights: { ...x.weights, [key]: round(inverted ? 1 - v : v) },
                    }));
                  }}
                  className="mode-slider mt-1 w-full"
                />
              </label>
            );
          })}
        </fieldset>

        <KeywordChips
          suggestions={keywords}
          selected={edit.filters.anyKeywords}
          onChange={(anyKeywords) => setFilters({ anyKeywords })}
        />
        <BoardChips
          boards={boards}
          selected={edit.filters.boardIds}
          onChange={(boardIds) => setFilters({ boardIds })}
        />
        <TriState
          legend="Has a note"
          value={edit.filters.hasNote}
          inherited={null}
          onChange={(v) => setFilters({ hasNote: v ?? null })}
        />
        <TriState
          legend="Has a link"
          value={edit.filters.hasUrl}
          inherited={null}
          onChange={(v) => setFilters({ hasUrl: v ?? null })}
        />

        <button
          type="submit"
          className="mt-8 w-full rounded-lg px-4 py-3 text-sm font-semibold"
          style={{ background: 'var(--mode-accent)', color: 'var(--mode-ground)' }}
        >
          Save
        </button>

        {canDelete && (
          <section aria-label="Delete" className="mt-8">
            {confirming ? (
              <div
                role="alertdialog"
                aria-labelledby="delete-mode-question"
                className="rounded-lg p-4 ring-1 ring-white/15"
              >
                <p id="delete-mode-question" className="m-0 text-sm">
                  Delete {mode.name}? Your cards stay in your library.
                </p>
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    // biome-ignore lint/a11y/noAutofocus: a confirmation must focus its safe choice
                    autoFocus
                    onClick={() => setConfirming(false)}
                    className="flex-1 rounded-lg px-4 py-2.5 text-sm ring-1 ring-white/15"
                  >
                    Keep it
                  </button>
                  <button
                    type="button"
                    onClick={() => void onDelete()}
                    className="flex-1 rounded-lg px-4 py-2.5 text-sm font-semibold text-amber-300 ring-1 ring-amber-300/40"
                  >
                    Delete it
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirming(true)}
                className="text-sm underline underline-offset-4 opacity-70"
              >
                Delete this mode
              </button>
            )}
          </section>
        )}
      </form>
    </dialog>
  );
}
