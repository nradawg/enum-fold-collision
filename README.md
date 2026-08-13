# enum-fold-collision

Map loose model output onto enum members, and record every substitution made getting there.

```ts
import { buildResolver, summarize } from 'enum-fold-collision';

const region = buildResolver(
  { US: 'us-east-1', EU: 'eu-west-1', APAC: 'ap-southeast-1' },
  { aliases: { US: ['usa', 'united states'], EU: ['europe'] } },
);

region.resolve('US');            // { ok: true, member: 'US', value: 'us-east-1', rung: 'exact' }
region.resolve('  "usa"  ');     // { ok: true, member: 'US', rung: 'unquote', substitutions: [...] }
region.resolve('Asia-Pacific');  // { ok: true, member: 'APAC', rung: 'separators' }
region.resolve('LATAM');         // { ok: false, reason: 'unknown' }
```

The collision is found when the resolver is built, not when an input happens to hit it:

```ts
const status = buildResolver(['US', 'us', 'EU']);

status.describe();
// 3 member(s): "US", "us", "EU". Ladder runs from "exact" to "separators".
// Proven injective through the "nfkc" rung (rung 5 of 7).
// 1 defect(s):
//   [collision at "case"] The members "US" and "us" both fold to "us" at the "case" rung ...

status.resolve('US');  // { ok: true, member: 'US' }
status.resolve('us');  // { ok: true, member: 'us' }
status.resolve('Us');  // { ok: false, reason: 'ambiguous', candidates: ['US', 'us'] }
```

## The one line version is wrong, and it never says so

The obvious implementation builds a lookup table by trimming and lowercasing each member:

```ts
for (const m of members) table[m.trim().toLowerCase()] = m;
```

Give it an enum holding both `US` and `us`, or both `Draft` and `draft`, and the two members write to the same key. The second write wins. From that point on every input resolves to whichever member was declared last.

The important part is what does not happen. Nothing throws. No validation error fires anywhere downstream, because the value handed back is a real member and the schema accepts it. Roughly half the routing decisions come out inverted, and the only evidence is behaviour further along that makes no sense.

This module answers `US` with `US`, answers `us` with `us`, and refuses `Us` outright, naming both candidates and saying why no further folding can separate them.

## Prove the fold before you use it

There is no better fold to reach for. Every fold worth using is many to one, so every fold can collide. What can change is the order of operations: check whether the fold is injective over **this** set of members before the table is built from it.

Normalization here is a ladder of eight rungs, applied cumulatively:

```
exact  ->  strip-format  ->  trim  ->  unquote  ->  nfc  ->  nfkc  ->  case  ->  separators
```

Because rung N plus one is rung N with a single transform on top, two members that share a key at one rung share it at every rung above. Collisions are monotone. That is a property, not an observation, and the rest of the design rests on it.

At build time every member and every alias is folded through every rung and grouped into buckets. A bucket holding two distinct members is recorded as a defect. It is never collapsed into a winner. Two spellings of the *same* member sharing a bucket is not a collision, which is what makes an alias table usable.

Three kinds of defect are reported:

- **collision**: two members share a key. What happens next is `onCollision`: `isolate` (default) keeps the rung and refuses the inputs that land on the shared key, `stop` truncates the ladder to the last rung proven injective, `throw` fails the build.
- **unstable**: folding the fold gives a third value. Always fatal, see below.
- **degenerate**: a member folds to the empty string, so indexing it would let punctuation stand in for an answer. The member is dropped from that rung and stays reachable by its exact spelling.

A collision at the `exact` rung is fatal no matter what the policy says. Two members with the same literal spelling, or an alias shadowing another member's name, leaves no rung below to fall back to.

## Walk up, and stop at the first ambiguity

Lookup walks the ladder from the bottom and takes the first rung that matches. An exact spelling therefore always beats a folded one, which is the preference a fold-once-then-look-up design cannot express.

Landing in a bucket with more than one member refuses immediately. Monotonicity is what makes that correct rather than lazy: those two members are together at every rung above, so continuing is not a search for a better answer, it is picking one.

There is no nearest match and no edit distance fallback anywhere in this module. `DRAFTS` and `DRAF` both come back unknown.

## Unicode reaches the same bug with no visible duplicate

NFKC folds the circled digit one onto `1`, the squared kilobyte abbreviation onto `KB`, the fi ligature onto `fi`, and full width letters onto ASCII. An enum holding `1` and `①` looks plainly unambiguous to a reviewer and collides the moment the fold runs. The naive NFKC table answers `①` to the input `1`.

Here both resolve to themselves at the `exact` rung, the collision is reported against the `nfkc` rung, and `proven injective through` drops to `nfc`. When nothing collides at `nfkc`, the fold is used happily: an enum of `KB` and `MB` resolves `㎅` to `KB` and records the rewrite.

Invisible characters get the same treatment. Zero-width spaces, byte order marks, soft hyphens, and bidirectional overrides are stripped at the first rung, and the substitution note lists the codepoints removed, because a log line printing only before and after shows two identical looking strings.

## Case folding does not round trip

The `case` rung uses `toLowerCase`, never `toLocaleLowerCase`. Under a Turkish locale the capital I maps to a dotless i, so the member `ID` would key on `ıd`: the same code would resolve differently depending on which machine it ran on. With the locale invariant fold, an enum holding both `ID` and `ıd` is injective and both members stay reachable.

The consequence is that `İD` (capital I with dot above) does not resolve to `ID`. Lowercasing it produces `i` followed by a combining dot above, which no ASCII input will ever equal. That is a refusal, not a wrong answer, and refusing is the point.

Direction matters too. Uppercasing maps the German sharp s to `SS`, so an enum holding `ss` and `ß` is injective downward and collides upward. Set `caseFold: 'upper'` on that enum and the collision is reported.

Uppercasing is also not stable. Take the Greek letter iota with dialytika and tonos (U+0390): uppercasing splits it into a base plus two combining marks, and the next NFC pass recomposes the first two differently, so folding the fold gives a third string. A fold that changes its own output cannot be a lookup key, because an input arriving already folded keys differently than the member did and can never match it. `buildResolver` throws on that, names the codepoints, and tells you to use the default downward fold.

## The substitution ledger

Every match carries the edits made to reach it, in order, each with the rung, the text before, the text after, and a full sentence explaining why that rung exists:

```json
{
  "rung": "unquote",
  "before": "\"In Review\"",
  "after": "In Review",
  "note": "Removed 1 surrounding \"\" quote layer(s). A model asked for one enum member often answers with the member in quotes, and the quotes are punctuation about the answer rather than part of it. ..."
}
```

`summarize()` rolls a batch of resolutions into counts by outcome, counts by rung, and notes such as *4 of 9 resolved inputs were not spelled the way the enum spells them*. A run where most matches need the `separators` rung is telling you the prompt and the enum disagree about spelling, which is worth fixing at the prompt rather than absorbing here forever.

`enumMembers()` exists because a numeric TypeScript enum compiles to an object carrying a reverse mapping, so `Object.keys(Direction)` yields `"0"`, `"1"`, `"Up"`, `"Down"`. Skip it and the string `"0"` resolves to a member while meaning nothing.

## Known limitations

**The ladder is fixed.** Eight rungs, in one order, with no hook for adding your own. A custom transform would have to be proven stable and monotone against the rest of the ladder, and there is no machinery here to check that a caller supplied function is either.

**Normalization does not re-run after case folding.** The Unicode standard's own NFKC casefold specification normalizes again afterwards, and this does not. The practical effect is the `İ` case above: it refuses instead of reaching ASCII `i`. Refusing is the conservative outcome, but it is a miss, not a match.

**Stripping format characters is too broad for some scripts.** Zero-width joiner and non-joiner are in the same Unicode category as the byte order mark and get removed with it. They carry meaning in Persian, in several Indic scripts, and in emoji sequences. An enum with members that differ only by a joiner will be reported as colliding at `strip-format`, which is honest, but the members are genuinely distinct and this ladder cannot tell them apart above the `exact` rung.

**Stability is checked over the members you pass, not over all of Unicode.** The check runs against the host's ICU data, so a Node build with a different Unicode version could in principle disagree. That is the reason the check exists at build time rather than being asserted once in a comment.

**Nothing here parses.** `The status is DRAFT.` does not resolve. Extracting a member from prose is a different problem, and doing it here would mean guessing at which token was the answer.

**Ambiguity is refused, not repaired.** The intended fix is upstream: give the model the exact spellings, or register an alias that pins the spelling you actually expect to the member you mean.

## Test

```bash
npm install
npm test   # 125 tests: case collisions, NFKC merges, Turkish i, unstable folds, aliases, malformed input
```

The tests compare against the naive one line table directly. Where this module answers `US`, the naive version answers `us`, and that assertion is in the suite.

## License

MIT
