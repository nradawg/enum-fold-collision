import { describe, expect, it } from 'vitest';
import {
  EnumFoldError,
  buildResolver,
  enumMembers,
  summarize,
  type Resolution,
} from '../src/index.js';

const STATUSES = ['DRAFT', 'IN_REVIEW', 'PUBLISHED'] as const;

describe('substitution recording', () => {
  it('records nothing on an exact match and marks it exact', () => {
    const resolver = buildResolver([...STATUSES]);
    const result = resolver.resolve('DRAFT');
    expect(result).toMatchObject({ ok: true, rung: 'exact', exact: true });
    if (!result.ok) return;
    expect(result.substitutions).toHaveLength(0);
  });

  it('records every rung that changed the text, in ladder order', () => {
    const resolver = buildResolver([...STATUSES]);
    const result = resolver.resolve('  "In Review\u200B"  ');
    expect(result).toMatchObject({ ok: true, member: 'IN_REVIEW', exact: false });
    if (!result.ok) return;
    expect(result.substitutions.map((s) => s.rung)).toEqual([
      'strip-format',
      'trim',
      'unquote',
      'case',
      'separators',
    ]);
  });

  it('carries the before text, the after text, and a full sentence on each substitution', () => {
    const resolver = buildResolver([...STATUSES]);
    const result = resolver.resolve('"draft"');
    if (!result.ok) throw new Error('expected a match');
    const unquote = result.substitutions.find((s) => s.rung === 'unquote');
    expect(unquote).toBeDefined();
    expect(unquote!.before).toBe('"draft"');
    expect(unquote!.after).toBe('draft');
    expect(unquote!.note.endsWith('.')).toBe(true);
    expect(unquote!.note.length).toBeGreaterThan(60);
  });

  it('reports which registered spellings share the matched key', () => {
    const resolver = buildResolver(['DRAFT'], { aliases: { DRAFT: ['draft', 'Draft'] } });
    const result = resolver.resolve('DrAfT');
    if (!result.ok) throw new Error('expected a match');
    expect(result.member).toBe('DRAFT');
    expect([...result.via].sort()).toEqual(['DRAFT', 'Draft', 'draft']);
  });

  it('stops at the lowest rung that matches rather than folding all the way down', () => {
    const resolver = buildResolver([...STATUSES]);
    expect(resolver.resolve(' DRAFT ')).toMatchObject({ rung: 'trim' });
    expect(resolver.resolve('draft')).toMatchObject({ rung: 'case' });
    expect(resolver.resolve('in review')).toMatchObject({ rung: 'separators' });
  });
});

describe('aliases', () => {
  it('resolves a registered alias to its member', () => {
    const resolver = buildResolver([...STATUSES], { aliases: { PUBLISHED: ['live', 'shipped'] } });
    expect(resolver.resolve('live')).toMatchObject({ ok: true, member: 'PUBLISHED' });
    expect(resolver.resolve('Shipped')).toMatchObject({ ok: true, member: 'PUBLISHED' });
  });

  it('folds aliases through the same ladder as members', () => {
    const resolver = buildResolver([...STATUSES], { aliases: { PUBLISHED: ['live'] } });
    expect(resolver.resolve('  "LIVE"  ')).toMatchObject({ ok: true, member: 'PUBLISHED' });
  });

  it('proves aliases too, so an alias that collides with a member is found', () => {
    const resolver = buildResolver(['DRAFT', 'SENT'], { aliases: { DRAFT: ['se-nt'] } });
    expect(resolver.defects[0]).toMatchObject({ kind: 'collision', rung: 'separators' });
    expect(resolver.resolve('se nt')).toMatchObject({ ok: false, reason: 'ambiguous' });
  });

  it('refuses to build when an alias shadows another member exactly', () => {
    try {
      buildResolver(['A', 'B'], { aliases: { A: ['B'] } });
      throw new Error('expected a throw');
    } catch (error) {
      expect(error).toBeInstanceOf(EnumFoldError);
      expect((error as EnumFoldError).code).toBe('collision');
      expect((error as EnumFoldError).message).toContain('no rung below this one');
    }
  });

  it('accepts an alias that repeats its own member and reports no defect', () => {
    const resolver = buildResolver(['DRAFT'], { aliases: { DRAFT: ['DRAFT'] } });
    expect(resolver.defects).toHaveLength(0);
    expect(resolver.resolve('DRAFT')).toMatchObject({ ok: true, member: 'DRAFT' });
  });

  it('two aliases of the same member sharing a key is not a collision', () => {
    const resolver = buildResolver(['DRAFT'], { aliases: { DRAFT: ['draft mode', 'draft-mode'] } });
    expect(resolver.defects).toHaveLength(0);
    expect(resolver.resolve('DraftMode')).toMatchObject({ ok: true, member: 'DRAFT' });
  });

  it('rejects an alias attached to a member that does not exist', () => {
    try {
      buildResolver(['A'], { aliases: { Z: ['zed'] } });
      throw new Error('expected a throw');
    } catch (error) {
      expect((error as EnumFoldError).code).toBe('badConfig');
      expect((error as EnumFoldError).message).toContain('"Z"');
    }
  });

  it('rejects an empty alias, which would key on nothing', () => {
    expect(() => buildResolver(['A'], { aliases: { A: [''] } })).toThrowError(/non empty string/);
  });
});

describe('input hygiene', () => {
  const resolver = buildResolver([...STATUSES]);

  it('refuses a non string, naming what it got', () => {
    const result = resolver.resolve(42);
    expect(result).toMatchObject({ ok: false, reason: 'not-a-string', received: 'number' });
    if (result.ok || result.reason !== 'not-a-string') return;
    expect(result.message).toContain('not type checked');
  });

  it('refuses null distinctly from undefined', () => {
    expect(resolver.resolve(null)).toMatchObject({ received: 'null' });
    expect(resolver.resolve(undefined)).toMatchObject({ received: 'undefined' });
  });

  it('refuses an object without stringifying it into a match', () => {
    expect(resolver.resolve({ status: 'DRAFT' })).toMatchObject({ reason: 'not-a-string' });
    expect(resolver.resolve(['DRAFT'])).toMatchObject({ reason: 'not-a-string' });
  });

  it('refuses the empty string rather than defaulting to a member', () => {
    const result = resolver.resolve('');
    expect(result).toMatchObject({ ok: false, reason: 'empty' });
    if (result.ok || result.reason !== 'empty') return;
    expect(result.message).toContain('was not filled in');
  });

  it('refuses whitespace only input and says which rung emptied it', () => {
    const result = resolver.resolve('\n\t  ');
    expect(result).toMatchObject({ ok: false, reason: 'empty' });
    if (result.ok || result.reason !== 'empty') return;
    expect(result.message).toContain('"trim"');
  });

  it('refuses input made only of quotes', () => {
    expect(resolver.resolve('""')).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('refuses input made only of invisible formatting characters', () => {
    expect(resolver.resolve('\u200B\uFEFF')).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('refuses an unknown value and reports how far it folded', () => {
    const result = resolver.resolve('ARCHIVED');
    expect(result).toMatchObject({ ok: false, reason: 'unknown' });
    if (result.ok || result.reason !== 'unknown') return;
    expect(result.foldedTo).toBe('archived');
    expect(result.message).toContain('"DRAFT"');
    expect(result.message).toContain('No nearest match');
  });

  it('offers no nearest match for a near miss, on purpose', () => {
    // One character away from DRAFT. A fuzzy resolver would answer this.
    expect(resolver.resolve('DRAFTS')).toMatchObject({ ok: false, reason: 'unknown' });
    expect(resolver.resolve('DRAF')).toMatchObject({ ok: false, reason: 'unknown' });
  });

  it('does not treat a member name embedded in a sentence as a match', () => {
    expect(resolver.resolve('The status is DRAFT.')).toMatchObject({ ok: false });
  });
});

describe('resolveOrThrow', () => {
  const resolver = buildResolver(['DRAFT', 'draft']);

  it('returns the match when there is one', () => {
    expect(resolver.resolveOrThrow('DRAFT').member).toBe('DRAFT');
  });

  it('throws the refusal message with the refusal reason as its code', () => {
    try {
      resolver.resolveOrThrow('Draft');
      throw new Error('expected a throw');
    } catch (error) {
      expect(error).toBeInstanceOf(EnumFoldError);
      expect((error as EnumFoldError).code).toBe('ambiguous');
      expect((error as EnumFoldError).name).toBe('EnumFoldError');
    }
  });

  it('throws for an unknown value too', () => {
    expect(() => resolver.resolveOrThrow('nope')).toThrowError(EnumFoldError);
  });
});

describe('enum objects and values', () => {
  it('drops the reverse mapping a numeric enum compiles to', () => {
    const compiled = { 0: 'Up', 1: 'Down', Up: 0, Down: 1 } as const;
    expect(enumMembers(compiled)).toEqual({ Up: 0, Down: 1 });
  });

  it('leaves a string enum alone', () => {
    const compiled = { Draft: 'draft', Sent: 'sent' } as const;
    expect(enumMembers(compiled)).toEqual({ Draft: 'draft', Sent: 'sent' });
  });

  it('resolves member names and hands back numeric values', () => {
    const resolver = buildResolver(enumMembers({ 0: 'Up', 1: 'Down', Up: 0, Down: 1 }));
    const result = resolver.resolve('up');
    expect(result).toMatchObject({ ok: true, member: 'Up', value: 0 });
    expect(resolver.members).toEqual(['Up', 'Down']);
  });

  it('resolves member names and hands back string values', () => {
    const resolver = buildResolver({ Draft: 'draft', Sent: 'sent' });
    expect(resolver.resolve('DRAFT')).toMatchObject({ member: 'Draft', value: 'draft' });
    expect(resolver.values).toEqual({ Draft: 'draft', Sent: 'sent' });
  });

  it('would register the reverse mapping as members if you skipped enumMembers', () => {
    // This is the whole reason enumMembers exists. "0" is not a member of
    // anything, and a resolver built over the raw object answers to it.
    const resolver = buildResolver({ 0: 'Up', 1: 'Down', Up: 0, Down: 1 });
    expect(resolver.resolve('0')).toMatchObject({ ok: true, member: '0' });
  });

  it('mirrors the member into the value when given a plain list', () => {
    const resolver = buildResolver(['DRAFT']);
    expect(resolver.resolve('draft')).toMatchObject({ member: 'DRAFT', value: 'DRAFT' });
  });
});

describe('configuration', () => {
  it('rejects a duplicated member rather than dropping one silently', () => {
    try {
      buildResolver(['A', 'B', 'A']);
      throw new Error('expected a throw');
    } catch (error) {
      expect((error as EnumFoldError).code).toBe('duplicate');
      expect((error as EnumFoldError).message).toContain('appears twice');
    }
  });

  it('rejects an empty member list', () => {
    expect(() => buildResolver([])).toThrowError(/member list is empty/);
  });

  it('rejects a member that is not a string', () => {
    expect(() => buildResolver([1 as unknown as string])).toThrowError(/where a string was expected/);
  });

  it('rejects a rung name that is not on the ladder', () => {
    expect(() =>
      buildResolver(['A'], { maxRung: 'lowercase' as unknown as 'case' }),
    ).toThrowError(/not a rung on the ladder/);
  });

  it('rejects an unknown collision policy', () => {
    expect(() =>
      buildResolver(['A'], { onCollision: 'ignore' as unknown as 'throw' }),
    ).toThrowError(/not one of "isolate"/);
  });

  it('rejects an unknown case fold direction', () => {
    expect(() =>
      buildResolver(['A'], { caseFold: 'title' as unknown as 'lower' }),
    ).toThrowError(/not one of "lower"/);
  });
});

describe('maxRung', () => {
  it('stops the ladder where told, so a case difference no longer resolves', () => {
    const resolver = buildResolver(['draft'], { maxRung: 'trim' });
    expect(resolver.resolve(' draft ')).toMatchObject({ ok: true, rung: 'trim' });
    expect(resolver.resolve('DRAFT')).toMatchObject({ ok: false, reason: 'unknown' });
  });

  it('keeps case folding but refuses separator differences when capped at case', () => {
    const resolver = buildResolver(['IN_PROGRESS'], { maxRung: 'case' });
    expect(resolver.resolve('in_progress')).toMatchObject({ ok: true, rung: 'case' });
    expect(resolver.resolve('in progress')).toMatchObject({ ok: false, reason: 'unknown' });
  });

  it('turns a collision into a non issue when capped below it', () => {
    const resolver = buildResolver(['US', 'us'], { maxRung: 'nfkc' });
    expect(resolver.defects).toHaveLength(0);
    expect(resolver.injectiveThrough).toBe('nfkc');
  });

  it('reports the ladder it was capped to in describe()', () => {
    const resolver = buildResolver(['A'], { maxRung: 'trim' });
    expect(resolver.describe()).toContain('"trim"');
  });
});

describe('describe', () => {
  it('says there are no defects when the enum is cleanly separable', () => {
    const resolver = buildResolver(['DRAFT', 'SENT']);
    expect(resolver.describe()).toContain('No defects');
    expect(resolver.describe()).toContain('2 member(s)');
  });

  it('lists each defect with its kind and rung', () => {
    const text = buildResolver(['US', 'us']).describe();
    expect(text).toContain('[collision at "case"]');
    expect(text).toContain('Proven injective through the "nfkc" rung');
  });
});

describe('summarize', () => {
  const resolver = buildResolver(['DRAFT', 'SENT', 'draft']);

  it('counts resolutions by outcome', () => {
    const results: Resolution<string>[] = [
      resolver.resolve('DRAFT'),
      resolver.resolve('SENT'),
      resolver.resolve('sent'),
      resolver.resolve('Draft'),
      resolver.resolve('ARCHIVED'),
      resolver.resolve(''),
      resolver.resolve(7),
    ];
    const audit = summarize(results);
    expect(audit.total).toBe(7);
    expect(audit.resolved).toBe(3);
    expect(audit.exact).toBe(2);
    expect(audit.refused).toBe(4);
    expect(audit.byReason).toEqual({ ambiguous: 1, unknown: 1, empty: 1, 'not-a-string': 1 });
  });

  it('groups matches by rung in ladder order', () => {
    const audit = summarize([
      resolver.resolve('DRAFT'),
      resolver.resolve('sent'),
      resolver.resolve(' SENT '),
    ]);
    expect(audit.byRung.map((entry) => entry.rung)).toEqual(['exact', 'trim', 'case']);
    expect(audit.byRung.map((entry) => entry.count)).toEqual([1, 1, 1]);
  });

  it('counts the substitutions made across the batch', () => {
    const audit = summarize([resolver.resolve('  "Sent"  '), resolver.resolve('SENT')]);
    expect(audit.substitutions).toBe(3);
  });

  it('writes a note when the model is not reproducing member spellings', () => {
    const audit = summarize([resolver.resolve('sent'), resolver.resolve('SENT')]);
    expect(audit.notes.join(' ')).toContain('1 of 2 resolved inputs');
  });

  it('writes a note about matches made at the lossy rungs', () => {
    const audit = summarize([resolver.resolve('sent')]);
    expect(audit.notes.join(' ')).toContain('"nfkc" rung, where folding is lossy');
  });

  it('writes a note for ambiguous and unknown refusals', () => {
    const audit = summarize([resolver.resolve('Draft'), resolver.resolve('nope')]);
    expect(audit.notes.join(' ')).toContain('refused as ambiguous');
    expect(audit.notes.join(' ')).toContain('matched no member at any rung');
  });

  it('handles an empty batch without inventing findings', () => {
    const audit = summarize([]);
    expect(audit).toMatchObject({ total: 0, resolved: 0, refused: 0, substitutions: 0 });
    expect(audit.notes).toHaveLength(0);
    expect(audit.byRung).toHaveLength(0);
  });
});

describe('a realistic routing enum', () => {
  const resolver = buildResolver(
    { US: 'us-east-1', EU: 'eu-west-1', APAC: 'ap-southeast-1' },
    { aliases: { US: ['united states', 'usa'], EU: ['europe'], APAC: ['asia pacific'] } },
  );

  it('proves clean and resolves the spellings a model actually produces', () => {
    expect(resolver.defects).toHaveLength(0);
    expect(resolver.resolve('US')).toMatchObject({ value: 'us-east-1' });
    expect(resolver.resolve('  "usa"  ')).toMatchObject({ value: 'us-east-1' });
    expect(resolver.resolve('United States')).toMatchObject({ value: 'us-east-1' });
    expect(resolver.resolve('Asia-Pacific')).toMatchObject({ value: 'ap-southeast-1' });
    expect(resolver.resolve('europe')).toMatchObject({ value: 'eu-west-1' });
  });

  it('refuses a region it was never given', () => {
    expect(resolver.resolve('LATAM')).toMatchObject({ ok: false, reason: 'unknown' });
  });

  it('produces an audit over a whole batch of model output', () => {
    const audit = summarize(
      ['US', 'usa', 'Europe', '\u200BAPAC', 'LATAM', ''].map((input) => resolver.resolve(input)),
    );
    expect(audit.resolved).toBe(4);
    expect(audit.exact).toBe(2);
    expect(audit.byReason.unknown).toBe(1);
    expect(audit.byReason.empty).toBe(1);
  });
});
