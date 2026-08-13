/**
 * The normalization ladder.
 *
 * A ladder is a fixed sequence of transforms applied cumulatively, so that
 * rung N is rung N minus 1 with one more transform on top of it. That
 * property is not decoration. It is what makes the whole module provable:
 *
 *   fold(N+1)(x) = t(N+1)( fold(N)(x) )
 *
 * so if two members already agree at rung N they agree at every rung above
 * it. Collisions are therefore monotone, which means a lookup that lands in
 * an ambiguous bucket can stop immediately. No amount of extra folding will
 * ever pull those two members apart again, so continuing up the ladder can
 * only produce a guess dressed up as a match.
 *
 * The rungs are ordered from cheapest and safest to most destructive. Order
 * matters because the resolver walks up and stops at the first rung that
 * gives an unambiguous answer, so a member that matches exactly always wins
 * over a member that only matches after case folding.
 *
 * Invisible formatting characters come off first, before trimming and before
 * unquoting, because a zero width space sitting at the end of a string stops
 * trim dead and a byte order mark in front of a quotation mark hides the quote
 * pair from the rung that would have removed it. Running that rung later means
 * an earlier rung can suddenly bite on text it already declined, which makes
 * the ladder disagree with itself about where a member's key lives.
 */

export const RUNG_ORDER = [
  'exact',
  'strip-format',
  'trim',
  'unquote',
  'nfc',
  'nfkc',
  'case',
  'separators',
] as const;

export type RungName = (typeof RUNG_ORDER)[number];

/**
 * Which direction case folding runs.
 *
 * Lower is the default and upper is offered mainly so the difference can be
 * measured. They are not mirror images: uppercasing maps the German sharp s
 * to a two letter sequence, so an enum holding both "ss" and the sharp s is
 * injective under lowercase folding and collides under uppercase folding.
 * Uppercasing is also not stable on some Greek letters, which the ladder
 * proof rejects outright. See prove.ts.
 */
export type CaseFold = 'lower' | 'upper';

export interface FoldOptions {
  readonly caseFold: CaseFold;
}

/** One recorded edit: what a rung did to the text, and why that matters. */
export interface Substitution {
  readonly rung: RungName;
  readonly before: string;
  readonly after: string;
  /** A full sentence, safe to put straight into a log or an audit trail. */
  readonly note: string;
}

/** The cumulative state of the text after one rung has been applied. */
export interface FoldStep {
  readonly rung: RungName;
  readonly value: string;
  /** Every substitution from rung 1 up to and including this one. */
  readonly substitutions: readonly Substitution[];
}

interface RungResult {
  readonly value: string;
  readonly note?: string;
}

export function rungIndex(rung: RungName): number {
  return RUNG_ORDER.indexOf(rung);
}

export function isRungName(value: unknown): value is RungName {
  return typeof value === 'string' && (RUNG_ORDER as readonly string[]).includes(value);
}

/**
 * Render text as a codepoint list.
 *
 * Half the characters this module deals with are invisible, so a log line
 * that prints only before and after shows two identical looking strings and
 * teaches the reader nothing. The codepoints are the evidence.
 */
export function codepointList(text: string): string {
  const points = [...text].map(
    (ch) => 'U+' + (ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0'),
  );
  return points.length === 0 ? '(empty)' : points.join(' ');
}

/**
 * Unicode format characters: zero width spaces and joiners, the soft hyphen,
 * the byte order mark, and the bidirectional overrides. Models emit these
 * constantly, mostly copied out of whatever document they were reading, and
 * a human reviewing the output cannot see any of them.
 */
const FORMAT_CHARACTERS = /\p{Cf}/gu;

/** Whitespace, underscore, dot, slash, colon, every dash, and the minus sign. */
const SEPARATORS = /[\s_./\\:−\p{Pd}]/gu;

/**
 * Quote pairs a model wraps around an answer when it thinks it is quoting.
 * Only a matched pair counts, so a member whose own spelling carries a quote
 * on one side is not silently rewritten into something else.
 */
const QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['“', '”'],
  ['‘', '’'],
  ['„', '“'],
  ['«', '»'],
  ['‹', '›'],
  ['「', '」'],
];

function applyTrim(text: string): RungResult {
  const value = text.trim();
  if (value === text) return { value };
  const removed =
    value === ''
      ? text
      : text.slice(0, text.length - text.trimStart().length) + text.slice(text.trimEnd().length);
  return {
    value,
    note: `Removed surrounding whitespace (${codepointList(removed)}). Model output arrives indented, newline terminated, or padded by a chat template, and none of that is part of the answer.`,
  };
}

function applyUnquote(text: string): RungResult {
  // Strip repeatedly rather than once. A single pass is not idempotent: given
  // a doubly quoted answer it returns a still quoted string, so folding the
  // rung's own output would produce a third value. A rung whose output is not
  // a fixed point cannot be used as a lookup key, because an input arriving
  // already folded keys differently than the member did.
  let value = text;
  let outermost: readonly [string, string] | undefined;
  let layers = 0;

  for (;;) {
    if (value.length < 2) break;
    const first = value[0];
    const last = value[value.length - 1];
    if (first === undefined || last === undefined) break;
    const pair = QUOTE_PAIRS.find(([open, close]) => open === first && close === last);
    if (pair === undefined) break;
    outermost ??= pair;
    value = value.slice(1, -1).trim();
    layers += 1;
  }

  if (outermost === undefined) return { value: text };
  return {
    value,
    note: `Removed ${layers} surrounding ${outermost[0]}${outermost[1]} quote layer(s). A model asked for one enum member often answers with the member in quotes, and the quotes are punctuation about the answer rather than part of it. Only a matched pair is removed, so a member carrying a quote on one side only is left alone.`,
  };
}

function applyStripFormat(text: string): RungResult {
  const value = text.replace(FORMAT_CHARACTERS, '');
  if (value === text) return { value: text };
  const removed = [...text].filter((ch) => ch.replace(FORMAT_CHARACTERS, '') === '').join('');
  return {
    value,
    note: `Removed ${[...removed].length} invisible formatting character(s) (${codepointList(removed)}). These have no width, nobody types them on purpose, and they make two strings that look identical on screen compare as different.`,
  };
}

function applyNfc(text: string): RungResult {
  const value = text.normalize('NFC');
  if (value === text) return { value };
  return {
    value,
    note: `Recomposed to Unicode NFC, merging base letters and combining marks into precomposed characters. The text went from ${codepointList(text)} to ${codepointList(value)}, which looked identical the whole time.`,
  };
}

function applyNfkc(text: string): RungResult {
  const value = text.normalize('NFKC');
  if (value === text) return { value };
  return {
    value,
    note: `Applied Unicode NFKC compatibility folding, rewriting "${text}" as "${value}". NFKC is lossy on purpose: it flattens circled digits, full width letters, ligatures, and squared abbreviations into plain ASCII, so distinct characters become the same character.`,
  };
}

function applyCase(text: string, options: FoldOptions): RungResult {
  // Deliberately toLowerCase and not toLocaleLowerCase. Under a Turkish locale
  // the capital I maps to a dotless i, so the member "ID" would fold to a key
  // that ASCII "id" never produces, and the same code would resolve differently
  // depending on the host locale. A lookup table whose contents depend on the
  // machine it was built on is not a lookup table.
  const value = options.caseFold === 'upper' ? text.toUpperCase() : text.toLowerCase();
  if (value === text) return { value };
  return {
    value,
    note: `Folded case ${options.caseFold === 'upper' ? 'upward' : 'downward'} using the locale invariant mapping, rewriting "${text}" as "${value}". Case folding does not round trip, so the original spelling is kept and only the lookup key is folded.`,
  };
}

function applySeparators(text: string): RungResult {
  const value = text.replace(SEPARATORS, '');
  if (value === text) return { value };
  return {
    value,
    note: `Removed spaces, underscores, dots, slashes, colons, and dashes, rewriting "${text}" as "${value}". This is the most destructive rung on the ladder because it makes IN_PROGRESS, in progress, and in-progress into one key.`,
  };
}

function applyRung(rung: RungName, text: string, options: FoldOptions): RungResult {
  switch (rung) {
    case 'exact':
      return { value: text };
    case 'trim':
      return applyTrim(text);
    case 'unquote':
      return applyUnquote(text);
    case 'strip-format':
      return applyStripFormat(text);
    case 'nfc':
      return applyNfc(text);
    case 'nfkc':
      return applyNfkc(text);
    case 'case':
      return applyCase(text, options);
    case 'separators':
      return applySeparators(text);
  }
}

/**
 * Fold `input` one rung at a time, keeping every intermediate value.
 *
 * The resolver needs all of them, not just the final one, because it matches
 * at the lowest rung that works. Returning the whole ladder in one pass also
 * means the substitution log is a byproduct of the lookup rather than a
 * reconstruction of it, so the log cannot drift from what actually happened.
 */
export function foldLadder(input: string, upTo: RungName, options: FoldOptions): FoldStep[] {
  const limit = rungIndex(upTo);
  const steps: FoldStep[] = [{ rung: 'exact', value: input, substitutions: [] }];
  let current = input;
  let substitutions: readonly Substitution[] = [];

  for (let index = 1; index <= limit; index += 1) {
    const rung = RUNG_ORDER[index];
    if (rung === undefined) break;
    const before = current;
    const result = applyRung(rung, before, options);
    current = result.value;
    if (result.note !== undefined) {
      substitutions = [...substitutions, { rung, before, after: current, note: result.note }];
    }
    steps.push({ rung, value: current, substitutions });
  }

  return steps;
}

/** The final rung only. Exported so callers can reproduce a key by hand. */
export function foldThrough(input: string, upTo: RungName, options: FoldOptions): FoldStep {
  const steps = foldLadder(input, upTo, options);
  const last = steps[steps.length - 1];
  // foldLadder always seeds the exact rung, so this is never empty.
  return last ?? { rung: 'exact', value: input, substitutions: [] };
}
