import { describe, expect, it } from 'vitest';
import {
  RUNG_ORDER,
  codepointList,
  foldLadder,
  foldThrough,
  isRungName,
  rungIndex,
  type FoldOptions,
} from '../src/index.js';

const LOWER: FoldOptions = { caseFold: 'lower' };
const UPPER: FoldOptions = { caseFold: 'upper' };

// Written as escapes on purpose. Half of these are invisible in an editor, and
// a test fixture nobody can see is a test fixture nobody can review.
const ZWSP = '\u200B';
const BOM = '\uFEFF';
const SOFT_HYPHEN = '\u00AD';
const RLO = '\u202E';
const NBSP = '\u00A0';
const IDEOGRAPHIC_SPACE = '\u3000';
const EN_DASH = '\u2013';
const MINUS_SIGN = '\u2212';

describe('ladder shape', () => {
  it('starts at exact and ends at separators', () => {
    expect(RUNG_ORDER[0]).toBe('exact');
    expect(RUNG_ORDER[RUNG_ORDER.length - 1]).toBe('separators');
  });

  it('strips invisible formatting before trimming, so a trailing zero width space cannot block trim', () => {
    expect(rungIndex('strip-format')).toBeLessThan(rungIndex('trim'));
    expect(foldThrough(`draft ${ZWSP}`, 'trim', LOWER).value).toBe('draft');
  });

  it('recognises rung names and rejects anything else', () => {
    expect(isRungName('nfkc')).toBe(true);
    expect(isRungName('NFKC')).toBe(false);
    expect(isRungName(4)).toBe(false);
    expect(isRungName(undefined)).toBe(false);
  });

  it('is cumulative: every rung is the previous value with one more transform', () => {
    const steps = foldLadder(`  "Draft ${ZWSP}Mode"  `, 'separators', LOWER);
    expect(steps).toHaveLength(RUNG_ORDER.length);
    for (let i = 1; i < steps.length; i += 1) {
      const previous = steps[i - 1]!;
      const current = steps[i]!;
      // Once two strings agree at a rung they agree at every rung above it.
      // That is the property the resolver leans on when it stops searching at
      // the first ambiguous bucket.
      expect(foldThrough(previous.value, current.rung, LOWER).value).toBe(current.value);
    }
  });

  it('records a substitution chain whose after text is the next before text', () => {
    const step = foldThrough(`  "IN ${ZWSP}Progress"  `, 'separators', LOWER);
    expect(step.substitutions.length).toBeGreaterThan(2);
    for (let i = 1; i < step.substitutions.length; i += 1) {
      expect(step.substitutions[i]!.before).toBe(step.substitutions[i - 1]!.after);
    }
    expect(step.value).toBe('inprogress');
  });

  it('records nothing when the text survives the whole ladder unchanged', () => {
    const step = foldThrough('inprogress', 'separators', LOWER);
    expect(step.substitutions).toHaveLength(0);
  });
});

describe('codepointList', () => {
  it('names invisible characters that before and after text cannot show', () => {
    expect(codepointList(ZWSP)).toBe('U+200B');
    expect(codepointList('a' + BOM)).toBe('U+0061 U+FEFF');
  });

  it('says so when there is nothing to show', () => {
    expect(codepointList('')).toBe('(empty)');
  });

  it('handles astral characters as single codepoints', () => {
    expect(codepointList('\u{1F600}')).toBe('U+1F600');
  });
});

describe('strip-format rung', () => {
  it('removes a zero width space and reports its codepoint', () => {
    const step = foldThrough(`dra${ZWSP}ft`, 'strip-format', LOWER);
    expect(step.value).toBe('draft');
    expect(step.substitutions[0]!.note).toContain('U+200B');
  });

  it('removes a soft hyphen', () => {
    expect(foldThrough(`dra${SOFT_HYPHEN}ft`, 'strip-format', LOWER).value).toBe('draft');
  });

  it('removes a right to left override', () => {
    expect(foldThrough(`${RLO}draft`, 'strip-format', LOWER).value).toBe('draft');
  });

  it('leaves a non breaking space alone, because that is whitespace and not formatting', () => {
    expect(foldThrough(`a${NBSP}b`, 'strip-format', LOWER).value).toBe(`a${NBSP}b`);
  });
});

describe('trim rung', () => {
  it('reports the codepoints it removed', () => {
    const step = foldThrough('  draft\n', 'trim', LOWER);
    expect(step.value).toBe('draft');
    expect(step.substitutions[0]!.note).toContain('U+0020');
    expect(step.substitutions[0]!.note).toContain('U+000A');
  });

  it('trims the ideographic space and the non breaking space', () => {
    expect(foldThrough(`${IDEOGRAPHIC_SPACE}${NBSP}draft`, 'trim', LOWER).value).toBe('draft');
  });

  it('turns an all whitespace input into the empty string', () => {
    expect(foldThrough('   ', 'trim', LOWER).value).toBe('');
  });
});

describe('unquote rung', () => {
  it('removes straight quotes', () => {
    expect(foldThrough('"draft"', 'unquote', LOWER).value).toBe('draft');
  });

  it('removes curly quotes, guillemets, and corner brackets', () => {
    expect(foldThrough('“draft”', 'unquote', LOWER).value).toBe('draft');
    expect(foldThrough('«draft»', 'unquote', LOWER).value).toBe('draft');
    expect(foldThrough('「draft」', 'unquote', LOWER).value).toBe('draft');
  });

  it('removes backticks, which models reach for constantly', () => {
    expect(foldThrough('`draft`', 'unquote', LOWER).value).toBe('draft');
  });

  it('leaves an unmatched quote in place rather than guessing at intent', () => {
    expect(foldThrough('"draft', 'unquote', LOWER).value).toBe('"draft');
    expect(foldThrough('draft"', 'unquote', LOWER).value).toBe('draft"');
  });

  it('is idempotent on doubly quoted text, which a single pass would not be', () => {
    const once = foldThrough('""draft""', 'unquote', LOWER);
    expect(once.value).toBe('draft');
    expect(foldThrough(once.value, 'unquote', LOWER).value).toBe('draft');
  });
});

describe('nfc and nfkc rungs', () => {
  it('recomposes a decomposed accent at nfc', () => {
    const decomposed = 'cafe\u0301';
    const composed = 'caf\u00E9';
    expect(decomposed).not.toBe(composed);
    expect(foldThrough(decomposed, 'nfc', LOWER).value).toBe(composed);
  });

  it('folds a circled digit onto a plain digit at nfkc', () => {
    expect(foldThrough('①', 'nfkc', LOWER).value).toBe('1');
  });

  it('folds full width letters onto ASCII at nfkc', () => {
    expect(foldThrough('ＵＳ', 'nfkc', LOWER).value).toBe('US');
  });

  it('folds the squared kilobyte abbreviation onto KB at nfkc', () => {
    expect(foldThrough('㎅', 'nfkc', LOWER).value).toBe('KB');
  });

  it('folds a roman numeral onto its letters at nfkc', () => {
    expect(foldThrough('Ⅸ', 'nfkc', LOWER).value).toBe('IX');
  });

  it('folds the fi ligature into two letters at nfkc', () => {
    expect(foldThrough('ﬁ', 'nfkc', LOWER).value).toBe('fi');
  });

  it('leaves a circled digit alone below the nfkc rung', () => {
    expect(foldThrough('①', 'nfc', LOWER).value).toBe('①');
  });

  it('explains an nfkc rewrite in the substitution note', () => {
    const step = foldThrough('①', 'nfkc', LOWER);
    expect(step.substitutions.at(-1)!.rung).toBe('nfkc');
    expect(step.substitutions.at(-1)!.note).toContain('lossy on purpose');
  });
});

describe('case rung', () => {
  it('is locale invariant, so the capital I never becomes a dotless i', () => {
    // toLocaleLowerCase("tr") gives U+0131 here, which would make the folded
    // key depend on the machine the process happens to be running on.
    expect(foldThrough('ID', 'case', LOWER).value).toBe('id');
    expect(codepointList(foldThrough('ID', 'case', LOWER).value)).toBe('U+0069 U+0064');
  });

  it('leaves the Turkish dotless i as itself, so it stays distinct from ASCII i', () => {
    expect(foldThrough('ıd', 'case', LOWER).value).toBe('ıd');
    expect(foldThrough('ID', 'case', LOWER).value).not.toBe(
      foldThrough('ıd', 'case', LOWER).value,
    );
  });

  it('turns the dotted capital I into a letter plus a combining mark, which never reaches ASCII i', () => {
    const folded = foldThrough('İD', 'case', LOWER).value;
    expect(codepointList(folded)).toBe('U+0069 U+0307 U+0064');
    expect(folded).not.toBe('id');
  });

  it('collapses the sharp s and ss only when folding upward', () => {
    expect(foldThrough('ß', 'case', LOWER).value).toBe('ß');
    expect(foldThrough('ß', 'case', UPPER).value).toBe('SS');
    expect(foldThrough('ss', 'case', UPPER).value).toBe('SS');
  });

  it('is stable downward and unstable upward on a Greek letter with dialytika and tonos', () => {
    const lower = foldThrough('ΐ', 'case', LOWER).value;
    expect(foldThrough(lower, 'case', LOWER).value).toBe(lower);

    const upper = foldThrough('ΐ', 'case', UPPER).value;
    expect(foldThrough(upper, 'case', UPPER).value).not.toBe(upper);
  });
});

describe('separators rung', () => {
  it('removes underscores, spaces, dots, slashes, colons, and hyphens', () => {
    for (const spelling of [
      'in_progress',
      'in progress',
      'in-progress',
      'in.progress',
      'in/progress',
      'in:progress',
    ]) {
      expect(foldThrough(spelling, 'separators', LOWER).value).toBe('inprogress');
    }
  });

  it('removes Unicode dashes and the minus sign, not just the ASCII hyphen', () => {
    expect(foldThrough(`in${EN_DASH}progress`, 'separators', LOWER).value).toBe('inprogress');
    expect(foldThrough(`in${MINUS_SIGN}progress`, 'separators', LOWER).value).toBe('inprogress');
  });

  it('can empty a string made only of separators', () => {
    expect(foldThrough('---', 'separators', LOWER).value).toBe('');
  });
});
