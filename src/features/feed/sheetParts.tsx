import type { Board, Id } from '@/core/db/models';
import { repo } from '@/core/db/repo';
import { type CSSProperties, useEffect, useState } from 'react';
import type { NameProblem } from './modes';

/** Pieces the view sheet and the mode editor share. Lazy with both. */

export const LEGEND = 'mb-2 text-xs font-semibold tracking-wider uppercase opacity-50';

export const nameProblemText = (problem: NameProblem, noun: string, max: number): string =>
  ({
    empty: `Give the ${noun} a name.`,
    'too-long': `Keep it to ${max} characters.`,
    taken: `You already have a ${noun} with that name.`,
  })[problem];

type Tri = boolean | null;

export function TriState({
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
      <legend className={LEGEND}>{legend}</legend>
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

const KEYWORD_SUGGESTIONS = 24;

/**
 * The library's own vocabulary, most used first. Order only — no counts are
 * shown (F-18). Null until read.
 */
export function useKeywordSuggestions(): string[] | null {
  const [keywords, setKeywords] = useState<string[] | null>(null);
  useEffect(() => {
    let live = true;
    void repo.allCards().then((cards) => {
      const uses = new Map<string, number>();
      for (const card of cards) {
        for (const k of card.keywords) uses.set(k, (uses.get(k) ?? 0) + 1);
      }
      if (!live) return;
      setKeywords(
        [...uses.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, KEYWORD_SUGGESTIONS)
          .map(([k]) => k),
      );
    });
    return () => {
      live = false;
    };
  }, []);
  return keywords;
}

export function KeywordChips({
  suggestions,
  selected,
  onChange,
}: {
  suggestions: string[] | null;
  selected: readonly string[];
  onChange: (next: string[]) => void;
}) {
  // A filter keyword that is no longer among the most used stays offered.
  const shown = [...selected.filter((k) => !suggestions?.includes(k)), ...(suggestions ?? [])];
  const toggle = (k: string): void =>
    onChange(selected.includes(k) ? selected.filter((x) => x !== k) : [...selected, k]);
  return (
    <fieldset className="m-0 mt-4 border-0 p-0">
      <legend className={LEGEND}>Keywords</legend>
      {suggestions === null ? (
        <output className="text-sm opacity-60">…</output>
      ) : shown.length === 0 ? (
        <p className="m-0 text-sm opacity-60">Keywords you give cards will appear here.</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {shown.map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={selected.includes(k)}
              onClick={() => toggle(k)}
              className="mode-chip"
            >
              {k}
            </button>
          ))}
        </div>
      )}
    </fieldset>
  );
}

export function BoardChips({
  boards,
  selected,
  legend = 'Boards',
  onChange,
}: {
  boards: readonly Board[];
  selected: readonly Id[];
  legend?: string;
  onChange: (next: Id[]) => void;
}) {
  if (boards.length === 0) return null;
  const toggle = (id: Id): void =>
    onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  return (
    <fieldset className="m-0 mt-5 border-0 p-0">
      <legend className={LEGEND}>{legend}</legend>
      <div className="flex flex-wrap gap-1.5">
        {boards.map((b) => (
          <button
            key={b.id}
            type="button"
            aria-pressed={selected.includes(b.id)}
            onClick={() => toggle(b.id)}
            className="mode-chip board-chip"
            style={{ '--board-accent': b.palette.accent } as CSSProperties}
          >
            {b.name}
          </button>
        ))}
      </div>
    </fieldset>
  );
}
