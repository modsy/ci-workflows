// Unit tests for the adjudication verdict-application script in
// bedrock-pr-review.yml.
//
// This script decides which candidate findings survive verification, so a bug
// here silently loses real findings. The Python is extracted verbatim from the
// workflow at test time and run against fixtures, so the workflow file is the
// only copy.

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import test from "node:test";

const WORKFLOW = new URL("../.github/workflows/bedrock-pr-review.yml", import.meta.url);
const source = readFileSync(WORKFLOW, "utf8");

// The "Adjudicate findings" step has two heredoc'd Python blocks: the prompt
// builder, then the verdict applier. Take the one that applies verdicts.
function extractApplier() {
  const step = source.slice(source.indexOf("- name: Adjudicate findings"));
  const blocks = [...step.matchAll(/<<'PY'\n([\s\S]*?)\n\s*PY\n/g)].map((m) => m[1]);
  // Both blocks mention "verdicts" (the builder describes the response format),
  // so key on something only the applier has.
  const applier = blocks.find((b) => b.includes("by_id") && b.includes("adj_path"));
  if (!applier) throw new Error("verdict applier block not found in bedrock-pr-review.yml");
  const indent = applier.match(/^\s*/)[0].length;
  return applier.split("\n").map((l) => l.slice(indent)).join("\n");
}

const APPLIER = extractApplier();

function apply(review, adjudicatorOutput) {
  const dir = mkdtempSync(join(tmpdir(), "adj-"));
  const reviewPath = join(dir, "review.json");
  const adjPath = join(dir, "adj.md");
  const scriptPath = join(dir, "apply.py");
  try {
    writeFileSync(reviewPath, JSON.stringify(review));
    writeFileSync(adjPath, adjudicatorOutput);
    writeFileSync(scriptPath, APPLIER);
    const stdout = execFileSync("python3", [scriptPath, reviewPath, adjPath], {
      env: { ...process.env, RUNNER_TEMP: dir },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { review: JSON.parse(readFileSync(reviewPath, "utf8")), stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function applyExpectingFailure(review, adjudicatorOutput) {
  try {
    apply(review, adjudicatorOutput);
  } catch (e) {
    return e;
  }
  throw new Error("expected the applier to exit non-zero");
}

const candidate = (id, extra = {}) => ({
  _adj_id: id, path: "src/app.py", line: 40, severity: "suggestion",
  confidence: "medium", body: `finding ${id}`, ...extra,
});

const verdicts = (list) =>
  `preamble\nBEGIN_ADJUDICATION_JSON\n${JSON.stringify({ verdicts: list })}\nEND_ADJUDICATION_JSON\ntrailer`;

// --- keep and drop ------------------------------------------------------------

test("a dropped candidate is removed and a kept one survives", () => {
  const { review } = apply(
    { verdict: "COMMENT", summary: "s", comments: [candidate("c0"), candidate("c1")] },
    verdicts([
      { id: "c0", keep: false, reason: "speculative" },
      { id: "c1", keep: true, reason: "real" },
    ])
  );
  assert.equal(review.comments.length, 1);
  assert.equal(review.comments[0].body, "finding c1");
});

test("the drop reason is surfaced as a notice, never dropped silently", () => {
  const { stdout } = apply(
    { comments: [candidate("c0")] },
    verdicts([{ id: "c0", keep: false, reason: "excerpt shows the check already exists" }])
  );
  assert.match(stdout, /::notice::Adjudicator dropped src\/app\.py:40/);
  assert.match(stdout, /excerpt shows the check already exists/);
});

test("a candidate the judge did not rule on is kept, not lost", () => {
  // A truncated adjudicator response must not silently discard findings.
  const { review } = apply(
    { comments: [candidate("c0"), candidate("c1")] },
    verdicts([{ id: "c0", keep: true }])
  );
  assert.equal(review.comments.length, 2);
});

test("the internal adjudication id never reaches the posted finding", () => {
  const { review } = apply({ comments: [candidate("c0")] }, verdicts([{ id: "c0", keep: true }]));
  assert.ok(!("_adj_id" in review.comments[0]), "_adj_id must be stripped");
});

// --- rewriting and re-grading (the rescue path) -------------------------------

test("a rewritten body replaces the candidate's own wording", () => {
  const { review } = apply(
    { comments: [candidate("c0", { body: "verify that deposit_rate is right" })] },
    verdicts([{ id: "c0", keep: true, rewritten_body: "deposit_rate is hardcoded to 0.10" }])
  );
  assert.equal(review.comments[0].body, "deposit_rate is hardcoded to 0.10");
});

test("an explicit confidence from the judge overrides the worker's grade", () => {
  const { review } = apply(
    { comments: [candidate("c0", { confidence: "low" })] },
    verdicts([{ id: "c0", keep: true, confidence: "high" }])
  );
  assert.equal(review.comments[0].confidence, "high");
});

test("the judge can also grade a finding down", () => {
  const { review } = apply(
    { comments: [candidate("c0", { confidence: "high" })] },
    verdicts([{ id: "c0", keep: true, confidence: "medium" }])
  );
  assert.equal(review.comments[0].confidence, "medium");
});

test("a rescued hedged finding is floored at medium so the confidence floor keeps it", () => {
  // This is the whole point of the rescue path: the judge rewrites a hedge into
  // an assertion. Leaving the worker's `low` grade would let the default medium
  // confidence floor discard exactly the finding adjudication just confirmed.
  const { review, stdout } = apply(
    { comments: [candidate("c0", { confidence: "low", body: "verify that X" })] },
    verdicts([{ id: "c0", keep: true, rewritten_body: "X returns a stale value" }])
  );
  assert.equal(review.comments[0].confidence, "medium");
  assert.match(stdout, /::notice::Re-graded src\/app\.py:40 to medium/);
});

test("the medium floor never demotes a high-confidence rewrite", () => {
  const { review } = apply(
    { comments: [candidate("c0", { confidence: "high" })] },
    verdicts([{ id: "c0", keep: true, rewritten_body: "asserted" }])
  );
  assert.equal(review.comments[0].confidence, "high");
});

test("a keep with no rewrite and no grade leaves the confidence untouched", () => {
  const { review } = apply(
    { comments: [candidate("c0", { confidence: "low" })] },
    verdicts([{ id: "c0", keep: true }])
  );
  assert.equal(review.comments[0].confidence, "low", "no rescue happened, so no re-grade");
});

test("a nonsense confidence from the judge is ignored rather than written through", () => {
  const { review } = apply(
    { comments: [candidate("c0", { confidence: "medium" })] },
    verdicts([{ id: "c0", keep: true, confidence: "extremely" }])
  );
  assert.equal(review.comments[0].confidence, "medium");
});

// --- parsing and fail-open ----------------------------------------------------

test("a bare JSON response without the markers is still parsed", () => {
  const { review } = apply(
    { comments: [candidate("c0")] },
    JSON.stringify({ verdicts: [{ id: "c0", keep: false, reason: "dup" }] })
  );
  assert.equal(review.comments.length, 0);
});

test("a fenced JSON response is still parsed", () => {
  const { review } = apply(
    { comments: [candidate("c0")] },
    "```json\n" + JSON.stringify({ verdicts: [{ id: "c0", keep: false, reason: "dup" }] }) + "\n```"
  );
  assert.equal(review.comments.length, 0);
});

test("unparseable output exits non-zero so the step's continue-on-error keeps every candidate", () => {
  // Fail-open is the contract: a broken adjudicator must cost precision, never
  // findings. Exiting non-zero leaves the unadjudicated review.json in place.
  applyExpectingFailure({ comments: [candidate("c0")] }, "I could not complete this task.");
});

test("an empty verdict list exits non-zero rather than dropping the whole review", () => {
  applyExpectingFailure({ comments: [candidate("c0")] }, verdicts([]));
});

test("a verdict with no id does not silently match a candidate", () => {
  const { review } = apply(
    { comments: [candidate("c0")] },
    verdicts([{ keep: false, reason: "no id" }])
  );
  assert.equal(review.comments.length, 1, "an unaddressed candidate is kept");
});

test("dropping every candidate is a legitimate outcome", () => {
  const { review, stdout } = apply(
    { verdict: "COMMENT", summary: "s", comments: [candidate("c0"), candidate("c1")] },
    verdicts([
      { id: "c0", keep: false, reason: "style" },
      { id: "c1", keep: false, reason: "duplicate" },
    ])
  );
  assert.deepEqual(review.comments, []);
  assert.equal(review.summary, "s", "the summary and verdict survive an all-drop");
  assert.match(stdout, /kept 0 of 2/);
});
