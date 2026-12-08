// Search query parser and FTS5 expression builder.
//
// Two-phase pipeline consumed by the search route:
//
//   1. parseSearchQuery splits raw user input into positive and
//      negative term lists, honouring the leading `-` exclusion
//      convention.
//   2. buildFtsExpression converts those term lists into a
//      syntactically valid FTS5 MATCH expression, or returns null
//      when the query is uninteresting for FTS (no alnum tokens
//      survived parsing, the single remaining term is too short to
//      prefix-match meaningfully, an unknown mode was requested).
//      A null return tells the route's `combo` algorithm to fall
//      back to LIKE for that category, and tells `fts5` strict
//      mode to return an empty result for that category.
//
// Not supported on purpose (test file documents each):
//   - Quoted phrases (`"foo bar"`). Tokens split on whitespace.
//   - Wildcards in user input. We always append our own trailing `*`.
//   - Field selectors in user input (`title:foo`). The route picks
//     the column; the user types content.
//
// Non-Latin scripts: FTS5's unicode61 tokenizer folds case in every
// script, so a Cyrillic or Greek word belongs on the FTS path (SQLite's
// LIKE folds ASCII only — `кино` never found `Кино` there). What
// unicode61 can't do is handled here and in the route:
//   - Scripts written without spaces (Han, kana, Thai, …) index a whole
//     run as ONE token, so FTS could only match its start. Those tokens
//     stay off the FTS path; the substring search finds them anywhere.
//   - remove_diacritics strips Latin marks only. ftsTermVariants spells
//     out the ё/е and Greek-accent variants a word can take.
//   - The substring path's case folding: buildFoldedGlob.

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const UNSPACED_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

function isFtsToken(t) {
  return WORD_CHAR_RE.test(t) && !UNSPACED_SCRIPT_RE.test(t);
}

/**
 * Split raw user input into { positive, negative } term arrays.
 *
 * Tokens without a letter or digit (in any script) are dropped — the
 * FTS5 unicode61 tokenizer would strip them to empty, which then
 * triggers a `fts5: syntax error` at prepare time. We filter at
 * the JS layer so the route never builds a malformed expression.
 * Tokens in a script written without spaces are dropped too (see the
 * header): a query of nothing else parses empty, which sends it to the
 * substring search.
 *
 * A leading `-` flips a token to the negative list, provided the
 * remainder is still a usable token (so `--` and `-` alone are
 * correctly dropped, not treated as empty negatives).
 *
 * Returns empty arrays — never null — so callers can destructure
 * without guards.
 */
export function parseSearchQuery(raw) {
  const positive = [];
  const negative = [];
  if (raw == null) return { positive, negative };

  const parts = String(raw).trim().split(/\s+/);
  for (const t of parts) {
    if (!t) continue;
    if (!isFtsToken(t)) continue;
    if (t.startsWith('-') && t.length > 1) {
      const neg = t.slice(1);
      if (isFtsToken(neg)) negative.push(neg);
    } else {
      positive.push(t);
    }
  }

  return { positive, negative };
}

// Letters search treats as one, the bare lowercase letter first: ё/е,
// each Greek vowel with its accented forms, and the two sigmas.
const FOLD_GROUPS = ['еЕёЁ', 'αΑάΆ', 'εΕέΈ', 'ηΗήΉ', 'ιΙίΊϊΪΐ', 'οΟόΌ', 'υΥύΎϋΫΰ', 'ωΩώΏ', 'σΣς'];
const FOLD_GROUP_OF = new Map();
for (const g of FOLD_GROUPS) for (const c of g) FOLD_GROUP_OF.set(c, g);

// A bare Greek vowel → the same vowel carrying the tonos.
const GREEK_TONOS = new Map([
  ['α', 'ά'], ['ε', 'έ'], ['η', 'ή'], ['ι', 'ί'], ['ο', 'ό'], ['υ', 'ύ'], ['ω', 'ώ'],
]);

// An accented Greek vowel → its bare form; any other character as is.
function greekBare(ch) {
  const g = FOLD_GROUP_OF.get(ch);
  return g && GREEK_TONOS.has(g[0]) ? g[0] : ch;
}

// Past this many е (or Greek vowels) a word only gets its bare
// spelling, not one variant per position. Greek sets the number: its
// words are vowel-heavy ("παπακωνσταντίνου" has seven), and each variant
// is one more prefix lookup, so a dozen is still cheap.
const MAX_VARIANT_POSITIONS = 12;

/**
 * The spellings one search term can take in the index, lowercased,
 * the term itself first. unicode61 folds case but not ё or Greek
 * accents, and both are routinely left out of tags and typing alike:
 *   - Russian ё: a word carries at most one, so the е-spelling plus
 *     one ё at each е covers every real spelling ("елка" → ёлка).
 *   - Greek tonos: monotonic Greek puts at most one accent on a word,
 *     so the bare spelling plus the tonos on each vowel does the same
 *     ("ωραια" → ωραία).
 * A term with no such letters comes back alone and as typed.
 */
export function ftsTermVariants(term) {
  // NFC first: a decomposed ё or ά (letter + combining mark) is the
  // same letter, and the tables hold the composed forms.
  const lower = String(term).normalize('NFC').toLowerCase();
  const out = new Set([lower]);

  if (/[её]/.test(lower)) {
    const bare = lower.replace(/ё/g, 'е');
    out.add(bare);
    const positions = [...bare.matchAll(/е/g)].map(m => m.index);
    if (positions.length <= MAX_VARIANT_POSITIONS) {
      for (const i of positions) out.add(bare.slice(0, i) + 'ё' + bare.slice(i + 1));
    }
  }

  const bare = [...lower].map(greekBare);
  const vowels = bare.flatMap((c, i) => (GREEK_TONOS.has(c) ? [i] : []));
  if (vowels.length > 0) {
    out.add(bare.join(''));
    if (vowels.length <= MAX_VARIANT_POSITIONS) {
      for (const i of vowels) out.add(bare.with(i, GREEK_TONOS.get(bare[i])).join(''));
    }
  }

  return out.size === 1 ? [String(term)] : [...out];
}

function foldClassMembers(ch) {
  if (FOLD_GROUP_OF.has(ch)) return [...FOLD_GROUP_OF.get(ch)];
  // A case mapping that expands ('ß' → 'SS') can't sit in a class.
  return [...new Set([ch, ch.toLowerCase(), ch.toUpperCase()])].filter(c => [...c].length === 1);
}

/**
 * A GLOB pattern matching `raw` as a substring with case (and ё/е,
 * Greek accents) folded, or null when LIKE already does the job — an
 * all-ASCII query (LIKE folds ASCII case) or one whose non-ASCII
 * letters have no case (CJK, Arabic). SQLite's LIKE folds ASCII only
 * and a custom SQL function isn't available on every runtime we ship
 * (node:sqlite < 22.13, bun:sqlite), so the folding is spelled out as
 * one character class per letter: "кино" → "*[кК][иИ][нН][оО]*".
 */
export function buildFoldedGlob(raw) {
  let folds = false;
  let out = '';
  for (const ch of String(raw)) {
    const members = foldClassMembers(ch);
    if (members.length > 1) {
      if (ch.codePointAt(0) > 0x7f) folds = true;
      out += `[${members.join('')}]`;
    } else {
      // GLOB's own metacharacters match literally inside a class.
      out += (ch === '*' || ch === '?' || ch === '[') ? `[${ch}]` : ch;
    }
  }
  return folds ? `*${out}*` : null;
}

/**
 * Escape a raw term for embedding inside an FTS5 double-quoted phrase.
 * FTS5's only string-literal escape mechanism is doubling internal
 * double-quote characters; everything else (parens, operators,
 * Unicode, punctuation) is safe inside a `"..."` phrase.
 */
export function escapeFts(term) {
  return String(term).replace(/"/g, '""');
}

/**
 * Build an FTS5 MATCH expression string, or null when the route
 * should fall back (LIKE in combo mode, empty in strict mode).
 *
 * Inputs:
 *   column   - optional FTS5 column scope. A string scopes each
 *              positive term to that one column (`{col} : "term"*`).
 *              An array scopes to a column-filter SET, matching the
 *              term in ANY listed column (`{a b c} : "term"*`) — used
 *              for cross-field song search. Negatives are always
 *              unscoped — they exclude rows that match the term
 *              anywhere, which is what users expect from `-word`.
 *   positive - required array of positive terms.
 *   negative - optional array of negative terms (default []).
 *   mode     - 'single' or 'all-words'. Optional; inferred from
 *              positive.length when omitted (1 → 'single',
 *              2+ → 'all-words'). Unknown values return null —
 *              the route doesn't get to silently fall through on
 *              a typo.
 *
 * Returns null when:
 *   - positive is missing / not an array / empty
 *   - exactly one positive token is shorter than 2 chars (FTS5
 *     prefix matching on a single char is noise; LIKE is fine)
 *   - mode is given but isn't one of the supported values
 *
 * Single-char terms inside a multi-word query are kept — a query
 * like "a foo bar" still carries useful signal in the longer
 * tokens, so we don't punish the user for the noise word.
 */
export function buildFtsExpression({ column, positive, negative, mode } = {}) {
  if (!Array.isArray(positive) || positive.length === 0) return null;
  if (positive.length === 1 && positive[0].length < 2) return null;

  const resolvedMode = mode || (positive.length === 1 ? 'single' : 'all-words');
  if (resolvedMode !== 'single' && resolvedMode !== 'all-words') return null;

  const NEG = Array.isArray(negative) ? negative : [];

  // A string scopes to one column; a (non-empty) array scopes to an
  // FTS5 column-filter set {a b c}, matching the term in ANY of them.
  const colSet = Array.isArray(column) ? column.join(' ') : column;
  // A term with several spellings (ftsTermVariants) matches any of them.
  const phrase = (term, suffix) => {
    const v = ftsTermVariants(term).map(x => `"${escapeFts(x)}"${suffix}`);
    return v.length === 1 ? v[0] : `(${v.join(' OR ')})`;
  };
  const scoped = (term) =>
    colSet ? `{${colSet}} : ${phrase(term, '*')}` : phrase(term, '*');

  let expr;
  if (resolvedMode === 'single') {
    // Even if the caller asked for 'single' with multiple positives,
    // respect their explicit choice and use only the first term —
    // matches "do what I said, not what I meant" for an internal API.
    expr = scoped(positive[0]);
  } else {
    expr = positive.map(scoped).join(' AND ');
  }

  for (const n of NEG) {
    expr += ` NOT ${phrase(n, '')}`;
  }

  return expr;
}
