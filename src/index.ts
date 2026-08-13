/**
 * enum-fold-collision: map loose model output onto enum members, and record
 * every substitution made getting there.
 *
 * The obvious implementation is one line long:
 *
 *   for (const m of members) table[m.trim().toLowerCase()] = m;
 *
 * Run that over an enum holding both "US" and "us", or both "Draft" and
 * "draft", and the two members write to the same key. The second write wins.
 * From that moment every input resolves to whichever member was declared
 * last, and nothing anywhere reports a problem: the value handed back is a
 * real member, so the schema accepts it, so validation never fires. About
 * half the routing decisions are inverted and the only evidence is downstream
 * behaviour that makes no sense.
 *
 * Unicode makes the same shape of bug reachable without any obvious duplicate
 * in the enum at all. NFKC folds the circled digit one onto "1", the squared
 * abbreviation for kilobyte onto "KB", and full width letters onto ASCII, so
 * members that a reviewer reads as plainly distinct share a key once the fold
 * runs. Case folding does not round trip either: uppercasing the German sharp
 * s produces two letters, and lowercasing the Turkish capital I with a dot
 * produces a letter plus a combining mark that no ASCII input will ever
 * match. Fold under a Turkish locale instead and the member "ID" keys on a
 * dotless i, so the same code resolves differently depending on the machine
 * it runs on.
 *
 * None of this is fixed by choosing a better fold. Every fold worth using is
 * many to one, so every fold can collide. What can be fixed is the order of
 * operations: prove the fold is injective over THIS set of members before
 * using it, and refuse rather than guess wherever it is not.
 *
 * That is what this module does.
 *
 *   1. Normalization is a ladder of eight cumulative rungs, from "exact" up
 *      to "separators". Because each rung is the previous one plus a single
 *      transform, two members that share a key at one rung share it at every
 *      rung above, so collisions are monotone and provable rather than
 *      discovered by accident.
 *
 *   2. At build time every member and every alias is folded through every
 *      rung and grouped into buckets. A bucket holding two distinct members
 *      is recorded as a defect, not collapsed into a winner. The build also
 *      rejects folds that are not stable on the members given to it, which
 *      is a real condition rather than a hypothetical one: uppercase folding
 *      of Greek letters carrying both a dialytika and an accent changes its
 *      own output on the second pass.
 *
 *   3. At lookup time the input walks the ladder from the bottom and takes
 *      the first rung that matches, so an exact spelling always beats a
 *      folded one. Landing in a bucket with more than one member refuses
 *      immediately, naming the candidates, because no further folding can
 *      separate them.
 *
 *   4. Every rewrite along the way is returned as a substitution carrying the
 *      before text, the after text, the codepoints where the change is
 *      invisible, and a sentence explaining why the rung exists.
 *
 * There is no nearest match and no edit distance fallback anywhere in this
 * module. Picking the closest looking member is the guess it exists to avoid.
 */

export {
  RUNG_ORDER,
  codepointList,
  foldLadder,
  foldThrough,
  isRungName,
  rungIndex,
  type CaseFold,
  type FoldOptions,
  type FoldStep,
  type RungName,
  type Substitution,
} from './fold.js';

export {
  describeProof,
  proveLadder,
  type Bucket,
  type DefectKind,
  type LadderDefect,
  type LadderEntry,
  type LadderProof,
  type Level,
} from './prove.js';

export {
  EnumFoldError,
  buildResolver,
  enumMembers,
  summarize,
  type AmbiguousRefusal,
  type EmptyRefusal,
  type ErrorCode,
  type NotAStringRefusal,
  type ResolvedOk,
  type Resolution,
  type Resolver,
  type ResolverOptions,
  type SubstitutionAudit,
  type UnknownRefusal,
} from './resolve.js';
