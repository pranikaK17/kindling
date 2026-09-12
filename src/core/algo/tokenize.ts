/**
 * The tokenizer for library search (§7.5). The PRD does not specify one; these
 * are the choices, each made so a query finds what the user typed on save.
 *
 *  - Case-folded, and accents stripped from Latin, Greek and Cyrillic letters,
 *    so "Café" finds "cafe" (Lucene's ASCIIFoldingFilter, generalised). Marks
 *    on other scripts are kept: a Devanagari vowel sign is part of the word,
 *    and stripping it would merge different words.
 *  - A word is a letter or digit followed by letters, marks and digits — so a
 *    word in an abugida is not cut at every vowel sign.
 *  - An English possessive is dropped and an apostrophe inside a word is
 *    removed: "octopus's" → "octopus", "don't" → "dont", on both sides.
 *  - No stemming. An English stemmer mangles every other language, and the
 *    prefix match on the last query term (search.ts) covers what users type
 *    most — "cach" finds "caching".
 *  - No stop words. BM25's IDF already discounts a word found everywhere.
 *
 * Known limit: scripts written without spaces (Chinese, Japanese, Thai) come
 * out as one token per run, so only a whole run matches.
 */

/** Longer tokens are truncated: a pasted hash or blob of base64 is not a word. */
export const MAX_TOKEN_LENGTH = 40;

const FOLDED_MARKS = /([\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{M}+/gu;
const POSSESSIVE = /['’]s(?![\p{L}\p{M}\p{N}])/gu;
const INNER_APOSTROPHE = /(?<=[\p{L}\p{M}\p{N}])['’](?=[\p{L}\p{N}])/gu;
const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;

export function tokenize(text: string): string[] {
  if (text.length === 0) return [];
  const folded = text
    .normalize('NFKD')
    .replace(FOLDED_MARKS, '$1')
    // Recompose what was not folded, so Hangul and Indic words stay whole.
    .normalize('NFC')
    .toLowerCase()
    .replace(POSSESSIVE, '')
    .replace(INNER_APOSTROPHE, '');
  const tokens: string[] = [];
  for (const [word] of folded.matchAll(WORD)) {
    tokens.push(word.length > MAX_TOKEN_LENGTH ? truncate(word) : word);
  }
  return tokens;
}

/** By code point, so an astral letter is never cut in half. */
function truncate(word: string): string {
  const points = Array.from(word);
  return points.length > MAX_TOKEN_LENGTH ? points.slice(0, MAX_TOKEN_LENGTH).join('') : word;
}
