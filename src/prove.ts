/**
 * The proof step.
 *
 * The obvious way to map loose text onto an enum is one line:
 *
 *   for (const m of members) table[m.trim().toLowerCase()] = m;
 *
 * That line is a silent data loss bug the moment the enum holds two members
 * that differ only by case or only by a compatibility character. "US" and
 * "us" both write to the key "us", the second write wins, and from then on
 * every input resolves to whichever member happened to be declared last.
 * Nothing throws. Validation never fires, because the value handed back is a
 * real member that the schema accepts. Roughly half the routing decisions
 * come out inverted and the only symptom is downstream behaviour that makes
 * no sense.
 *
 * The fix is not a better fold. Every fold worth using is many to one, so
 * every fold can collide. The fix is to check, before the table is used at
 * all, whether the fold is injective over this particular set of members,
 * and to refuse rather than guess wherever it is not.
 *
 * This file does the checking. It builds one bucket map per rung, and a
 * bucket that holds two distinct members is recorded as a defect rather than
 * collapsed into a winner.
 */

import {
  RUNG_ORDER,
  codepointList,
  foldLadder,
  rungIndex,
  type FoldOptions,
  type RungName,
} from './fold.js';

/** One accepted spelling and the member it denotes. */
export interface LadderEntry {
  readonly spelling: string;
  readonly member: string;
  readonly kind: 'member' | 'alias';
}

/** Everything that folds to one key at one rung. */
export interface Bucket {
  readonly key: string;
  /** Distinct members, in declaration order. Length above one means ambiguous. */
  readonly members: readonly string[];
  readonly spellings: readonly string[];
}

export type DefectKind = 'collision' | 'unstable' | 'degenerate';

export interface LadderDefect {
  readonly kind: DefectKind;
  readonly rung: RungName;
  readonly key: string;
  readonly members: readonly string[];
  readonly spellings: readonly string[];
  /** A full sentence naming the problem, the consequence, and the way out. */
  readonly message: string;
}

export interface Level {
  readonly rung: RungName;
  readonly buckets: ReadonlyMap<string, Bucket>;
}

export interface LadderProof {
  readonly entries: readonly LadderEntry[];
  readonly levels: readonly Level[];
  readonly defects: readonly LadderDefect[];
  /**
   * The highest rung whose fold was proven injective over these members, with
   * every rung below it injective too. Rungs above this one still resolve, but
   * only for inputs that land in a bucket holding exactly one member.
   */
  readonly injectiveThrough: RungName;
}

interface MutableBucket {
  key: string;
  members: string[];
  spellings: string[];
}

function quoteList(values: readonly string[]): string {
  return values.map((value) => `"${value}"`).join(' and ');
}

function collisionMessage(
  rung: RungName,
  key: string,
  members: readonly string[],
  spellings: readonly string[],
): string {
  const invisible = key !== '' && spellings.some((s) => s !== key);
  const evidence = invisible ? ` The shared key is ${codepointList(key)}.` : '';
  return `The members ${quoteList(members)} both fold to "${key}" at the "${rung}" rung, so that fold is not injective over this enum.${evidence} A lookup table built at this rung would keep only whichever member was declared last and would answer every request with it, silently and without any validation error, because the answer it hands back is a real member. This resolver instead refuses any input that lands on this key. To make the input resolvable, either rename one of the members so they differ by more than this rung removes, lower maxRung below "${rung}", or register an explicit alias for the spelling you actually expect.`;
}

function instabilityMessage(rung: RungName, spelling: string, once: string, twice: string): string {
  return `Folding "${spelling}" (${codepointList(spelling)}) through the "${rung}" rung is not stable: one pass gives ${codepointList(once)} and a second pass over that result gives ${codepointList(twice)}. A fold that changes its own output cannot be used as a lookup key, because an input that already arrives in folded form produces a different key than the member did and can never match it. This happens with uppercase folding on Greek letters that carry both a dialytika and an accent, where uppercasing splits a precomposed character that the next NFC pass then recomposes differently. Use the default caseFold of "lower", which is stable, or lower maxRung below "case".`;
}

function degenerateMessage(rung: RungName, spelling: string): string {
  return `The member "${spelling}" folds to the empty string at the "${rung}" rung, because every character in it is something that rung removes. Indexing it there would make any input consisting only of whitespace, quotes, formatting characters, or dashes resolve to this member. The member is therefore left out of that rung and of every rung above it, so it stays reachable by its exact spelling and by nothing else.`;
}

/**
 * Build the per rung bucket maps and record every defect found along the way.
 *
 * Nothing here decides what to do about a defect. That is the caller's policy
 * choice, and keeping the decision out of this file is what lets the same
 * proof back a resolver that throws at startup and a resolver that refuses at
 * lookup time.
 */
export function proveLadder(
  entries: readonly LadderEntry[],
  maxRung: RungName,
  options: FoldOptions,
): LadderProof {
  const limit = rungIndex(maxRung);
  const levels: Level[] = [];
  const defects: LadderDefect[] = [];
  const reportedCollisions = new Set<string>();
  const degenerate = new Set<string>();

  // Fold every spelling once, all the way up, and reuse the steps per rung.
  const ladders = entries.map((entry) => ({
    entry,
    steps: foldLadder(entry.spelling, maxRung, options),
  }));

  for (const { entry, steps } of ladders) {
    for (const step of steps) {
      if (step.rung === 'exact') continue;
      const again = foldLadder(step.value, step.rung, options);
      const settled = again[again.length - 1];
      if (settled === undefined || settled.value === step.value) continue;
      defects.push({
        kind: 'unstable',
        rung: step.rung,
        key: step.value,
        members: [entry.member],
        spellings: [entry.spelling],
        message: instabilityMessage(step.rung, entry.spelling, step.value, settled.value),
      });
      // Report the lowest unstable rung only. Rungs above it inherit the same
      // unstable value, and repeating the finding buries the one that names
      // the transform actually responsible.
      break;
    }
  }

  for (let index = 0; index <= limit; index += 1) {
    const rung = RUNG_ORDER[index];
    if (rung === undefined) break;
    const buckets = new Map<string, MutableBucket>();

    for (const { entry, steps } of ladders) {
      const step = steps[index];
      if (step === undefined) continue;
      const key = step.value;

      if (key === '') {
        // A key of "" would swallow every degenerate input. Drop the entry from
        // this rung rather than let it act as a wildcard.
        if (!degenerate.has(entry.spelling)) {
          degenerate.add(entry.spelling);
          defects.push({
            kind: 'degenerate',
            rung,
            key,
            members: [entry.member],
            spellings: [entry.spelling],
            message: degenerateMessage(rung, entry.spelling),
          });
        }
        continue;
      }

      const existing = buckets.get(key);
      if (existing === undefined) {
        buckets.set(key, { key, members: [entry.member], spellings: [entry.spelling] });
        continue;
      }
      if (!existing.spellings.includes(entry.spelling)) existing.spellings.push(entry.spelling);
      // Two spellings of the SAME member sharing a key is the point of aliases,
      // not a collision. Only distinct members make a bucket ambiguous.
      if (!existing.members.includes(entry.member)) existing.members.push(entry.member);
    }

    for (const bucket of buckets.values()) {
      if (bucket.members.length < 2) continue;
      // Report a colliding set of members once, at the lowest rung where it
      // appears. Folds are cumulative, so the same pair collides at every rung
      // above and repeating it would bury the one that matters.
      const signature = [...bucket.members].sort().join(' ');
      if (reportedCollisions.has(signature)) continue;
      reportedCollisions.add(signature);
      defects.push({
        kind: 'collision',
        rung,
        key: bucket.key,
        members: [...bucket.members],
        spellings: [...bucket.spellings],
        message: collisionMessage(rung, bucket.key, bucket.members, bucket.spellings),
      });
    }

    levels.push({
      rung,
      buckets: new Map(
        [...buckets.entries()].map(([key, bucket]) => [
          key,
          { key: bucket.key, members: [...bucket.members], spellings: [...bucket.spellings] },
        ]),
      ),
    });
  }

  // A degenerate member is excluded from its rung rather than left to act as a
  // wildcard, so it does not make that rung non injective for anybody else and
  // it does not lower the level this ladder is trusted to.
  const firstDefectIndex = defects
    .filter((defect) => defect.kind !== 'degenerate')
    .reduce((lowest, defect) => {
      const index = rungIndex(defect.rung);
      return index < lowest ? index : lowest;
    }, limit + 1);

  const injectiveThrough = RUNG_ORDER[Math.min(firstDefectIndex - 1, limit)] ?? 'exact';

  return { entries, levels, defects, injectiveThrough };
}

/** A human readable account of what the proof found. */
export function describeProof(proof: LadderProof, maxRung: RungName): string {
  const members = [...new Set(proof.entries.map((entry) => entry.member))];
  const lines: string[] = [];
  lines.push(
    `${members.length} member(s): ${members.map((m) => `"${m}"`).join(', ')}. Ladder runs from "exact" to "${maxRung}".`,
  );
  lines.push(
    `Proven injective through the "${proof.injectiveThrough}" rung (rung ${rungIndex(proof.injectiveThrough)} of ${rungIndex(maxRung)}).`,
  );
  if (proof.defects.length === 0) {
    lines.push('No defects. Every rung on this ladder separates every member from every other.');
    return lines.join('\n');
  }
  lines.push(`${proof.defects.length} defect(s):`);
  for (const defect of proof.defects) {
    lines.push(`  [${defect.kind} at "${defect.rung}"] ${defect.message}`);
  }
  return lines.join('\n');
}
