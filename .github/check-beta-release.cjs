// Exercise the Deploy beta workflow's admission, environment, secret and production-isolation contracts.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { load } = createRequire(
  path.resolve(__dirname, "../server/package.json"),
)("js-yaml");
const workflow = load(
  fs.readFileSync(path.join(__dirname, "workflows/deploy-beta.yml"), "utf8"),
);
assert.equal(workflow.name, "Deploy beta");
assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
const inputs = workflow.on.workflow_dispatch.inputs;
assert.equal(inputs["dry-run"].default, true, "Dry run must be the default");
assert.deepEqual(inputs.action.options, ["release", "rollout", "withdraw"]);
assert.deepEqual(workflow.permissions, {});
assert.equal(workflow.concurrency.group, "frameleaf-beta-release-promotion");
assert.equal(workflow.concurrency["cancel-in-progress"], false);

const repository = "Frameleaf/frameleaf-app";
const admitted = (
  job,
  { ref, action = "release", dryRun = false, repo = repository },
) =>
  vm.runInNewContext(
    workflow.jobs[job].if
      .replace(/^\$\{\{|\}\}$/g, "")
      .replaceAll("inputs.dry-run", 'inputs["dry-run"]'),
    {
      github: { repository: repo, ref },
      inputs: { action, "dry-run": dryRun },
    },
  );
let cases = 0;
for (const [job, ref, action, dryRun, allowed] of [
  ["candidate", "refs/heads/main", "release", false, true],
  ["candidate", "refs/heads/main", "release", true, true],
  ["candidate", "refs/heads/feature", "release", true, true],
  ["candidate", "refs/heads/feature", "release", false, false],
  ["candidate", "refs/heads/main", "withdraw", false, false],
  ["release", "refs/heads/main", "release", false, true],
  ["release", "refs/heads/main", "release", true, false],
  ["release", "refs/heads/feature", "release", false, false],
  ["release", "refs/heads/main", "rollout", false, false],
  ["flags-plan", "refs/heads/feature", "withdraw", true, true],
  ["flags-plan", "refs/heads/main", "release", false, false],
  ["flags", "refs/heads/main", "withdraw", false, true],
  ["flags", "refs/heads/main", "rollout", false, true],
  ["flags", "refs/heads/main", "withdraw", true, false],
  ["flags", "refs/heads/feature", "withdraw", false, false],
  ["flags", "refs/heads/main", "release", false, false],
  ["release", "refs/heads/main", "release", "false", true],
  ["release", "refs/heads/main", "release", "true", false],
  ["flags", "refs/heads/main", "withdraw", "false", true],
  ["flags", "refs/heads/main", "withdraw", "true", false],
  ["preflight", "refs/heads/main", "release", true, true],
  ["preflight", "refs/heads/main", "release", false, true],
  ["preflight", "refs/heads/feature", "release", true, false],
  ["preflight", "refs/heads/main", "withdraw", false, false],
]) {
  assert.equal(
    admitted(job, { ref, action, dryRun }),
    allowed,
    `${job} ${ref} ${action} dry-run=${dryRun}`,
  );
  assert.equal(
    admitted(job, { ref, action, dryRun, repo: "attacker/frameleaf-app" }),
    false,
  );
  cases++;
}

// Only the production environment's jobs see the signing key, and only through the environment.
for (const [id, job] of Object.entries(workflow.jobs)) {
  const text = JSON.stringify(job);
  const writes = Object.values(job.permissions ?? {}).includes("write");
  if (job.uses && text.includes("secrets.")) {
    const needs = [job.needs ?? []].flat();
    assert(needs.length > 0, `${id}: must follow verification`);
    for (const need of needs)
      assert.equal(
        workflow.jobs[need]?.environment,
        "production",
        `${id}: passes secrets only after production jobs`,
      );
    for (const [name, value] of Object.entries(job.secrets ?? {}))
      if (name.startsWith("COSIGN_"))
        assert(
          job.uses === "./.github/workflows/mirror-images.yml" &&
            value === `\${{ secrets.${name} }}`,
          `${id}: passes the signing key only to the mirror, by name`,
        );
    assert.doesNotMatch(
      JSON.stringify(job.with ?? {}),
      /COSIGN_/,
      `${id}: passes the signing key as an input`,
    );
  } else if (text.includes("secrets.") || writes) {
    assert.equal(
      job.environment,
      "production",
      `${id}: writes and secrets need the production environment`,
    );
    assert(job.needs, `${id}: must follow verification`);
  }
  for (const step of job.steps ?? []) {
    assert.doesNotMatch(
      step.run ?? "",
      /secrets\.|COSIGN_(?:PRIVATE_KEY|PASSWORD)|\$\{\{\s*inputs/,
      `${id}: a secret or input is interpolated into a script`,
    );
    if (step.uses?.startsWith("actions/checkout@"))
      assert.equal(step.with["persist-credentials"], false);
  }
}

const release = workflow.jobs.release;
assert.deepEqual(release.needs, ["candidate", "deploy-test", "preflight"]);
const promote = release.steps.at(-1);
assert.equal(promote.run, "node .github/frameleaf-release.cjs release");
assert.equal(promote.env.RELEASE_CHANNEL, "beta");
assert.equal(promote.env.SIGN, "1");
assert.equal(
  promote.env.COSIGN_PRIVATE_KEY,
  "${{ secrets.COSIGN_PRIVATE_KEY }}",
);
assert.equal(promote.env.COSIGN_PASSWORD, "${{ secrets.COSIGN_PASSWORD }}");

assert.equal(
  workflow.jobs["flags-plan"].steps.at(-1).env.RELEASE_CHANNEL,
  "beta",
);
assert.equal(workflow.jobs["flags-plan"].steps.at(-1).env.DRY_RUN, "true");
assert.equal(workflow.jobs.flags.steps.at(-1).env.RELEASE_CHANNEL, "beta");

// Beta mirror must only mirror the beta tag + :beta, never production release-variants.
const mirror = workflow.jobs.mirror;
assert.equal(mirror.uses, "./.github/workflows/mirror-images.yml");
assert.equal(mirror.with["release-variants"], undefined);
assert.equal(
  mirror.with["beta-tag"],
  "${{ needs.release.outputs.tag || needs.flags.outputs.tag }}",
);

console.log(
  `Deploy beta admission (${cases} cases), environment, secret and production-isolation contracts passed.`,
);
