// Unit tests for the reconcile logic embedded in bedrock-pr-review.yml.
//
// The logic under test is extracted verbatim from the workflow file at test
// time, so there is no second copy to drift: editing the workflow's PURE LOGIC
// region is what these tests run. Run with `node --test tests/`.

import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import test from "node:test";

const WORKFLOW = new URL("../.github/workflows/bedrock-pr-review.yml", import.meta.url);
const source = readFileSync(WORKFLOW, "utf8");

const REGION_RE = /\/\/ ===== BEGIN PURE LOGIC =====\n([\s\S]*?)\/\/ ===== END PURE LOGIC =====/;

function extractRegion() {
  const match = source.match(REGION_RE);
  if (!match) {
    throw new Error(
      "PURE LOGIC region not found in bedrock-pr-review.yml. If the markers were " +
      "renamed, update REGION_RE here so the logic stays under test."
    );
  }
  // The region sits inside a YAML block scalar, indented 12 spaces.
  return match[1]
    .split("\n")
    .map((line) => (line.startsWith(" ".repeat(12)) ? line.slice(12) : line))
    .join("\n");
}

const EXPORTS = [
  "SEVERITY_RANK", "CONFIDENCE_RANK", "VARIANT_LINE_WINDOW", "LIVE_VARIANT_LINE_WINDOW",
  "VARIANT_SIMILARITY_THRESHOLD", "STICKY_LINE_WINDOW",
  "normalizeAnchor", "firstSentence", "stripMarkers", "extractFingerprint", "fingerprint",
  "claimTokens", "jaccard", "bestVariantMatch", "meetsFloor", "lineChanged", "anchorOccurrence",
  "assertedFingerprints", "ANY_MARKER_RE", "FINGERPRINT_MARKER_RE", "parseLine",
];

const module_ = await import(
  "data:text/javascript," +
  encodeURIComponent(
    'import crypto from "node:crypto";\n' +
    extractRegion() +
    `\nexport { ${EXPORTS.join(", ")} };\n`
  )
);

const {
  VARIANT_LINE_WINDOW, LIVE_VARIANT_LINE_WINDOW, VARIANT_SIMILARITY_THRESHOLD, STICKY_LINE_WINDOW,
  normalizeAnchor, extractFingerprint, fingerprint,
  claimTokens, jaccard, bestVariantMatch, meetsFloor, lineChanged, anchorOccurrence,
  assertedFingerprints, ANY_MARKER_RE, parseLine,
} = module_;

// --- the workflow file itself -------------------------------------------------

test("workflow file carries no control characters that break YAML", () => {
  // A raw NUL in the embedded JS parses as JavaScript but makes the whole
  // workflow file invalid YAML, which fails at dispatch rather than in review.
  const offending = source.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  assert.equal(offending, null, `found control character ${JSON.stringify(offending && offending[0])}`);
});

test("comment events dedupe by PR, not by run id", () => {
  // Keying comment runs on run_id lets two `@bedrock-review` comments run at
  // once. Neither sees the other's posts, both open a thread per finding, and
  // the loser is unreachable forever after, because the reconcile pass indexes
  // one comment per fingerprint.
  const block = source.slice(source.indexOf("concurrency:"), source.indexOf("permissions:"));
  assert.ok(!block.includes("github.run_id"), "comment runs must not be isolated by run_id");
  assert.ok(
    block.includes("github.event.issue.number"),
    "an issue_comment carries the PR number as github.event.issue.number"
  );
  assert.ok(
    block.includes("github.event.pull_request.number"),
    "a pull_request or review-comment event carries it as github.event.pull_request.number"
  );
  assert.ok(
    block.includes("'push'") && block.includes("'command'"),
    "push and comment runs must live in separate groups so a comment cannot cancel a review"
  );
});

test("the file-count guard uses the exact count, not the capped one", () => {
  // `gh pr view --json files` resolves through GraphQL `files(first: 100)`, so it
  // saturates at 100. Any max_files above that would silently never fire: a
  // 600-file PR reports 100 and sails through a cap of 150.
  const block = source.slice(source.indexOf("file_count="), source.indexOf("too_large=\"false\""));
  assert.ok(block.includes(".changed_files"), "count must come from the REST pulls resource");
  assert.ok(
    !/\.files\s*\|\s*length/.test(block),
    "must not count entries from gh pr view --json files, which caps at 100"
  );
  const viewJson = source.slice(source.indexOf("gh pr view"), source.indexOf("> \"$pr_json\""));
  assert.ok(!viewJson.includes(",files"), "drop the files field so nothing can regress onto it");
});

test("nothing before the model call can turn the advisory check red", () => {
  // This reviewer is advisory. A misconfiguration must degrade to "no review",
  // never to a red X on the consumer's PR. The likeliest failure is the OIDC
  // role: until a repo is in the role's trust policy, assume-role returns
  // AccessDenied, and one missing trust entry would red-X every PR in the repo.
  const mustBeSoft = [
    "Configure AWS credentials (OIDC)",
    "Set up Python",
    "Install SDKs",
    "Write Bedrock caller",
    "Run Bedrock review",
    "Adjudicate findings",
    "Post Bedrock review",
  ];
  for (const name of mustBeSoft) {
    const at = source.indexOf(`- name: ${name}`);
    assert.ok(at > 0, `step not found: ${name}`);
    // Look only as far as the next step, so a later step's flag cannot satisfy this.
    const next = source.indexOf("\n      - name: ", at + 1);
    const block = source.slice(at, next < 0 ? source.length : next);
    assert.ok(
      block.includes("continue-on-error: true"),
      `${name} must be fail-soft, or a failure there reddens the consumer's check`
    );
  }
});

test("tuning constants match the calibrated FinalWalk values", () => {
  assert.equal(VARIANT_LINE_WINDOW, 10);
  assert.equal(LIVE_VARIANT_LINE_WINDOW, 40);
  assert.equal(VARIANT_SIMILARITY_THRESHOLD, 0.35);
  assert.equal(STICKY_LINE_WINDOW, 3);
});

// --- identity -----------------------------------------------------------------

const at = (line, extra = {}) =>
  Object.assign({ path: "src/app.py", line, lineAnchor: "    total = sum(values)", body: "b" }, extra);

test("identity ignores the line number, so an unrelated edit above does not move it", () => {
  assert.equal(fingerprint(at(42)), fingerprint(at(97)));
});

test("identity changes when the anchored code changes", () => {
  assert.notEqual(
    fingerprint(at(42)),
    fingerprint(at(42, { lineAnchor: "    total = mean(values)" }))
  );
});

test("identity survives the model rewording its finding", () => {
  const original = fingerprint(at(42, { body: "issue: sums instead of averaging" }));
  const reworded = fingerprint(at(42, { body: "issue: this adds the values rather than taking their mean" }));
  assert.equal(original, reworded);
});

test("identity is scoped to the path", () => {
  assert.notEqual(fingerprint(at(42)), fingerprint(at(42, { path: "src/other.py" })));
});

test("identity normalizes whitespace in the anchor", () => {
  assert.equal(
    fingerprint(at(42, { lineAnchor: "    total  =\tsum(values)   " })),
    fingerprint(at(42, { lineAnchor: "total = sum(values)" }))
  );
});

test("identity falls back to anchor_text, then to the body's first sentence", () => {
  const viaAnchorText = fingerprint({
    path: "a.py", line: 1, lineAnchor: "", anchor_text: "x = 1", body: "issue: bad. more prose.",
  });
  assert.equal(viaAnchorText, fingerprint({ path: "a.py", line: 9, lineAnchor: "", anchor_text: "x = 1", body: "different" }));

  const viaSentence = fingerprint({ path: "a.py", line: 1, lineAnchor: "", anchor_text: "", body: "issue: bad. more prose." });
  assert.equal(viaSentence, fingerprint({ path: "a.py", line: 4, lineAnchor: "", anchor_text: "", body: "issue: bad. entirely other tail." }));
  assert.notEqual(viaSentence, viaAnchorText);
});

test("occurrence index separates two findings on identical lines", () => {
  assert.notEqual(fingerprint(at(42, { occurrence: 0 })), fingerprint(at(88, { occurrence: 1 })));
});

test("occurrence zero and absent occurrence produce the same identity", () => {
  assert.equal(fingerprint(at(42)), fingerprint(at(42, { occurrence: 0 })));
});

test("extractFingerprint round-trips the hidden marker the workflow writes", () => {
  const digest = fingerprint(at(42));
  assert.equal(extractFingerprint(`body text\n\n<!-- bedrock-review:fp:${digest} -->`), digest);
  assert.equal(extractFingerprint("no marker here"), "");
  assert.equal(extractFingerprint(undefined), "");
});

test("anchorOccurrence counts identical lines and ignores unrelated ones", () => {
  const lines = ['  "a": 1,', '  "b": 2,', '  "a": 1,', "", '  "a": 1,'];
  assert.equal(anchorOccurrence(lines, 1), 0);
  assert.equal(anchorOccurrence(lines, 3), 1);
  assert.equal(anchorOccurrence(lines, 5), 2);
  assert.equal(anchorOccurrence(lines, 2), 0, "a unique line is always occurrence 0");
  assert.equal(anchorOccurrence(lines, 4), 0, "a blank line has no anchor");
});

// --- claim similarity ---------------------------------------------------------

test("claimTokens keeps identifiers and code spans and drops generic review vocabulary", () => {
  const tokens = claimTokens("issue: the `spec_id` value is not checked, so this could return None");
  assert.ok(tokens.has("spec_id"), "backticked identifier is the strongest signal");
  assert.ok(tokens.has("none"));
  for (const generic of ["the", "value", "not", "checked", "could", "return", "this", "issue"]) {
    assert.ok(!tokens.has(generic), `"${generic}" should be a stopword`);
  }
});

test("claimTokens ignores hidden markers so a posted body scores like a fresh one", () => {
  const fresh = claimTokens("issue: `spec_id` unchecked");
  const posted = claimTokens("issue: `spec_id` unchecked\n\n<!-- bedrock-review:fp:abc123 -->");
  assert.deepEqual([...posted].sort(), [...fresh].sort());
});

test("jaccard is 1 for identical sets, 0 for disjoint, 0 for empty", () => {
  assert.equal(jaccard(new Set(["a", "b"]), new Set(["a", "b"])), 1);
  assert.equal(jaccard(new Set(["a"]), new Set(["b"])), 0);
  assert.equal(jaccard(new Set(), new Set(["a"])), 0);
  assert.equal(jaccard(new Set(["a", "b"]), new Set(["a"])), 0.5);
});

const dismissal = (line, body) => ({ path: "src/app.py", line, tokens: claimTokens(body), fp: "deadbeef" });

const REWORDED_A = "issue: `deposit_rate` is hardcoded to 0.10 while each deal carries its own deposit terms";
const REWORDED_B = "issue: the hardcoded 0.10 `deposit_rate` ignores per-deal deposit terms on non-default deals";
const UNRELATED = "suggestion: `render_pdf` opens the file without a timeout, so a slow disk stalls the request";

test("a reworded restatement inside the window matches its dismissal", () => {
  const match = bestVariantMatch(
    { path: "src/app.py", line: 44, body: REWORDED_B },
    [dismissal(40, REWORDED_A)],
    VARIANT_LINE_WINDOW
  );
  assert.ok(match, "reworded variant should match");
  assert.ok(match.score >= VARIANT_SIMILARITY_THRESHOLD);
});

test("the same restatement outside the window does not match", () => {
  assert.equal(
    bestVariantMatch(
      { path: "src/app.py", line: 200, body: REWORDED_B },
      [dismissal(40, REWORDED_A)],
      VARIANT_LINE_WINDOW
    ),
    null
  );
});

test("an unrelated finding on an adjacent line does not match", () => {
  assert.equal(
    bestVariantMatch(
      { path: "src/app.py", line: 41, body: UNRELATED },
      [dismissal(40, REWORDED_A)],
      VARIANT_LINE_WINDOW
    ),
    null
  );
});

test("a finding in another file never matches", () => {
  assert.equal(
    bestVariantMatch(
      { path: "src/other.py", line: 40, body: REWORDED_B },
      [dismissal(40, REWORDED_A)],
      VARIANT_LINE_WINDOW
    ),
    null
  );
});

test("a finding with no real line anchor gets exact matching only", () => {
  assert.equal(
    bestVariantMatch({ path: "src/app.py", line: 0, body: REWORDED_B }, [dismissal(40, REWORDED_A)], VARIANT_LINE_WINDOW),
    null,
    "line 0 cannot establish locality, so it must not match on proximity"
  );
});

test("the highest-scoring dismissal wins when several qualify", () => {
  const near = dismissal(41, REWORDED_A);
  const exactish = dismissal(43, REWORDED_B);
  const match = bestVariantMatch(
    { path: "src/app.py", line: 42, body: REWORDED_B },
    [near, exactish],
    VARIANT_LINE_WINDOW
  );
  assert.ok(match);
  assert.equal(match.record.line, 43, "must pick the more similar record, not the closer one");
});

test("the live-thread window is wide enough for the drift it was calibrated on", () => {
  const candidate = { path: "src/app.py", line: 73, body: REWORDED_B };
  const records = [dismissal(40, REWORDED_A)];
  assert.equal(bestVariantMatch(candidate, records, VARIANT_LINE_WINDOW), null);
  assert.ok(bestVariantMatch(candidate, records, LIVE_VARIANT_LINE_WINDOW));
});

// --- floors -------------------------------------------------------------------

test("confidence below the floor is dropped and at or above it is kept", () => {
  const { CONFIDENCE_RANK } = module_;
  assert.equal(meetsFloor(CONFIDENCE_RANK, "low", "medium"), false);
  assert.equal(meetsFloor(CONFIDENCE_RANK, "medium", "medium"), true);
  assert.equal(meetsFloor(CONFIDENCE_RANK, "high", "medium"), true);
  assert.equal(meetsFloor(CONFIDENCE_RANK, "HIGH", "medium"), true, "grade is case-insensitive");
  assert.equal(meetsFloor(CONFIDENCE_RANK, "low", "low"), true);
});

test("a missing or unknown grade is treated as the floor, never silently dropped", () => {
  const { CONFIDENCE_RANK, SEVERITY_RANK } = module_;
  assert.equal(meetsFloor(CONFIDENCE_RANK, undefined, "medium"), true);
  assert.equal(meetsFloor(CONFIDENCE_RANK, "", "high"), true);
  assert.equal(meetsFloor(CONFIDENCE_RANK, "vibes", "high"), true);
  assert.equal(meetsFloor(SEVERITY_RANK, undefined, "blocking"), true);
});

test("severity floor keeps nitpicks out of threads at the default setting", () => {
  const { SEVERITY_RANK } = module_;
  assert.equal(meetsFloor(SEVERITY_RANK, "nitpick", "suggestion"), false);
  assert.equal(meetsFloor(SEVERITY_RANK, "suggestion", "suggestion"), true);
  assert.equal(meetsFloor(SEVERITY_RANK, "blocking", "suggestion"), true);
});

// --- sticky threads -----------------------------------------------------------

const RANGES = { "src/app.py": [[100, 104], [200, 200]] };

test("a line inside a changed hunk counts as changed", () => {
  assert.equal(lineChanged(RANGES, "src/app.py", 102, STICKY_LINE_WINDOW), true);
});

test("a line just outside a changed hunk still counts, within the window", () => {
  assert.equal(lineChanged(RANGES, "src/app.py", 97, STICKY_LINE_WINDOW), true);
  assert.equal(lineChanged(RANGES, "src/app.py", 107, STICKY_LINE_WINDOW), true);
});

test("a line well clear of every changed hunk counts as unchanged, so its thread is kept", () => {
  assert.equal(lineChanged(RANGES, "src/app.py", 150, STICKY_LINE_WINDOW), false);
  assert.equal(lineChanged(RANGES, "src/app.py", 1, STICKY_LINE_WINDOW), false);
});

test("a file with no recorded changes counts as unchanged", () => {
  assert.equal(lineChanged(RANGES, "src/untouched.py", 100, STICKY_LINE_WINDOW), false);
  assert.equal(lineChanged({}, "src/app.py", 100, STICKY_LINE_WINDOW), false);
});

test("normalizeAnchor handles null and undefined without throwing", () => {
  assert.equal(normalizeAnchor(null), "");
  assert.equal(normalizeAnchor(undefined), "");
});

// --- marker ownership ---------------------------------------------------------

test("the marker regex claims every marker this reviewer writes", () => {
  // Ownership drives both the dismiss sweep and the reconcile pass. A marker the
  // regex does not claim is a comment the reviewer can neither update nor delete.
  for (const body of [
    "summary\n<!-- bedrock-reviewer -->",
    "finding\n<!-- bedrock-review:fp:0123abcd -->",
    "summary\n<!-- bedrock-review:reviewed-sha:0123456789abcdef -->",
    "<!-- bedrock-review:dismissed -->\nDismissed 3 review comment(s).",
  ]) {
    assert.ok(ANY_MARKER_RE.test(body), `must claim: ${JSON.stringify(body)}`);
  }
});

test("the marker regex claims the summary marker on its own", () => {
  // The summary carries a reviewed-sha stamp too, so a regex that missed the
  // bedrock-reviewer marker would still appear to work until head_sha resolved
  // empty and the stamp was omitted.
  assert.ok(ANY_MARKER_RE.test("## Pull request overview\n<!-- bedrock-reviewer -->"));
});

test("the marker regex does not claim another reviewer's comments", () => {
  // The Codex reviewer also posts as github-actions[bot], so the marker is the
  // only thing separating the two. Claiming an unmarked bot comment would let
  // this workflow delete the other reviewer's threads.
  for (const body of [
    "issue: something is wrong",
    "<!-- codex-reviewer -->",
    "<!-- some-other-tool:fp:abc -->",
    "",
  ]) {
    assert.ok(!ANY_MARKER_RE.test(body), `must not claim: ${JSON.stringify(body)}`);
  }
});

// --- thread preservation ------------------------------------------------------

const finding = (fp) => ({ fp, path: "src/app.py", line: 40 });

test("a finding restated this run keeps its thread, whichever bucket it lands in", () => {
  // The bucket a finding is presented in (inline thread, minor note, non-diff
  // note, or dropped by a confidence floor) must not decide whether its thread
  // survives: only whether the claim was restated at all.
  const existing = new Set(["aaa", "bbb", "ccc"]);
  const asserted = assertedFingerprints([finding("aaa"), finding("ccc")], existing, new Set());
  assert.deepEqual([...asserted].sort(), ["aaa", "ccc"]);
  assert.ok(!asserted.has("bbb"), "a claim nobody restated stays a deletion candidate");
});

test("a thread that absorbed a reworded variant is kept, not deleted", () => {
  // The variant reconcile drops the new candidate to avoid a duplicate. If the
  // thread it reconciled into were not marked, the orphan sweep would delete it
  // on the same run and the claim would vanish entirely.
  const asserted = assertedFingerprints([], new Set(["aaa"]), new Set(["aaa"]));
  assert.ok(asserted.has("aaa"));
});

test("a finding with no matching thread does not invent one", () => {
  const asserted = assertedFingerprints([finding("zzz")], new Set(["aaa"]), new Set());
  assert.equal(asserted.size, 0);
});

test("a finding with no fingerprint is ignored rather than throwing", () => {
  const asserted = assertedFingerprints(
    [{ path: "a.py", line: 1 }, { fp: "", path: "a.py", line: 2 }], new Set(["aaa"]), new Set());
  assert.equal(asserted.size, 0);
});

test("no findings at all leaves every thread a deletion candidate", () => {
  // A run that legitimately finds nothing must still be able to clean up, but
  // only via the sticky rule, which is tested separately.
  assert.equal(assertedFingerprints([], new Set(["aaa", "bbb"]), new Set()).size, 0);
});

// --- line coercion -----------------------------------------------------------

test("parseLine accepts a real line number from either JSON type", () => {
  // The prompt asks for a number but cannot enforce it. A string line silently
  // failed the commentable-line Set lookup, demoting the finding to a summary
  // bullet even when its line was in the diff.
  assert.equal(parseLine(42), 42);
  assert.equal(parseLine("42"), 42);
  assert.equal(parseLine(" 42 "), 42);
});

test("parseLine rejects anything that is not a usable 1-based line", () => {
  for (const bad of [0, -1, 1.5, "", "abc", null, undefined, NaN, {}, []]) {
    assert.equal(parseLine(bad), 0, `parseLine(${JSON.stringify(bad)}) must be 0`);
  }
});

test("parseLine makes the moved-or-not decision type-independent", () => {
  // The move path deletes and re-posts, which notifies the author and resets the
  // thread. A number-versus-string mismatch would classify an unmoved finding as
  // a move on every single run.
  assert.equal(parseLine("40") === parseLine(40), true);
});
