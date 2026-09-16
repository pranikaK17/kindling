import type { Board, Id } from '@/core/db/models';
import { repo } from '@/core/db/repo';
import type { NameProblem } from '@/features/feed/modes';
import { nameProblemText } from '@/features/feed/sheetParts';
import { type CSSProperties, useCallback, useEffect, useState } from 'react';
import { MAX_BOARD_NAME, checkBoardName, newBoard, renameBoard } from './boards';

/**
 * Make, rename and delete boards (§5; ADR 0012). Cards are put on boards from
 * the card view; this screen is for the boards themselves. No counts (F-18).
 *
 * Default export for `React.lazy`.
 */

type Editing = { id: Id; stage: 'rename'; name: string } | { id: Id; stage: 'delete' } | null;

const FIELD = 'min-w-0 flex-1 rounded-lg bg-white/[0.04] px-3 py-2.5 text-sm ring-1 ring-white/10';
const PRIMARY = 'rounded-lg px-4 py-2.5 text-sm font-semibold';
const SECONDARY = 'rounded-lg px-3 py-2 text-sm ring-1 ring-white/15';
const ACCENT = { background: 'var(--mode-accent)', color: 'var(--mode-ground)' };

export default function BoardsScreen({ onBack }: { onBack: () => void }) {
  const [boards, setBoards] = useState<Board[] | null>(null);
  const [name, setName] = useState('');
  const [problem, setProblem] = useState<NameProblem | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [renameProblem, setRenameProblem] = useState<NameProblem | null>(null);

  const load = useCallback(async () => {
    const all = await repo.allBoards();
    setBoards(all.sort((a, b) => a.createdAt - b.createdAt));
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const create = async (): Promise<void> => {
    const found = checkBoardName(name, boards ?? []);
    setProblem(found);
    if (found) return;
    await repo.putBoard(newBoard(name, Date.now()));
    setName('');
    await load();
  };

  const rename = async (board: Board, next: string): Promise<void> => {
    const found = checkBoardName(next, boards ?? [], board.id);
    setRenameProblem(found);
    if (found) return;
    if (next.trim() !== board.name) await repo.putBoard(renameBoard(board, next, Date.now()));
    setEditing(null);
    await load();
  };

  const remove = async (id: Id): Promise<void> => {
    await repo.deleteBoard(id);
    setEditing(null);
    await load();
  };

  return (
    <main className="boards-screen mx-auto max-w-xl p-6">
      <button type="button" onClick={onBack} className={`mb-4 ${SECONDARY}`}>
        Back
      </button>
      <h1 className="mb-2 text-2xl font-semibold tracking-tight">Boards</h1>
      <p className="mb-8 text-sm leading-relaxed opacity-70">
        Collections of your own. A card can be on as many as you like; put it on one from the card.
        Deleting a board keeps its cards.
      </p>

      <form
        className="mb-8"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <label className="block">
          <span className="mb-1.5 block text-xs font-semibold tracking-wider uppercase opacity-50">
            New board
          </span>
          <div className="flex gap-2">
            <input
              value={name}
              maxLength={MAX_BOARD_NAME}
              onChange={(e) => {
                setName(e.target.value);
                setProblem(null);
              }}
              placeholder="Kitchen"
              aria-invalid={problem !== null}
              aria-describedby={problem ? 'board-name-problem' : undefined}
              className={FIELD}
            />
            <button type="submit" className={PRIMARY} style={ACCENT}>
              Add
            </button>
          </div>
        </label>
        {problem && (
          <p id="board-name-problem" role="alert" className="mt-2 text-sm text-amber-300">
            {nameProblemText(problem, 'board', MAX_BOARD_NAME)}
          </p>
        )}
      </form>

      {boards === null ? (
        <output className="block text-sm opacity-60">…</output>
      ) : boards.length === 0 ? (
        <p className="text-sm opacity-60">No boards yet.</p>
      ) : (
        <ul aria-label="Your boards" className="m-0 list-none p-0">
          {boards.map((board) => (
            <li
              key={board.id}
              className="board-row border-b border-white/10 py-3"
              style={{ '--board-accent': board.palette.accent } as CSSProperties}
            >
              {editing?.id === board.id && editing.stage === 'rename' ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void rename(board, editing.name);
                  }}
                >
                  <div className="flex gap-2">
                    <input
                      // biome-ignore lint/a11y/noAutofocus: the field is what Rename was tapped for
                      autoFocus
                      aria-label={`New name for ${board.name}`}
                      value={editing.name}
                      maxLength={MAX_BOARD_NAME}
                      onChange={(e) => {
                        setEditing({ ...editing, name: e.target.value });
                        setRenameProblem(null);
                      }}
                      className={FIELD}
                    />
                    <button type="submit" className={PRIMARY} style={ACCENT}>
                      Save
                    </button>
                    <button type="button" onClick={() => setEditing(null)} className={SECONDARY}>
                      Cancel
                    </button>
                  </div>
                  {renameProblem && (
                    <p role="alert" className="mt-2 text-sm text-amber-300">
                      {nameProblemText(renameProblem, 'board', MAX_BOARD_NAME)}
                    </p>
                  )}
                </form>
              ) : editing?.id === board.id && editing.stage === 'delete' ? (
                <div role="alertdialog" aria-labelledby={`delete-${board.id}`}>
                  <p id={`delete-${board.id}`} className="m-0 text-sm">
                    Delete {board.name}? Its cards stay in your library, and modes stop filtering by
                    it.
                  </p>
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      // biome-ignore lint/a11y/noAutofocus: a confirmation must focus its safe choice
                      autoFocus
                      onClick={() => setEditing(null)}
                      className={`flex-1 ${SECONDARY}`}
                    >
                      Keep it
                    </button>
                    <button
                      type="button"
                      onClick={() => void remove(board.id)}
                      className="flex-1 rounded-lg px-3 py-2 text-sm font-semibold text-amber-300 ring-1 ring-amber-300/40"
                    >
                      Delete it
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <span className="board-name min-w-0 flex-1 truncate text-base">{board.name}</span>
                  <button
                    type="button"
                    aria-label={`Rename ${board.name}`}
                    onClick={() => {
                      setRenameProblem(null);
                      setEditing({ id: board.id, stage: 'rename', name: board.name });
                    }}
                    className={SECONDARY}
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${board.name}`}
                    onClick={() => setEditing({ id: board.id, stage: 'delete' })}
                    className={SECONDARY}
                  >
                    Delete
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
