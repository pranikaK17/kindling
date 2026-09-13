import type { Mode, ModeFilters } from '@/core/db/models';
import { repo } from '@/core/db/repo';
import { type SyntheticEvent, useEffect, useRef, useState } from 'react';
import { MAX_MODE_NAME, type NameProblem } from './modes';

/**
 * The view sheet: narrow the feed, then keep that view as a mode (F-20) — so
 * modes accumulate through use rather than through setup.
 *
 * Default export for `React.lazy`.
 */

const KEYWORD_SUGGESTIONS = 24;

const PROBLEM_TEXT: Record<NameProblem, string> = {
  empty: 'Give the mode a name.',
  'too-long': `Keep it to ${MAX_MODE_NAME} characters.`,
  taken: 'You already have a mode with that name.',
};

type Tri = boolean | null;

function TriState({
  legend,
  value,
  inherited,
  onChange,
}: {
  legend: string;
  value: Tri | undefined;
  inherited: Tri;
  onChange: (value: Tri | undefined) => void;
}) {
  const current = value === undefined ? inherited : value;
  const options: [string, Tri][] = [
    ['Any', null],
    ['Yes', true],
    ['No', false],
  ];
  return (
    <fieldset className="m-0 mt-5 border-0 p-0">
      <legend className="mb-2 text-xs font-semibold tracking-wider uppercase opacity-50">
        {legend}
      </legend>
      <div className="flex gap-1.5">
        {options.map(([label, option]) => (
          <label key={label} className="view-option">
            <input
              type="radio"
              name={legend}
              className="sr-only"
              checked={current === option}
              onChange={() => onChange(option === inherited ? undefined : option)}
            />
            {label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export default function ViewSheet({
  mode,
  view,
  onChange,
  onSaveMode,
  onBackup,
  onDiagnostics,
  onClose,
}: {
  mode: Mode;
  view: Partial<ModeFilters>;
  onChange: (view: Partial<ModeFilters>) => void;
  onSaveMode: (name: string) => Promise<NameProblem | null>;
  onBackup: () => void;
  onDiagnostics: () => void;
  onClose: () => void;
}) {
  const [keywords, setKeywords] = useState<string[] | null>(null);
  const [name, setName] = useState('');
  const [problem, setProblem] = useState<NameProblem | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    headingRef.current?.focus();
    // The library's own vocabulary, most used first. Order only — no counts
    // are shown (F-18).
    void repo.allCards().then((cards) => {
      const uses = new Map<string, number>();
      for (const card of cards) {
        for (const k of card.keywords) uses.set(k, (uses.get(k) ?? 0) + 1);
      }
      setKeywords(
        [...uses.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, KEYWORD_SUGGESTIONS)
          .map(([k]) => k),
      );
    });
  }, []);

  const selected = view.anyKeywords ?? [];
  const toggleKeyword = (k: string): void => {
    const next = selected.includes(k) ? selected.filter((x) => x !== k) : [...selected, k];
    onChange({ ...view, anyKeywords: next });
  };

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

        <fieldset className="m-0 mt-4 border-0 p-0">
          <legend className="mb-2 text-xs font-semibold tracking-wider uppercase opacity-50">
            Keywords
          </legend>
          {keywords === null ? (
            <output className="text-sm opacity-60">…</output>
          ) : keywords.length === 0 ? (
            <p className="m-0 text-sm opacity-60">Keywords you give cards will appear here.</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {keywords.map((k) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={selected.includes(k)}
                  onClick={() => toggleKeyword(k)}
                  className="mode-chip"
                >
                  {k}
                </button>
              ))}
            </div>
          )}
        </fieldset>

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
              {PROBLEM_TEXT[problem]}
            </p>
          )}
        </form>

        <div className="mt-8 flex items-baseline gap-5">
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
