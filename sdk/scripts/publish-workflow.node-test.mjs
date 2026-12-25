import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

const workflow = parse(readFileSync(new URL("../../.github/workflows/sdk-release.yml", import.meta.url), "utf8"));
const requestWorkflow = parse(readFileSync(new URL("../../.github/workflows/sdk-release-request.yml", import.meta.url), "utf8"));

function stepIndex(job, name) {
  return job.steps.findIndex((step) => step.name === name);
}

const sourceSha = "a".repeat(40);
const movedSha = "b".repeat(40);
const tagSha = "c".repeat(40);
const mainSha = "d".repeat(40);

/** Runs the workflow's own authorization script against canned GitHub API responses. */
function runAuthorization({ refType = "branch", refName = "release/v0.1.0", eventSha = sourceSha, ref, tag, mainStatus = "ahead" }) {
  const directory = mkdtempSync(join(tmpdir(), "pons-authorize-"));
  try {
    const output = join(directory, "output");
    writeFileSync(output, "");
    mkdirSync(join(directory, "pons-sdk-release-request"));
    writeFileSync(join(directory, "pons-sdk-release-request/release-request.json"), JSON.stringify({ refType, refName, sourceSha }));
    const responses = {
      [`api repos/owner/repo/git/ref/${refType === "branch" ? "heads" : "tags"}/${refName}`]: JSON.stringify({ object: ref }),
      [`api repos/owner/repo/git/tags/${tagSha}`]: JSON.stringify({ object: tag }),
      "api --method GET repos/owner/repo/commits -f sha=main -f per_page=1 --jq .[0].sha": mainSha,
      [`api repos/owner/repo/compare/${sourceSha}...${mainSha} --jq .status`]: mainStatus,
    };
    const cases = Object.entries(responses).map(([call, response]) => `  '${call}') echo '${response}' ;;`);
    writeFileSync(join(directory, "gh"), ["#!/bin/bash", 'case "$*" in', ...cases, '  *) echo "unexpected gh $*" >&2; exit 97 ;;', "esac", ""].join("\n"), { mode: 0o755 });
    const script = workflow.jobs.authorize.steps.find((step) => step.id === "authorize").run;
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        PATH: `${directory}${delimiter}${process.env.PATH}`,
        RUNNER_TEMP: directory, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: "owner/repo", EVENT_SOURCE_SHA: eventSha,
      },
    });
    assert.ifError(result.error);
    return { status: result.status, stderr: result.stderr, output: readFileSync(output, "utf8") };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

test("separates unprivileged release requests from the trusted publisher", () => {
  assert.deepEqual(requestWorkflow.on.push.branches, ["release/v*"]);
  assert.deepEqual(requestWorkflow.on.push.tags, ["v*"]);
  assert.deepEqual(requestWorkflow.permissions, { contents: "read" });
  assert.deepEqual(workflow.permissions, { actions: "read", contents: "read" });
  assert.deepEqual(workflow.jobs.authorize.permissions, { actions: "read", contents: "read" });
  assert.equal(workflow.jobs.publish.needs, "authorize");
  assert.deepEqual(workflow.jobs.publish.permissions, { contents: "read", packages: "write" });
  assert.deepEqual(
    Object.entries(workflow.jobs)
      .filter(([, job]) => job.permissions?.packages === "write")
      .map(([name]) => name),
    ["publish"],
  );
});

test("fully authorizes the exact release ref before package-write execution", () => {
  const authorization = workflow.jobs.authorize.steps.find((step) => step.id === "authorize").run;
  const checks = [
    'test "$source_sha" = "$EVENT_SOURCE_SHA"',
    'ref_path="heads/${ref_name}"',
    'ref_path="tags/${ref_name}"',
    'git/ref/${ref_path}',
    'while [ "$object_type" = tag ]',
    'test "$object_type" = commit',
    'test "$remote_sha" = "$source_sha"',
    'compare/${source_sha}...${main_sha}',
    'test "$main_status" = ahead || test "$main_status" = identical',
  ];
  for (const check of checks) assert.ok(authorization.includes(check), `missing authorization check: ${check}`);
  assert.match(workflow.jobs.authorize.if, /head_repository\.full_name == github\.repository/u);
  assert.equal(workflow.jobs.publish.steps[0].with.ref, "${{ needs.authorize.outputs.source_sha }}");
});

test("authorizes only an unmoved ref whose commit is on main", () => {
  const branch = { ref: { type: "commit", sha: sourceSha } };
  const tag = { refType: "tag", refName: "v0.1.0", ref: { type: "tag", sha: tagSha }, tag: { type: "commit", sha: sourceSha } };
  for (const accepted of [branch, { ...branch, mainStatus: "identical" }, tag]) {
    const { refType = "branch", refName = "release/v0.1.0" } = accepted;
    assert.deepEqual(runAuthorization(accepted), {
      status: 0, stderr: "", output: `ref_type=${refType}\nref_name=${refName}\nsource_sha=${sourceSha}\n`,
    });
  }
  // Each case changes one fact of an accepted request.
  for (const [name, refused] of [
    ["request for another commit than the event", { ...branch, eventSha: movedSha }],
    ["moved branch", { ref: { type: "commit", sha: movedSha } }],
    ["moved tag", { ...tag, tag: { type: "commit", sha: movedSha } }],
    ["tag of a non-commit", { ...tag, tag: { type: "tree", sha: sourceSha } }],
    ["commit not on main", { ...branch, mainStatus: "diverged" }],
  ]) {
    // `test` exits 1 silently; an unexpected API call or a missing tool would not.
    assert.deepEqual(runAuthorization(refused), { status: 1, stderr: "", output: "" }, name);
  }
});

test("validates provenance and immutable targets before publishing", () => {
  const publish = workflow.jobs.publish;
  assert.deepEqual(publish.concurrency, {
    group: "pons-sdk-publish",
    queue: "max",
    "cancel-in-progress": false,
  });
  const order = ["Verify final release matches the published release candidate", "Set published version", "Run package publication checks for the selected version", "Prepare immutable SDK publication evidence", "Publish the prepared immutable SDK tarball", "Verify package remains public", "Archive SDK publication evidence"].map(name => {
    const index = stepIndex(publish, name);
    assert.ok(index >= 0, `missing step: ${name}`);
    return index;
  });
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  const provenance = publish.steps[order[0]];
  assert.equal(provenance.if, "needs.authorize.outputs.ref_type == 'tag'");
  assert.equal(provenance.run, 'node scripts/release-provenance.mjs "${{ needs.authorize.outputs.source_sha }}" && git merge-base --is-ancestor HEAD origin/main');
  const containment = publish.steps[stepIndex(publish, "Verify release candidate is contained in main")];
  assert.equal(containment.if, "needs.authorize.outputs.ref_type == 'branch'");
  assert.equal(containment.run, "git merge-base --is-ancestor HEAD origin/main");
  assert.equal(publish.steps[order[2]].run, "npm run prepublishOnly");
  assert.equal(publish.steps[order[6]].if, "always()");
  const tooling = publish.steps.find(step => step.with?.path === ".release-tools");
  assert.equal(tooling.with.ref, "main");
  for (const index of [order[3], order[4]]) assert.ok(publish.steps[index].run.includes('${GITHUB_WORKSPACE}/.release-tools/sdk/scripts/artifacts/sdk-publish.mjs'));
  const releaseStep = publish.steps.find((step) => step.id === "release");
  assert.equal(releaseStep.env.RELEASE_SOURCE_SHA, "${{ needs.authorize.outputs.source_sha }}");
  assert.equal(releaseStep.env.RELEASE_REF_NAME, "${{ needs.authorize.outputs.ref_name }}");
  assert.equal(releaseStep.env.RELEASE_REF_TYPE, "${{ needs.authorize.outputs.ref_type }}");
  assert.equal(releaseStep.env.GITHUB_REF_NAME, undefined);
  assert.equal(releaseStep.env.GITHUB_REF_TYPE, undefined);
});
