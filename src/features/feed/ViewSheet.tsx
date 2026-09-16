import type { Board, Mode, ModeFilters } from '@/core/db/models';
import { type SyntheticEvent, useEffect, useRef, useState } from 'react';
import { MAX_MODE_NAME, type NameProblem } from './modes';
import {
  BoardChips,
  KeywordChips,
  TriState,
  nameProblemText,
  useKeywordSuggestions,
} from './sheetParts';

/**
 * The view sheet: narrow the feed, then keep that view as a mode (F-20) — so
 * modes accumulate through use rather than through setup. It is also the way
 * to the mode editor and the Boards screen.
 *
 * Default export for `React.lazy`.
 */

type Tri = boolean | null;

export default function ViewSheet({
  mode,
  view,
  boards,
  onChange,
  onSaveMode,
  onEditMode,
  onBoards,
  onBackup,
  onDiagnostics,
  onClose,
}: {
  mode: Mode;
  view: Partial<ModeFilters>;
  boards: readonly Board[];
  onChange: (view: Partial<ModeFilters>) => void;
  onSaveMode: (name: string) => Promise<NameProblem | null>;
  onEditMode: () => void;
  onBoards: () => void;
  onBackup: () => void;
  onDiagnostics: () => void;
  onClose: () => void;
}) {
  const keywords = useKeywordSuggestions();
  const [name, setName] = useState('');
  const [problem, setProblem] = useState<NameProblem | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    headingRef.current?.focus();
  }, []);

  const setTri = (key: 'hasNote' | 'hasUrl', value: Tri | undefined): void => {
    const next = { ...view };
    if (value === undefined) delete next[key];
    else next[key] = value;
    onChange(next);
  };

  const onCancel = (e: SyntheticEvent<HTMLDialogElement>): void => {
    e.preventDefault();
    onClose();
  };

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: closing on a backdrop click is a pointer convenience; Escape and Done close the sheet from the keyboard
    <dialog
      ref={dialogRef}
      aria-labelledby="view-sheet-title"
      className="view-sheet"
      onCancel={onCancel}
      onClose={onClose}
      onClick={(e) => {
        // The dialog is the target only when the click lands on its backdrop:
        // all of its content sits inside the padded wrapper.
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="px-5 pt-4 pb-8">
        <div className="flex items-center justify-between">
          <h2
            id="view-sheet-title"
            ref={headingRef}
            tabIndex={-1}
            className="m-0 text-lg font-semibold tracking-tight"
          >
            View
          </h2>
          <button type="button" onClick={onClose} className="header-button">
            Done
          </button>
        </div>

        <KeywordChips
          suggestions={keywords}
          selected={view.anyKeywords ?? []}
          onChange={(anyKeywords) => onChange({ ...view, anyKeywords })}
        />
        <BoardChips
          boards={boards}
          selected={view.boardIds ?? []}
          onChange={(boardIds) => onChange({ ...view, boardIds })}
        />

        <TriState
          legend="Has a note"
          value={view.hasNote}
          inherited={mode.filters.hasNote}
          onChange={(v) => setTri('hasNote', v)}
        />
        <TriState
          legend="Has a link"
          value={view.hasUrl}
          inherited={mode.filters.hasUrl}
          onChange={(v) => setTri('hasUrl', v)}
        />

        <form
          className="mt-8"
          onSubmit={(e) => {
            e.preventDefault();
            void onSaveMode(name).then(setProblem);
          }}
        >
          <label className="block">
            <span className="mb-1.5 block text-xs font-semibold tracking-wider uppercase opacity-50">
              Save this view as a mode
            </span>
            <div className="flex gap-2">
              <input
                value={name}
                maxLength={MAX_MODE_NAME}
                onChange={(e) => {
                  setName(e.target.value);
                  setProblem(null);
                }}
                placeholder="Weekend"
                aria-invalid={problem !== null}
                aria-describedby={problem ? 'mode-name-problem' : undefined}
                className="min-w-0 flex-1 rounded-lg bg-white/[0.04] px-3 py-2.5 text-sm ring-1 ring-white/10"
              />
              <button
                type="submit"
                className="rounded-lg px-4 py-2.5 text-sm font-semibold"
                style={{ background: 'var(--mode-accent)', color: 'var(--mode-ground)' }}
              >
                Save
              </button>
            </div>
          </label>
          {problem && (
            <p id="mode-name-problem" role="alert" className="mt-2 text-sm text-amber-300">
              {nameProblemText(problem, 'mode', MAX_MODE_NAME)}
            </p>
          )}
        </form>

        <div className="mt-8 flex flex-wrap items-baseline gap-x-5 gap-y-3">
          {/* F-19, F-20: a mode, once made, can be renamed, retuned or deleted. */}
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={onEditMode}
            className="text-sm underline underline-offset-4 opacity-80"
          >
            Edit {mode.name}
          </button>
          <button
            type="button"
            onClick={onBoards}
            className="text-sm underline underline-offset-4 opacity-80"
          >
            Boards
          </button>
          {/* §9.4: there is no sync, so this is the only copy leaving the device. */}
          <button
            type="button"
            onClick={onBackup}
            className="text-sm underline underline-offset-4 opacity-80"
          >
            Backup
          </button>
          <button
            type="button"
            onClick={onDiagnostics}
            className="text-xs underline underline-offset-4 opacity-50"
          >
            Diagnostics
          </button>
        </div>
      </div>
    </dialog>
  );
}
