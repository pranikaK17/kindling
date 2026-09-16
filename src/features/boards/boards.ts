import { newId } from '@/core/db/ids';
import { Board, type Id, LIVE, type Palette } from '@/core/db/models';
import { type NameProblem, checkName, paletteFor } from '@/features/feed/modes';

/**
 * Boards (§5): collections the user makes, a card on as many as it likes. A
 * board is an album, not a folder — deleting one never deletes a card
 * (ADR 0012).
 */

/** Tighter than the schema's 80: a board name is a chip in the card view. */
export const MAX_BOARD_NAME = 40;

/** §5: "Board sets a palette." The accent is chosen as a mode's is. */
const BASE: Palette = { ground: '#0b0b0f', ink: '#f0ece4', accent: '#f2c14e' };

export function checkBoardName(
  name: string,
  existing: readonly { id: Id; name: string }[],
  except?: Id,
): NameProblem | null {
  return checkName(name, existing, MAX_BOARD_NAME, except);
}

export function newBoard(name: string, now: number): Board {
  return Board.parse({
    id: newId(),
    createdAt: now,
    updatedAt: now,
    deletedAt: LIVE,
    name: name.trim(),
    palette: paletteFor(name, BASE),
  });
}

/** Renaming keeps the palette: a board's colour should not jump under the user. */
export function renameBoard(board: Board, name: string, now: number): Board {
  return Board.parse({
    ...board,
    name: name.trim(),
    updatedAt: Math.max(now, board.updatedAt + 1),
  });
}
