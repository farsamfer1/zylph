/**
 * Pure text helpers for folding, sort keys and FTS5 query building.
 *
 * Lives in `db/` (not `library/tags.ts`) because both the scanner (write side) and the
 * query builder (read side) need the exact same fold function and `db/` must not depend
 * on `library/`. `library/tags.ts` re-exports these for the scanner's convenience.
 *
 * No I/O, no Node APIs: unit-tested without a database.
 */

/** Characters NFKD does not decompose but which users expect to fold to ASCII. */
const EXTRA_FOLDS: Readonly<Record<string, string>> = {
  ø: "o",
  Ø: "o",
  æ: "ae",
  Æ: "ae",
  œ: "oe",
  Œ: "oe",
  ß: "ss",
  đ: "d",
  Đ: "d",
  ð: "d",
  Ð: "d",
  ł: "l",
  Ł: "l",
  þ: "th",
  Þ: "th",
  ı: "i",
  İ: "i",
};

/**
 * Latin combining-diacritic blocks only. Deliberately NOT `\p{M}`: NFKD decomposes Arabic
 * letters (e.g. alef-with-hamza) into base+mark and stripping those would make RTL search
 * keys differ from the FTS tokens of the raw title. Hebrew/Arabic marks stay intact.
 */
const COMBINING_MARK = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]+/gu;
const WHITESPACE = /\s+/g;
const TOKEN_SEPARATOR = /[^\p{L}\p{N}_]+/u;

/**
 * Fold key: NFKD, strip combining marks (diacritics), lowercase, collapse whitespace.
 * This is the only function that may produce `*_folded` / `sort_*` columns.
 */
export function foldText(input: string): string {
  if (input.length === 0) return "";
  const decomposed = input.normalize("NFKD").replace(COMBINING_MARK, "");
  let folded = "";
  for (const char of decomposed) {
    const extra = EXTRA_FOLDS[char];
    folded += extra ?? char;
  }
  // NFC re-composes marks we deliberately kept (Arabic/Hebrew): the stored title is
  // normalised the same way users type it, so RTL prefix search still matches.
  return folded.toLowerCase().replace(WHITESPACE, " ").trim().normalize("NFC");
}

const LEADING_ARTICLES = ["the ", "a ", "an "];

/** Sort key: fold with one leading article removed ("The Beatles" -> "beatles"). */
export function sortTitle(input: string): string {
  const folded = foldText(input);
  for (const article of LEADING_ARTICLES) {
    if (folded.startsWith(article) && folded.length > article.length) {
      return folded.slice(article.length);
    }
  }
  return folded;
}

/** Max tokens taken from a search string; bounds FTS cost on pasted walls of text. */
const MAX_TOKENS = 16;

/**
 * Splits a user search string into folded, FTS-safe tokens.
 * Everything that is not a letter/number/underscore is a separator, so FTS5 operators
 * (`AND`, `NOT`, `NEAR`, `:`, `^`, `-`, `*`, quotes) can never reach the query as syntax.
 */
export function tokenizeSearchText(text: string): string[] {
  const folded = foldText(text);
  if (folded.length === 0) return [];
  const tokens: string[] = [];
  for (const token of folded.split(TOKEN_SEPARATOR)) {
    if (token.length > 0) tokens.push(token);
    if (tokens.length >= MAX_TOKENS) break;
  }
  return tokens;
}

/**
 * Builds an FTS5 MATCH expression: every token quoted (so reserved words stay literal) and
 * the last token a prefix (`"gla"*`) for as-you-type search.
 * Returns null when the input has no searchable token.
 */
export function buildFtsQuery(text: string): string | null {
  const tokens = tokenizeSearchText(text);
  if (tokens.length === 0) return null;
  const quoted = tokens.map((token, index) =>
    index === tokens.length - 1 ? `"${token}"*` : `"${token}"`,
  );
  return quoted.join(" ");
}

/** Prefix range bounds for indexed `*_folded` columns: `[q, q + U+10FFFF)`. */
export function foldedPrefixBounds(folded: string): { lower: string; upper: string } {
  return { lower: folded, upper: `${folded}\u{10FFFF}` };
}

/** bm25 column weights for (title, artist_name, album_title, album_artist_name). */
export const FTS_WEIGHTS = [10.0, 4.0, 2.0, 1.5] as const;

/** Maximum rows returned by one search page. */
export const SEARCH_TRACK_LIMIT_MAX = 200;
export const SEARCH_TRACK_LIMIT_DEFAULT = 50;
export const SEARCH_GROUP_LIMIT = 8;
