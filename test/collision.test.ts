import { describe, expect, it } from 'vitest';
import { EnumFoldError, buildResolver, proveLadder, rungIndex } from '../src/index.js';

/**
 * The implementation this module exists to replace. Every test in this file
 * that compares against `naive` is a test the one liner fails.
 */
function naive(members: readonly string[]): (input: string) => string | undefined {
  const table: Record<string, string> = {};
  for (const member of members) table[member.trim().toLowerCase()] = member;
  return (input: string) => table[input.trim().toLowerCase()];
}

function naiveUnicode(members: readonly string[]): (input: string) => string | undefined {
  const fold = (text: string) => text.trim().normalize('NFKC').toLowerCase();
  const table: Record<string, string> = {};
  for (const member of members) table[fold(member)] = member;
  return (input: string) => table[fold(input)];
}

describe('an enum holding two members that differ only by case', () => {
  const MEMBERS = ['US', 'us'] as const;

  it('answers the exact spelling with the exact member, which the naive table cannot', () => {
    const resolver = buildResolver([...MEMBERS]);
    expect(resolver.resolve('US')).toMatchObject({ ok: true, member: 'US', rung: 'exact' });
    expect(resolver.resolve('us')).toMatchObject({ ok: true, member: 'us', rung: 'exact' });

    // The naive table keeps whichever member was declared last and hands it
    // back for both inputs. No error is raised, because "us" is a real member
    // that any schema over this enum accepts.
    const lookup = naive(MEMBERS);
    expect(lookup('US')).toBe('us');
    expect(lookup('us')).toBe('us');
    expect(lookup('US')).toBe(lookup('us'));
  });

  it('refuses a spelling that only matches after case folding', () => {
    const resolver = buildResolver([...MEMBERS]);
    const result = resolver.resolve('Us');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('ambiguous');
    if (result.reason !== 'ambiguous') return;
    expect(result.rung).toBe('case');
    expect(result.key).toBe('us');
    expect([...result.candidates].sort()).toEqual(['US', 'us']);
  });

  it('says in the refusal what went wrong, why it matters, and what to do', () => {
    const resolver = buildResolver([...MEMBERS]);
    const result = resolver.resolve('Us');
    if (result.ok) throw new Error('expected a refusal');
    expect(result.message).toContain('"Us"');
    expect(result.message).toContain('"US"');
    expect(result.message).toContain('coin flip');
    expect(result.message).toContain('alias');
  });

  it('reports the collision at build time, before any input arrives', () => {
    const resolver = buildResolver([...MEMBERS]);
    const collisions = resolver.defects.filter((defect) => defect.kind === 'collision');
    expect(collisions).toHaveLength(1);
    expect(collisions[0]!.rung).toBe('case');
    expect(collisions[0]!.message).toContain('not injective');
    expect(resolver.injectiveThrough).toBe('nfkc');
  });

  it('still resolves the rungs below the collision', () => {
    const resolver = buildResolver([...MEMBERS]);
    expect(resolver.resolve('  US  ')).toMatchObject({ ok: true, member: 'US', rung: 'trim' });
    expect(resolver.resolve('"us"')).toMatchObject({ ok: true, member: 'us', rung: 'unquote' });
  });

  it('can be told to fail the build instead', () => {
    expect(() => buildResolver([...MEMBERS], { onCollision: 'throw' })).toThrowError(EnumFoldError);
    try {
      buildResolver([...MEMBERS], { onCollision: 'throw' });
    } catch (error) {
      expect((error as EnumFoldError).code).toBe('collision');
      expect((error as EnumFoldError).defects).toHaveLength(1);
    }
  });

  it('can be told to stop the ladder below the collision, leaving no ambiguous outcome', () => {
    const resolver = buildResolver([...MEMBERS], { onCollision: 'stop' });
    expect(resolver.injectiveThrough).toBe('nfkc');
    expect(resolver.resolve('US')).toMatchObject({ ok: true, member: 'US' });
    const result = resolver.resolve('Us');
    if (result.ok) throw new Error('expected a refusal');
    expect(result.reason).toBe('unknown');
  });

  it('gets the same treatment for Draft and draft', () => {
    const resolver = buildResolver(['Draft', 'draft', 'Sent']);
    expect(resolver.resolve('Draft')).toMatchObject({ ok: true, member: 'Draft' });
    expect(resolver.resolve('draft')).toMatchObject({ ok: true, member: 'draft' });
    expect(resolver.resolve('DRAFT')).toMatchObject({ ok: false, reason: 'ambiguous' });
    // The member that does not collide is untouched by the one that does.
    expect(resolver.resolve('SENT')).toMatchObject({ ok: true, member: 'Sent', rung: 'case' });
  });
});

describe('collisions are monotone up the ladder', () => {
  it('keeps two members together at every rung above the one where they first meet', () => {
    const entries = [
      { spelling: 'US', member: 'US', kind: 'member' as const },
      { spelling: 'us', member: 'us', kind: 'member' as const },
    ];
    const proof = proveLadder(entries, 'separators', { caseFold: 'lower' });
    const firstCollision = proof.defects.find((defect) => defect.kind === 'collision');
    expect(firstCollision).toBeDefined();

    for (const level of proof.levels) {
      if (rungIndex(level.rung) < rungIndex(firstCollision!.rung)) {
        for (const bucket of level.buckets.values()) expect(bucket.members).toHaveLength(1);
      } else {
        const shared = [...level.buckets.values()].find((bucket) => bucket.members.length > 1);
        expect(shared?.members.sort()).toEqual(['US', 'us']);
      }
    }
  });

  it('reports a colliding pair once, at the lowest rung where it appears', () => {
    const resolver = buildResolver(['US', 'us']);
    const collisions = resolver.defects.filter((defect) => defect.kind === 'collision');
    expect(collisions).toHaveLength(1);
  });

  it('refuses at the lowest colliding rung rather than climbing further', () => {
    const resolver = buildResolver(['IN_PROGRESS', 'in progress']);
    const result = resolver.resolve('In-Progress');
    if (result.ok) throw new Error('expected a refusal');
    expect(result.reason).toBe('ambiguous');
    if (result.reason !== 'ambiguous') return;
    expect(result.rung).toBe('separators');
  });
});

describe('NFKC folding merges members a reviewer reads as distinct', () => {
  it('keeps the circled digit and the plain digit apart at their exact spellings', () => {
    const resolver = buildResolver(['1', '①']);
    expect(resolver.resolve('1')).toMatchObject({ ok: true, member: '1', rung: 'exact' });
    expect(resolver.resolve('①')).toMatchObject({ ok: true, member: '①', rung: 'exact' });

    // The naive NFKC table folds the circled digit onto "1" and overwrites it,
    // so asking for "1" gets the circled member back.
    const lookup = naiveUnicode(['1', '①']);
    expect(lookup('1')).toBe('①');
  });

  it('reports the NFKC collision at build time', () => {
    const resolver = buildResolver(['1', '①']);
    expect(resolver.defects[0]).toMatchObject({ kind: 'collision', rung: 'nfkc', key: '1' });
    expect(resolver.injectiveThrough).toBe('nfc');
  });

  it('finds the same collision for the squared kilobyte abbreviation', () => {
    const resolver = buildResolver(['KB', '㎅']);
    expect(resolver.defects[0]).toMatchObject({ kind: 'collision', rung: 'nfkc' });
    expect(resolver.resolve('kb')).toMatchObject({ ok: false, reason: 'ambiguous' });
  });

  it('finds the same collision for the fi ligature', () => {
    const resolver = buildResolver(['fi', 'ﬁ']);
    expect(resolver.defects[0]).toMatchObject({ kind: 'collision', rung: 'nfkc' });
  });

  it('finds the same collision for a decomposed and a composed accent', () => {
    const resolver = buildResolver(['cafe\u0301', 'caf\u00E9']);
    expect(resolver.defects[0]).toMatchObject({ kind: 'collision', rung: 'nfc' });
    expect(resolver.injectiveThrough).toBe('unquote');
  });

  it('uses NFKC happily when nothing collides there', () => {
    const resolver = buildResolver(['KB', 'MB']);
    expect(resolver.defects).toHaveLength(0);
    const result = resolver.resolve('㎅');
    expect(result).toMatchObject({ ok: true, member: 'KB', rung: 'nfkc' });
    if (!result.ok) return;
    expect(result.substitutions.at(-1)!.rung).toBe('nfkc');
    expect(result.exact).toBe(false);
  });

  it('accepts full width letters when the enum has no full width member', () => {
    const resolver = buildResolver(['US', 'CA']);
    expect(resolver.resolve('ＵＳ')).toMatchObject({ ok: true, member: 'US', rung: 'nfkc' });
  });

  it('accepts a roman numeral for a member spelled with letters', () => {
    const resolver = buildResolver(['IX', 'X']);
    expect(resolver.resolve('Ⅸ')).toMatchObject({ ok: true, member: 'IX' });
  });
});

describe('case folding is not a round trip', () => {
  it('keeps the Turkish dotless i distinct from ASCII i, which a Turkish locale fold would not', () => {
    const resolver = buildResolver(['ID', 'ıd']);
    expect(resolver.defects).toHaveLength(0);
    expect(resolver.resolve('ID')).toMatchObject({ ok: true, member: 'ID', rung: 'exact' });
    expect(resolver.resolve('ıd')).toMatchObject({ ok: true, member: 'ıd', rung: 'exact' });
    expect(resolver.resolve('id')).toMatchObject({ ok: true, member: 'ID', rung: 'case' });
    expect(resolver.resolve('Id')).toMatchObject({ ok: true, member: 'ID', rung: 'case' });
    // Under toLocaleLowerCase("tr") the member "ID" folds to the dotless key,
    // which is the other member, so this pair would collide on a Turkish host
    // and resolve correctly everywhere else.
    expect('ID'.toLocaleLowerCase('tr')).toBe('ıd');
  });

  it('refuses the dotted capital I rather than guessing it meant ASCII i', () => {
    const resolver = buildResolver(['ID', 'NAME']);
    const result = resolver.resolve('İD');
    if (result.ok) throw new Error('expected a refusal');
    expect(result.reason).toBe('unknown');
    if (result.reason !== 'unknown') return;
    expect(result.message).toContain('No nearest match');
  });

  it('separates the sharp s from ss when folding downward', () => {
    const resolver = buildResolver(['ss', 'ß']);
    expect(resolver.defects).toHaveLength(0);
    expect(resolver.resolve('SS')).toMatchObject({ ok: true, member: 'ss', rung: 'case' });
    expect(resolver.resolve('ß')).toMatchObject({ ok: true, member: 'ß', rung: 'exact' });
  });

  it('collapses the sharp s and ss when folding upward, and says so', () => {
    const resolver = buildResolver(['ss', 'ß'], { caseFold: 'upper' });
    expect(resolver.defects[0]).toMatchObject({ kind: 'collision', rung: 'case', key: 'SS' });
    expect(resolver.resolve('Ss')).toMatchObject({ ok: false, reason: 'ambiguous' });
  });

  it('refuses to build at all when the upward fold is not stable on a member', () => {
    // Uppercasing this Greek letter splits it into a base plus two combining
    // marks, and the next NFC pass recomposes the first two differently, so
    // folding the fold gives a third string.
    expect(() => buildResolver(['ΐ', 'x'], { caseFold: 'upper' })).toThrowError(EnumFoldError);
    try {
      buildResolver(['ΐ', 'x'], { caseFold: 'upper' });
    } catch (error) {
      expect((error as EnumFoldError).code).toBe('unstable');
      expect((error as EnumFoldError).message).toContain('caseFold');
      expect((error as EnumFoldError).message).toContain('U+0390');
    }
  });

  it('builds the same enum without complaint on the default downward fold', () => {
    const resolver = buildResolver(['ΐ', 'x']);
    expect(resolver.defects).toHaveLength(0);
    expect(resolver.resolve('ΐ')).toMatchObject({ ok: true, member: 'ΐ' });
  });
});

describe('invisible characters', () => {
  it('accepts a member spelling carrying a zero width space and records the codepoint', () => {
    const resolver = buildResolver(['draft', 'sent']);
    const result = resolver.resolve('draft\u200B');
    expect(result).toMatchObject({ ok: true, member: 'draft', rung: 'strip-format' });
    if (!result.ok) return;
    expect(result.substitutions[0]!.note).toContain('U+200B');
  });

  it('reports a collision between two members that differ only by an invisible character', () => {
    const resolver = buildResolver(['a\u200Bb', 'ab']);
    expect(resolver.defects[0]).toMatchObject({ kind: 'collision', rung: 'strip-format' });
    expect(resolver.injectiveThrough).toBe('exact');
    expect(resolver.resolve('a\u200Bb')).toMatchObject({ ok: true, member: 'a\u200Bb' });
    expect(resolver.resolve('a\uFEFFb')).toMatchObject({ ok: false, reason: 'ambiguous' });
  });

  it('names the shared key in codepoints when the collision is invisible', () => {
    const resolver = buildResolver(['a\u200Bb', 'ab']);
    expect(resolver.defects[0]!.message).toContain('U+0061 U+0062');
  });
});

describe('quoted answers', () => {
  it('unwraps the quotes a model puts around its answer', () => {
    const resolver = buildResolver(['draft', 'sent']);
    for (const quoted of ['"draft"', '“draft”', '`draft`', "'draft'"]) {
      expect(resolver.resolve(quoted)).toMatchObject({ ok: true, member: 'draft' });
    }
  });

  it('keeps a member whose own spelling is quoted reachable', () => {
    const resolver = buildResolver(['"draft"', 'draft']);
    expect(resolver.defects[0]).toMatchObject({ kind: 'collision', rung: 'unquote' });
    expect(resolver.resolve('"draft"')).toMatchObject({
      ok: true,
      member: '"draft"',
      rung: 'exact',
    });
    expect(resolver.resolve('draft')).toMatchObject({ ok: true, member: 'draft', rung: 'exact' });
    // Any other quoting style is genuinely ambiguous between the two.
    expect(resolver.resolve('«draft»')).toMatchObject({ ok: false, reason: 'ambiguous' });
  });
});

describe('separator shapes', () => {
  it('accepts the spellings a model actually writes for a screaming snake case member', () => {
    const resolver = buildResolver(['IN_PROGRESS', 'DONE']);
    for (const spelling of ['in progress', 'In-Progress', 'in.progress', 'InProgress']) {
      expect(resolver.resolve(spelling)).toMatchObject({ ok: true, member: 'IN_PROGRESS' });
    }
  });

  it('refuses when two members differ only by separators', () => {
    const resolver = buildResolver(['IN_PROGRESS', 'INPROGRESS']);
    expect(resolver.defects[0]).toMatchObject({ kind: 'collision', rung: 'separators' });
    expect(resolver.resolve('in progress')).toMatchObject({ ok: false, reason: 'ambiguous' });
    expect(resolver.resolve('IN_PROGRESS')).toMatchObject({ ok: true, member: 'IN_PROGRESS' });
  });

  it('refuses to let a member made only of separators act as a wildcard', () => {
    const resolver = buildResolver(['-', 'none']);
    expect(resolver.defects[0]).toMatchObject({ kind: 'degenerate', rung: 'separators' });
    expect(resolver.resolve('-')).toMatchObject({ ok: true, member: '-', rung: 'exact' });
    expect(resolver.resolve('_')).toMatchObject({ ok: false, reason: 'empty' });
    expect(resolver.resolve('   ')).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('does not lower the proven level over a degenerate member', () => {
    const resolver = buildResolver(['-', 'none']);
    expect(resolver.injectiveThrough).toBe('separators');
  });
});
