// Unit tests for the trigger classification in bedrock-pr-review.yml.
//
// The `Classify trigger` step decides whether a comment drives the reviewer at
// all, and both commands it can reach are privileged: dismiss deletes findings,
// and on-demand spends against the caller's Bedrock role while bypassing the
// debounce and already-reviewed gates. That makes the author-association gate a
// security boundary, so it is tested rather than reasoned about.
//
// The step's bash is extracted verbatim from the workflow at test time and run
// with a temp GITHUB_OUTPUT, so the workflow file is the only copy.

import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import test from "node:test";

const WORKFLOW = new URL("../.github/workflows/bedrock-pr-review.yml", import.meta.url);
const source = readFileSync(WORKFLOW, "utf8");

// Pull one step's `run:` block scalar out of the YAML and dedent it.
function extractRun(stepName) {
  const lines = source.split("\n");
  const stepAt = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  if (stepAt < 0) throw new Error(`step not found: ${stepName}`);
  const runAt = lines.findIndex((l, i) => i > stepAt && /^\s*run:\s*\|\s*$/.test(l));
  if (runAt < 0) throw new Error(`no 'run: |' block in step: ${stepName}`);
  const indent = lines[runAt].search(/\S/) + 2;
  const body = [];
  for (let i = runAt + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") { body.push(""); continue; }
    if (line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

const CLASSIFY = extractRun("Classify trigger");

// Run the step and return what it wrote to GITHUB_OUTPUT.
function classify(env) {
  const dir = mkdtempSync(join(tmpdir(), "trigger-"));
  const outputPath = join(dir, "github_output");
  try {
    execFileSync("bash", ["-c", CLASSIFY], {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: outputPath,
        TRIGGER_PHRASE: "@bedrock-review",
        ...env,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = {};
    for (const line of readFileSync(outputPath, "utf8").split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) parsed[line.slice(0, eq)] = line.slice(eq + 1);
    }
    return parsed;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const comment = (body, association, extra = {}) => ({
  EVENT_NAME: "issue_comment",
  IS_PR_COMMENT: "true",
  COMMENT_BODY: body,
  COMMENT_ASSOCIATION: association,
  ...extra,
});

// --- automatic review ---------------------------------------------------------

test("a pull_request event is always an automatic review", () => {
  const out = classify({ EVENT_NAME: "pull_request" });
  assert.equal(out.command, "review");
  assert.equal(out.eligible, "true");
});

test("a pull_request event needs no comment fields at all", () => {
  // github.event.comment.* is absent on pull_request, so every comment-shaped
  // env var arrives empty. That must not be read as a denied command.
  const out = classify({
    EVENT_NAME: "pull_request", COMMENT_BODY: "", COMMENT_ASSOCIATION: "", IS_PR_COMMENT: "false",
  });
  assert.equal(out.command, "review");
  assert.equal(out.denied, "");
});

// --- the author-association gate ----------------------------------------------

for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
  test(`a ${association} can request an on-demand review`, () => {
    const out = classify(comment("please look again @bedrock-review", association));
    assert.equal(out.command, "on-demand");
    assert.equal(out.eligible, "true");
    assert.equal(out.denied, "");
  });

  test(`a ${association} can dismiss`, () => {
    const out = classify(comment("@bedrock-review dismiss", association));
    assert.equal(out.command, "dismiss");
    assert.equal(out.eligible, "false", "dismiss must not fall through into a review");
  });
}

for (const association of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "MANNEQUIN", ""]) {
  test(`a commenter with association "${association}" cannot request a review`, () => {
    // Anyone can comment on a PR. Without this gate a drive-by commenter could
    // drive unbounded Bedrock spend against the repo owner's AWS account.
    const out = classify(comment("@bedrock-review", association));
    assert.equal(out.command, "ignore");
    assert.equal(out.eligible, "false");
    assert.equal(out.denied, association || "NONE");
  });

  test(`a commenter with association "${association}" cannot dismiss`, () => {
    // And could otherwise delete every finding on every open PR.
    const out = classify(comment("@bedrock-review dismiss", association));
    assert.equal(out.command, "ignore");
    assert.equal(out.denied, association || "NONE");
  });
}

test("a missing association is treated as no access, not as owner", () => {
  const out = classify({
    EVENT_NAME: "issue_comment", IS_PR_COMMENT: "true", COMMENT_BODY: "@bedrock-review dismiss",
  });
  assert.equal(out.command, "ignore");
  assert.equal(out.denied, "NONE");
});

// --- phrase matching ----------------------------------------------------------

test("a comment without the trigger phrase is ignored, and is not a denial", () => {
  const out = classify(comment("looks good to me", "OWNER"));
  assert.equal(out.command, "ignore");
  assert.equal(out.denied, "", "no phrase is not an access failure and must not be reported as one");
});

test("dismiss wins over review when both readings are possible", () => {
  const out = classify(comment("@bedrock-review dismiss please", "OWNER"));
  assert.equal(out.command, "dismiss");
});

test("an issue_comment on a plain issue is ignored", () => {
  // issue_comment fires for issues as well as PRs; there is no PR to review.
  const out = classify(comment("@bedrock-review", "OWNER", { IS_PR_COMMENT: "false" }));
  assert.equal(out.command, "ignore");
});

test("a review comment on the diff is eligible without the issue.pull_request marker", () => {
  // pull_request_review_comment has no github.event.issue, so IS_PR_COMMENT is
  // false there and must not be consulted.
  const out = classify({
    EVENT_NAME: "pull_request_review_comment",
    IS_PR_COMMENT: "false",
    COMMENT_BODY: "@bedrock-review",
    COMMENT_ASSOCIATION: "MEMBER",
  });
  assert.equal(out.command, "on-demand");
});

test("an empty trigger phrase disables the commands rather than matching everything", () => {
  const out = classify({ ...comment("anything at all", "OWNER"), TRIGGER_PHRASE: "" });
  assert.equal(out.command, "ignore");
});

test("the phrase is matched literally, not as a pattern", () => {
  // grep -F, so a phrase containing regex metacharacters still matches itself
  // and nothing else.
  const withMeta = { ...comment("ping @bedrock.review now", "OWNER"), TRIGGER_PHRASE: "@bedrock.review" };
  assert.equal(classify(withMeta).command, "on-demand");
  const literal = { ...comment("ping @bedrockXreview now", "OWNER"), TRIGGER_PHRASE: "@bedrock.review" };
  assert.equal(classify(literal).command, "ignore", "'.' must not match an arbitrary character");
});

test("a comment body cannot inject shell through the classifier", () => {
  // The body is a hostile string: it reaches the step through env, never
  // interpolated into the script. If it were interpolated, this would run
  // `touch` and the classifier would report something other than a clean ignore.
  const hostile = '"; touch /tmp/bedrock-review-pwned; echo "';
  const out = classify(comment(hostile, "OWNER"));
  assert.equal(out.command, "ignore");
  assert.equal(out.eligible, "false");
});
