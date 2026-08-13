/**
 * The resolver: policy on top of the proof.
 *
 * Two rules do all the work here.
 *
 * FIRST, walk the ladder from the bottom. The lowest rung that produces a
 * match wins, so a member spelled exactly as the model wrote it always beats
 * a member that only matches after case folding. A resolver that folds first
 * and looks up once cannot express that preference, which is how an enum
 * holding both "US" and "us" ends up answering "us" to the input "US".
 *
 * SECOND, stop at the first bucket that holds more than one member and refuse.
 * Because the ladder is cumulative, two members that share a key at one rung
 * share a key at every rung above it, so there is provably no further fold
 * that separates them. Continuing would not be a search for a better answer,
 * it would be picking one.
 */

import {
  RUNG_ORDER,
  foldLadder,
  isRungName,
  rungIndex,
  type CaseFold,
  type FoldOptions,
  type RungName,
  type Substitution,
} from './fold.js';
import {
  describeProof,
  proveLadder,
  type LadderDefect,
  type LadderEntry,
  type LadderProof,
} from './prove.js';

export type ErrorCode =
  | 'badConfig'
  | 'duplicate'
  | 'collision'
  | 'unstable'
  | 'ambiguous'
  | 'unknown'
  | 'empty'
  | 'not-a-string';

export class EnumFoldError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode,
    readonly defects: readonly LadderDefect[] = [],
  ) {
    super(message);
    this.name = 'EnumFoldError';
  }
}

export interface ResolvedOk<T> {
  readonly ok: true;
  /** The canonical member name, spelled the way the enum spells it. */
  readonly member: string;
  /** The member's value. Identical to `member` when the enum is a string list. */
  readonly value: T;
  /** The lowest rung at which the input matched. */
  readonly rung: RungName;
  /**
   * True when the input is literally one of the registered spellings.
   *
   * Deliberately not "no substitutions were recorded". An input can arrive
   * needing no rewriting at all and still only match because the MEMBER was
   * folded down to meet it, which is a weaker claim and worth telling apart.
   */
  readonly exact: boolean;
  /** Every registered spelling that folds to the matched key at that rung. */
  readonly via: readonly string[];
  /** Every edit made to the input on the way to the match, in order. */
  readonly substitutions: readonly Substitution[];
}

interface RefusalBase {
  readonly ok: false;
  readonly input: string;
  readonly substitutions: readonly Substitution[];
  readonly message: string;
}

export interface AmbiguousRefusal extends RefusalBase {
  readonly reason: 'ambiguous';
  readonly rung: RungName;
  readonly key: string;
  readonly candidates: readonly string[];
}

export interface UnknownRefusal extends RefusalBase {
  readonly reason: 'unknown';
  /** How far the input got before it ran out of ladder. */
  readonly foldedTo: string;
}

export interface EmptyRefusal extends RefusalBase {
  readonly reason: 'empty';
}

export interface NotAStringRefusal {
  readonly ok: false;
  readonly reason: 'not-a-string';
  readonly received: string;
  readonly message: string;
}

export type Resolution<T> =
  | ResolvedOk<T>
  | AmbiguousRefusal
  | UnknownRefusal
  | EmptyRefusal
  | NotAStringRefusal;

export interface ResolverOptions {
  /**
   * Extra accepted spellings per member. Aliases go through the same proof as
   * the members do, because an alias table is exactly where a collision gets
   * introduced by hand and never noticed.
   */
  readonly aliases?: Readonly<Record<string, readonly string[]>>;
  /** Highest rung the resolver may climb. Defaults to the whole ladder. */
  readonly maxRung?: RungName;
  /**
   * What to do about a rung that is not injective over these members.
   *
   * "isolate" (default) keeps the rung and refuses only the inputs that land
   * on a shared key, so the members that are still separable stay resolvable.
   * "stop" truncates the ladder at the last rung proven injective, trading
   * recall for a resolver with no ambiguous outcome at all.
   * "throw" fails the build, which is right when the enum is yours to fix and
   * a collision means somebody made a naming mistake.
   */
  readonly onCollision?: 'isolate' | 'stop' | 'throw';
  /** Direction of the case rung. Defaults to "lower", which is stable. */
  readonly caseFold?: CaseFold;
}

export interface Resolver<T> {
  resolve(input: unknown): Resolution<T>;
  /** Same as `resolve`, but throws an `EnumFoldError` instead of refusing. */
  resolveOrThrow(input: unknown): ResolvedOk<T>;
  readonly members: readonly string[];
  readonly values: Readonly<Record<string, T>>;
  readonly injectiveThrough: RungName;
  readonly defects: readonly LadderDefect[];
  readonly proof: LadderProof;
  describe(): string;
}

/**
 * Pull the member names out of a TypeScript enum object.
 *
 * A numeric enum compiles to an object carrying a reverse mapping, so
 * `Object.keys` on `enum Status { Draft, Sent }` yields "0", "1", "Draft",
 * "Sent". Feeding that straight into a resolver registers "0" and "1" as
 * members, and then the string "0" resolves to a member while meaning nothing.
 */
export function enumMembers<T extends string | number>(
  source: Readonly<Record<string, T>>,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(source)) {
    if (!Number.isNaN(Number(key))) continue;
    const value = source[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function buildEntries(
  record: Readonly<Record<string, unknown>>,
  aliases: Readonly<Record<string, readonly string[]>>,
): LadderEntry[] {
  const members = Object.keys(record);
  const named = members.map((m) => `"${m}"`).join(', ');
  const entries: LadderEntry[] = members.map((member) => ({
    spelling: member,
    member,
    kind: 'member',
  }));

  for (const [member, spellings] of Object.entries(aliases)) {
    if (!members.includes(member)) {
      throw new EnumFoldError(
        `The alias table names "${member}", which is not a member of this enum. The members are ${named}. An alias pointing at a member that does not exist would resolve inputs to a value the schema then rejects, so the build stops here. Correct the spelling of the member or remove the alias entry.`,
        'badConfig',
      );
    }
    for (const spelling of spellings) {
      if (typeof spelling !== 'string' || spelling === '') {
        throw new EnumFoldError(
          `The alias list for "${member}" contains an entry that is not a non empty string. An empty alias would fold to the empty key and match inputs that carry no content at all. Remove it or give it a real spelling.`,
          'badConfig',
        );
      }
      // An alias identical to its own member is harmless and common in
      // generated config, so it is deduplicated rather than reported.
      if (entries.some((e) => e.spelling === spelling && e.member === member)) continue;
      entries.push({ spelling, member, kind: 'alias' });
    }
  }

  return entries;
}

function buildFrom<T>(record: Readonly<Record<string, T>>, options: ResolverOptions): Resolver<T> {
  const caseFold: CaseFold = options.caseFold ?? 'lower';
  const requestedRung: RungName = options.maxRung ?? 'separators';
  const onCollision = options.onCollision ?? 'isolate';

  if (caseFold !== 'lower' && caseFold !== 'upper') {
    throw new EnumFoldError(
      `caseFold was "${String(caseFold)}", which is not one of "lower" or "upper". Leave it unset to get the stable lowercase fold.`,
      'badConfig',
    );
  }
  if (!isRungName(requestedRung)) {
    throw new EnumFoldError(
      `maxRung was "${String(requestedRung)}", which is not a rung on the ladder. The rungs, in order, are ${RUNG_ORDER.join(', ')}. Leave it unset to allow the whole ladder.`,
      'badConfig',
    );
  }
  if (onCollision !== 'isolate' && onCollision !== 'stop' && onCollision !== 'throw') {
    throw new EnumFoldError(
      `onCollision was "${String(onCollision)}", which is not one of "isolate", "stop", or "throw". Leave it unset to isolate collisions and refuse the inputs that hit them.`,
      'badConfig',
    );
  }

  const members = Object.keys(record);
  if (members.length === 0) {
    throw new EnumFoldError(
      'The member list is empty, so every input would be refused as unknown. Pass the enum members you want to accept.',
      'badConfig',
    );
  }

  const foldOptions: FoldOptions = { caseFold };
  const entries = buildEntries(record, options.aliases ?? {});
  const fullProof = proveLadder(entries, requestedRung, foldOptions);

  const exactCollisions = fullProof.defects.filter(
    (d) => d.rung === 'exact' && d.kind === 'collision',
  );
  if (exactCollisions.length > 0) {
    throw new EnumFoldError(
      `Two different members are reachable by the same literal spelling, before any folding has happened at all. ${exactCollisions.map((d) => d.message).join(' ')} There is no rung below this one to fall back to, so the resolver cannot be built. Rename the member or drop the alias that shadows it.`,
      'collision',
      exactCollisions,
    );
  }

  // Instability is never isolated to the inputs that trigger it, the way a
  // collision is. It means the fold is not a function of its own output on
  // this host's Unicode data, so no table built from it can be trusted.
  const unstable = fullProof.defects.filter((d) => d.kind === 'unstable');
  if (unstable.length > 0) {
    throw new EnumFoldError(
      `The normalization ladder is not stable over these members. ${unstable.map((d) => d.message).join(' ')}`,
      'unstable',
      unstable,
    );
  }

  const collisions = fullProof.defects.filter((d) => d.kind === 'collision');
  if (onCollision === 'throw' && collisions.length > 0) {
    throw new EnumFoldError(
      `This enum is not separable by the requested normalization ladder. ${collisions.map((d) => d.message).join(' ')}`,
      'collision',
      collisions,
    );
  }

  // Under "stop" the ladder is rebuilt at the proven level, so the resolver has
  // no ambiguous outcome to report at lookup time. Under "isolate" the full
  // ladder stays and ambiguity surfaces per input.
  const activeRung: RungName = onCollision === 'stop' ? fullProof.injectiveThrough : requestedRung;
  const proof =
    activeRung === requestedRung ? fullProof : proveLadder(entries, activeRung, foldOptions);

  const values: Record<string, T> = {};
  for (const member of members) {
    const value = record[member];
    if (value !== undefined) values[member] = value;
  }
  const named = members.map((m) => `"${m}"`).join(', ');

  const resolve = (input: unknown): Resolution<T> => {
    if (typeof input !== 'string') {
      const received = input === null ? 'null' : typeof input;
      return {
        ok: false,
        reason: 'not-a-string',
        received,
        message: `Expected a string to resolve against this enum but received ${received}. Model output parsed out of JSON is not type checked, so a number or an object reaching this point usually means the field was filled in by a different code path than the one you think. Coerce it deliberately or reject the response.`,
      };
    }

    if (input === '') {
      return {
        ok: false,
        reason: 'empty',
        input,
        substitutions: [],
        message:
          'The input is an empty string, which names no member. An empty answer from a model means the field was not filled in, and mapping it onto a default member here would hide that. Handle the missing value upstream.',
      };
    }

    const steps = foldLadder(input, activeRung, foldOptions);

    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      const level = proof.levels[index];
      if (step === undefined || level === undefined) break;

      if (step.value === '') {
        return {
          ok: false,
          reason: 'empty',
          input,
          substitutions: step.substitutions,
          message: `The input "${input}" is empty once the "${step.rung}" rung has been applied, so everything in it was whitespace, quotation, invisible formatting, or punctuation. It names no member, and matching it against a member that folds to nothing would let punctuation stand in for an answer.`,
        };
      }

      const bucket = level.buckets.get(step.value);
      if (bucket === undefined) continue;

      if (bucket.members.length > 1) {
        return {
          ok: false,
          reason: 'ambiguous',
          input,
          rung: step.rung,
          key: step.value,
          candidates: bucket.members,
          substitutions: step.substitutions,
          message: `The input "${input}" folds to "${step.value}" at the "${step.rung}" rung, where it matches ${bucket.members.length} different members: ${bucket.members.map((m) => `"${m}"`).join(', ')}. Every rung above this one folds further, so no additional normalization can separate them and any answer here would be a coin flip between real members that the schema would accept either way. Ask the model again with the exact spellings listed, or register an alias that pins this spelling to the member you mean.`,
        };
      }

      const member = bucket.members[0];
      if (member === undefined) continue;
      const value = values[member];
      if (value === undefined) continue;

      return {
        ok: true,
        member,
        value,
        rung: step.rung,
        exact: step.rung === 'exact',
        via: bucket.spellings,
        substitutions: step.substitutions,
      };
    }

    const last = steps[steps.length - 1];
    const foldedTo = last?.value ?? input;
    return {
      ok: false,
      reason: 'unknown',
      input,
      foldedTo,
      substitutions: last?.substitutions ?? [],
      message: `The input "${input}" does not name any member of this enum. It folded all the way to "${foldedTo}" at the "${activeRung}" rung and still matched nothing. The members are ${named}. No nearest match is offered on purpose, because picking the closest looking member is the same guess this module exists to avoid.`,
    };
  };

  return {
    resolve,
    resolveOrThrow(input: unknown): ResolvedOk<T> {
      const resolution = resolve(input);
      if (resolution.ok) return resolution;
      throw new EnumFoldError(resolution.message, resolution.reason);
    },
    members,
    values,
    injectiveThrough: proof.injectiveThrough,
    defects: proof.defects,
    proof,
    describe: () => describeProof(proof, activeRung),
  };
}

/**
 * Build a resolver over a list of members or over an enum object.
 *
 * The ladder is proven against these exact members before the resolver is
 * returned, so a collision is known at build time even if no input ever
 * triggers it.
 */
export function buildResolver(
  members: readonly string[],
  options?: ResolverOptions,
): Resolver<string>;
export function buildResolver<T extends string | number>(
  members: Readonly<Record<string, T>>,
  options?: ResolverOptions,
): Resolver<T>;
export function buildResolver(
  members: readonly string[] | Readonly<Record<string, string | number>>,
  options: ResolverOptions = {},
): Resolver<string | number> {
  if (!Array.isArray(members)) {
    return buildFrom(members as Readonly<Record<string, string | number>>, options);
  }

  const list = members as readonly string[];
  const record: Record<string, string> = {};
  for (const member of list) {
    if (typeof member !== 'string') {
      throw new EnumFoldError(
        `The member list contains a ${typeof member} where a string was expected. Member names are the spellings this resolver matches against, so they have to be strings.`,
        'badConfig',
      );
    }
    if (Object.prototype.hasOwnProperty.call(record, member)) {
      throw new EnumFoldError(
        `The member "${member}" appears twice in the member list. Building a table from it would drop one copy silently, and a duplicate is usually the visible half of a copy and paste that also changed something else. Remove the repeat.`,
        'duplicate',
      );
    }
    record[member] = member;
  }
  return buildFrom(record, options);
}

export interface SubstitutionAudit {
  readonly total: number;
  readonly resolved: number;
  readonly exact: number;
  readonly refused: number;
  readonly byReason: Readonly<Record<'ambiguous' | 'unknown' | 'empty' | 'not-a-string', number>>;
  /** How many resolutions matched at each rung, lowest rung first. */
  readonly byRung: readonly { readonly rung: RungName; readonly count: number }[];
  readonly substitutions: number;
  /** One full sentence per finding, ready to write to an audit log. */
  readonly notes: readonly string[];
}

/**
 * Roll a batch of resolutions into one report.
 *
 * The per input substitution list is the record of what happened; this is the
 * shape of it across a run. A batch where most matches needed the "separators"
 * rung is telling you the prompt and the enum disagree about spelling, which
 * is worth fixing at the prompt rather than absorbing here forever.
 */
export function summarize(resolutions: readonly Resolution<unknown>[]): SubstitutionAudit {
  const byReason = { ambiguous: 0, unknown: 0, empty: 0, 'not-a-string': 0 };
  const counts = new Map<RungName, number>();
  let resolved = 0;
  let exact = 0;
  let substitutions = 0;

  for (const resolution of resolutions) {
    if (!resolution.ok) {
      byReason[resolution.reason] += 1;
      continue;
    }
    resolved += 1;
    if (resolution.exact) exact += 1;
    substitutions += resolution.substitutions.length;
    counts.set(resolution.rung, (counts.get(resolution.rung) ?? 0) + 1);
  }

  const byRung = RUNG_ORDER.filter((rung) => counts.has(rung)).map((rung) => ({
    rung,
    count: counts.get(rung) ?? 0,
  }));

  const notes: string[] = [];
  const lossy = byRung.filter(({ rung }) => rungIndex(rung) >= rungIndex('nfkc'));
  if (resolved > 0 && exact < resolved) {
    notes.push(
      `${resolved - exact} of ${resolved} resolved inputs were not spelled the way the enum spells them, so the model is not reproducing the member names it was given.`,
    );
  }
  if (lossy.length > 0) {
    notes.push(
      `${lossy.reduce((sum, entry) => sum + entry.count, 0)} input(s) only matched at or above the "nfkc" rung, where folding is lossy. Those matches are correct only because the proof showed no member collides there.`,
    );
  }
  if (byReason.ambiguous > 0) {
    notes.push(
      `${byReason.ambiguous} input(s) were refused as ambiguous. Each one landed on a key shared by more than one member, which means the enum itself cannot tell them apart at that rung.`,
    );
  }
  if (byReason.unknown > 0) {
    notes.push(
      `${byReason.unknown} input(s) matched no member at any rung and were refused rather than mapped to the nearest looking member.`,
    );
  }

  return {
    total: resolutions.length,
    resolved,
    exact,
    refused: resolutions.length - resolved,
    byReason,
    byRung,
    substitutions,
    notes,
  };
}
