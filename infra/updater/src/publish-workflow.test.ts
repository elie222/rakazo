import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflowsDir = path.resolve(import.meta.dirname, "../../../.github/workflows");
const workflowText = readFileSync(path.join(workflowsDir, "publish-server-image.yml"), "utf8");
const publisherDir = path.resolve(workflowsDir, "../actions/publish-image");
const publisherText = readFileSync(path.join(publisherDir, "action.yml"), "utf8");
const scannerText = readFileSync(
  path.resolve(workflowsDir, "../actions/setup-trivy/action.yml"),
  "utf8",
);
interface WorkflowStep {
  id?: string;
  if?: string;
  uses?: string;
  "continue-on-error"?: boolean;
  run?: string;
  with?: Record<string, unknown>;
}
interface WorkflowJob {
  if?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  uses?: string;
  "runs-on"?: string;
  permissions?: Record<string, string>;
  strategy?: { matrix?: { arch?: string[]; include?: Array<Record<string, string>> } };
  steps: WorkflowStep[];
  concurrency?: { group: string; queue?: string; "cancel-in-progress": boolean };
}

const workflow = parse(workflowText) as {
  concurrency: { group: string; "cancel-in-progress": string };
  on: Record<string, { branches?: string[]; tags?: string[] } | null>;
  jobs: {
    validate: WorkflowJob;
    check: WorkflowJob;
    build: WorkflowJob;
    "build-depot": WorkflowJob;
    publish: WorkflowJob;
  };
};
const ci = parse(readFileSync(path.join(workflowsDir, "ci.yml"), "utf8")) as {
  concurrency: { group: string; "cancel-in-progress": string };
  jobs: Record<string, WorkflowJob>;
};
const publisher = parse(publisherText) as { runs: { steps: WorkflowStep[] } };
const nativeAction = "./.github/actions/build-native-image";
const nativeText = readFileSync(
  path.join(workflowsDir, "../actions/build-native-image/action.yml"),
  "utf8",
);
const native = parse(nativeText) as { runs: { steps: WorkflowStep[] } };
const publicationAction = "./.github/actions/publish-image";

describe("server image publish workflow", () => {
  it("builds every architecture natively instead of emulating arm64", () => {
    expect(workflowText).not.toContain("setup-qemu-action");
    const build = workflow.jobs.build;
    expect(build["runs-on"]).toContain("matrix.runner");
    expect(build.strategy?.matrix?.arch).toEqual(["amd64", "arm64"]);
    const runners = Object.fromEntries(
      (build.strategy?.matrix?.include ?? [])
        .filter((entry) => entry.arch !== undefined)
        .map((entry) => [entry.arch, entry.runner]),
    );
    expect(runners).toEqual({ amd64: "ubuntu-latest", arm64: "ubuntu-24.04-arm" });
  });

  it("publishes Depot images in their build job and combines native architecture builds separately", () => {
    const depot = workflow.jobs["build-depot"];
    expect(depot.steps.some((step) => step.uses === publicationAction)).toBe(true);
    expect(depot.steps.some((step) => step.uses?.startsWith("actions/upload-artifact@"))).toBe(
      false,
    );
    expect(depot.permissions?.attestations).toBe("write");
    const publish = workflow.jobs.publish;
    expect(publish.needs).toEqual(["build"]);
    expect(publish.if).toContain("needs.build.result == 'success'");
    expect(publish.steps.some((step) => step.uses === publicationAction)).toBe(true);
    expect(publish.permissions?.attestations).toBe("write");
    expect(workflowText).toContain("push-by-digest=true");
    const manifest = publisher.runs.steps.findIndex((step) =>
      step.run?.includes('"$ACTION_PATH/publish.sh"'),
    );
    const attest = publisher.runs.steps.findIndex((step) =>
      step.uses?.startsWith("actions/attest-build-provenance@"),
    );
    expect(manifest).toBeGreaterThanOrEqual(0);
    expect(attest).toBeGreaterThan(manifest);
  });

  it("builds on Depot only when the repository names a project, and never for pull requests", () => {
    const depot = workflow.jobs["build-depot"];
    expect(depot.needs).toEqual(["check"]);
    expect(depot.if).toContain("github.event_name != 'pull_request'");
    expect(depot.if).toContain("needs.check.outputs.should_build == 'true'");
    expect(depot.if).toContain("vars.DEPOT_PROJECT_ID != ''");
    expect(workflow.jobs.build.if).toContain("github.event_name != 'pull_request'");
    expect(workflow.jobs.build.if).toContain("needs.check.outputs.should_build == 'true'");
    expect(workflow.jobs.build.if).toContain("vars.DEPOT_PROJECT_ID == ''");
    expect(depot.permissions?.["id-token"]).toBe("write");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: this is the literal workflow expression
    expect(workflowText).toContain("project: ${{ vars.DEPOT_PROJECT_ID }}");
  });

  it("names a non-release tag for every multi-platform Depot build", () => {
    // Depot builds each platform on its own machine, then buildx pushes the merged index to the
    // output name. Without a tag there, buildx fills in :latest and moves it to unreleased code.
    const outputs = [...Object.values(workflow.jobs), ...Object.values(ci.jobs)]
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.uses?.startsWith("depot/build-push-action@"))
      .filter((step) => String(step.with?.platforms).includes(","))
      .map((step) => String(step.with?.outputs));
    expect(outputs).toHaveLength(1);
    for (const output of outputs) {
      expect(output).toMatch(/,name=[^,]+:unchecked,/);
    }
    // The checked publication alone applies the tags people and the updater install from.
    expect(publisherText).not.toContain("unchecked");
  });

  it("rebuilds on GitHub's runners when a Depot build fails", () => {
    const depot = workflow.jobs["build-depot"];
    const build = depot.steps.find((step) => step.uses?.startsWith("depot/build-push-action@"));
    expect(build?.id).toBe("build");
    expect(build?.["continue-on-error"]).toBe(true);
    // Every step after the Depot build either reports its outcome or runs only on success.
    const after = depot.steps.slice(depot.steps.indexOf(build as WorkflowStep) + 1);
    for (const step of after.filter((step) => step.id !== "depot")) {
      expect(step.if).toContain("steps.build.outcome == 'success'");
    }
    expect(Object.keys(depot.outputs ?? {}).sort()).toEqual(["app", "computer", "updater"]);
    const fallback = workflow.jobs.build;
    expect(fallback.needs).toEqual(["check", "build-depot"]);
    expect(fallback.if).toContain("!cancelled()");
    expect(fallback.if).toContain("contains(needs.build-depot.outputs.*, 'failed')");
  });

  it("checks credentials before publishing Depot tags or making native digests available", () => {
    const nativeSteps = native.runs.steps;
    const nativeScan = nativeSteps.findIndex((step) =>
      step.run?.includes("check-image.sh /tmp/rootfs.tar"),
    );
    const upload = workflow.jobs.build.steps.findIndex((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    );
    expect(nativeScan).toBeGreaterThanOrEqual(0);
    const nativeBuild = nativeSteps.find((step) => step.id === "build");
    expect(nativeBuild?.with?.outputs).toContain("type=tar,dest=/tmp/rootfs.tar");
    const buildIndex = workflow.jobs.build.steps.findIndex((step) => step.uses === nativeAction);
    expect(buildIndex).toBeGreaterThanOrEqual(0);
    expect(upload).toBeGreaterThan(buildIndex);
    expect(nativeSteps.at(-1)?.run).toContain("check-image.sh");
    const depotSteps = workflow.jobs["build-depot"].steps;
    const depotScan = depotSteps.findIndex((step) => step.run?.includes("check-image.sh"));
    const publish = depotSteps.findIndex((step) => step.uses === publicationAction);
    expect(depotScan).toBeGreaterThanOrEqual(0);
    expect(depotSteps[depotScan]?.run).toContain("for platform in linux/amd64 linux/arm64; do");
    expect(publish).toBeGreaterThan(depotScan);
  });

  it("gates production on tests and the scanned AMD64 app independently of multi-arch publication", () => {
    expect(workflow.on.push).toEqual({ tags: ["v*"] });
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    expect(workflow.on.schedule).toEqual([{ cron: "37 */2 * * *" }]);
    expect(workflow.jobs.check.if).toBe("github.event_name != 'pull_request'");
    expect(workflow.concurrency.group).toContain("github.ref == 'refs/heads/main'");
    const production = ci.jobs["production-image"];
    expect(production?.if).toContain("github.event_name == 'push'");
    expect(production?.if).toContain("github.ref == 'refs/heads/main'");
    expect(production?.if).toContain("vars.PRODUCTION_DEPLOY_ENABLED == 'true'");
    const steps = production?.steps ?? [];
    const build = steps.findIndex((step) => step.uses === nativeAction);
    expect(steps[build]?.with).toMatchObject({ name: "app", arch: "amd64" });
    const tag = steps.findIndex((step) => step.run?.includes("cloud-amd64-$GITHUB_SHA"));
    expect(tag).toBeGreaterThan(build);
    expect(steps[tag]?.run).toContain('"$IMAGE@$DIGEST"');
    expect(ci.jobs["deploy-production"]?.needs).toEqual(["tests", "production-image"]);
    expect(ci.jobs["publish-mobile-update"]?.needs).toBe("tests");
    expect(ci.jobs.tests?.uses).toBe("./.github/workflows/test-suites.yml");
  });

  it("keeps a whole main push running while newer pushes replace only the waiting run", () => {
    for (const concurrency of [ci.concurrency, workflow.concurrency]) {
      expect(concurrency.group).toContain("github.run_id");
      expect(concurrency.group).toContain("github.event.pull_request.number");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
      expect(concurrency["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
    }
    expect(ci.concurrency.group).toContain("github.run_attempt == '1' && 'main'");
    expect(ci.concurrency).not.toHaveProperty("queue");
    expect(ci.jobs).not.toHaveProperty("publish-server-image");
    for (const job of [
      ci.jobs["deploy-production"],
      ci.jobs["publish-mobile-update"],
      workflow.jobs["build-depot"],
      workflow.jobs.publish,
    ]) {
      expect(job?.concurrency?.queue).toBe("max");
      expect(job?.concurrency?.["cancel-in-progress"]).toBe(false);
    }
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
    expect(workflow.jobs["build-depot"].concurrency?.group).toBe(
      "publish-image-${{ matrix.name }}",
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
    expect(workflow.jobs.publish.concurrency?.group).toBe("publish-image-${{ matrix.name }}");
  });

  it("sends the tested commit to the production launcher even when main moves", () => {
    const deploy = ci.jobs["deploy-production"];
    expect(deploy?.if).toContain("github.ref == 'refs/heads/main'");
    const steps = deploy?.steps ?? [];
    expect(steps.at(-1)?.run).toContain('"deploy-main $GITHUB_SHA"');
    for (const step of steps) {
      expect(step.if).toBeUndefined();
      expect(step.run ?? "").not.toContain("ls-remote");
    }
  });

  it("keeps pull requests read-only and external actions pinned to a commit", () => {
    const validate = workflow.jobs.validate;
    expect(validate.if).toBe("github.event_name == 'pull_request'");
    expect(validate.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs.publish.if).toContain("github.event_name != 'pull_request'");
    const build = validate.steps.find((step) => step.uses?.startsWith("docker/build-push-action@"));
    expect(build?.with?.push).toBe(false);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions cache scope
    const cacheScope = "scope=pr-${{ github.event.pull_request.number }}-${{ matrix.name }}";
    expect(build?.with?.["cache-from"]).toContain(cacheScope);
    expect(build?.with?.["cache-to"]).toContain(cacheScope);
    for (const text of [workflowText, nativeText, publisherText, scannerText]) {
      for (const match of text.matchAll(/uses:\s+([^\s#]+)/g)) {
        if (
          match[1] === nativeAction ||
          match[1] === publicationAction ||
          match[1] === "./.github/actions/setup-trivy"
        )
          continue;
        expect(match[1], match[1]).toMatch(/@[0-9a-f]{40}$/);
      }
    }
  });
});
