import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const COMPOSE = "docker compose --env-file .env -f infra/compose/docker-compose.prod.yml";
const APP_IMAGE = "ghcr.example.test/rakazo/app:local";
// Lists a service's containers with the label that marks the one-off ones `compose run` starts.
const PS = `${COMPOSE} ps --all --no-trunc --format {{.ID}} {{.Label "com.docker.compose.oneoff"}}`;
// Each rolled service gains one new container at a time, which must pass its health check before
// the old one it replaces stops; the rest of the stack is reconciled afterwards.
const RESTART_POLICIES =
  "docker inspect --format {{.Id}} {{.HostConfig.RestartPolicy.Name}} {{.State.Running}}";
const DRAIN_SIGNAL =
  'docker inspect --format {{index .Config.Labels "org.rakazo.run-drain-signal"}}';
const health = (name: string) =>
  `docker inspect --format {{.RestartCount}} {{.State.Status}}{{if .State.Health}} {{.State.Health.Status}}{{end}} ${name}`;
const startOne = (service: string, scale = 2, name = `${service}-new`) => [
  `${PS} ${service}`,
  `${COMPOSE} up -d --no-deps --no-recreate --no-start --scale ${service}=${scale} ${service}`,
  `${PS} ${service}`,
  `docker start ${name}`,
  health(name),
];
const liveContainers = [
  `${PS} api`,
  `${RESTART_POLICIES} api-old api-new`,
  `${PS} web`,
  `${RESTART_POLICIES} web-new`,
  `${PS} worker`,
  `${RESTART_POLICIES} worker-old worker-new`,
];
const rolloutSteps = (revision: string) => [
  // The image the running API uses, restored if the deploy fails.
  `${PS} api`,
  `${RESTART_POLICIES} api-old`,
  "docker inspect --format {{.Image}} api-old",
  `${COMPOSE} config --quiet`,
  `${COMPOSE} config`,
  `${COMPOSE} build --build-arg GIT_SHA=${revision}`,
  // No worker or API is still draining from an earlier deploy.
  `${PS} worker`,
  `${RESTART_POLICIES} worker-old`,
  `${PS} api`,
  `${RESTART_POLICIES} api-old`,
  // Only this container gets the database owner login; the old API keeps serving meanwhile.
  `${COMPOSE} config --services`,
  `${COMPOSE} run --rm -T -e RAKAZO_DEPLOYED_MIGRATIONS= migrate`,
  // The old API stops taking requests and lets its chat turns end instead of being stopped.
  `${PS} api`,
  `${RESTART_POLICIES} api-old`,
  `${PS} api`,
  ...startOne("api"),
  `${DRAIN_SIGNAL} api-old`,
  "docker update --restart no api-old",
  "docker kill --signal SIGUSR2 api-old",
  `${PS} web`,
  ...startOne("web"),
  "docker stop --time 30 web-old",
  "docker rm web-old",
  // The old worker is told to finish its jobs instead of being stopped.
  `${PS} worker`,
  `${RESTART_POLICIES} worker-old`,
  `${PS} worker`,
  `${RESTART_POLICIES} worker-old`,
  ...startOne("worker"),
  "docker update --restart no worker-old",
  "docker kill --signal SIGTERM worker-old",
  `${COMPOSE} up -d --no-deps --remove-orphans web`,
  ...liveContainers,
];
// After a healthy deploy, the deploy waits for the old worker and API to finish and removes them.
const finishDraining = [
  `${PS} worker`,
  `${RESTART_POLICIES} worker-old worker-new`,
  "docker stop worker-old",
  "docker rm worker-old",
  `${PS} api`,
  `${RESTART_POLICIES} api-old api-new`,
  "docker wait api-old",
  "docker stop --time 30 api-old",
  "docker rm api-old",
];
const temporaryDirectories: string[] = [];

let fixtureTemplate:
  | { root: string; repoRoot: string; bin: string; upstream: string; first: string }
  | undefined;

let activeDeploys = 0;
const deployQueue: (() => void)[] = [];
const MAX_CONCURRENT_DEPLOYS = 2;

afterAll(() => {
  if (fixtureTemplate) {
    rmSync(fixtureTemplate.root, { recursive: true, force: true });
    fixtureTemplate = undefined;
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function write(file: string, content: string, mode?: number) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mode) chmodSync(file, mode);
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commit(cwd: string, message: string) {
  write(path.join(cwd, "revision.txt"), `${message}\n`);
  git(cwd, "add", "revision.txt");
  git(
    cwd,
    "-c",
    "user.name=Example",
    "-c",
    "user.email=example@example.test",
    "commit",
    "-qm",
    message,
  );
  return git(cwd, "rev-parse", "HEAD");
}

function rollout(commands: string[]) {
  return commands
    .map((line) => line.split(" @ ")[0] ?? line)
    .filter(
      (line) =>
        / (config|build|up|ps) /.test(`${line} `) ||
        line.includes(" run --rm -T -e RAKAZO_DEPLOYED_MIGRATIONS=") ||
        /^docker (inspect|stop|rm|update|kill|wait|start) /.test(line),
    );
}

function ensureFixtureTemplate() {
  if (fixtureTemplate) return fixtureTemplate;
  const root = mkdtempSync(path.join(os.tmpdir(), "rakazo-deploy-template-"));
  const repoTemplate = path.join(root, "repo");
  const upstream = path.join(repoTemplate, "upstream");
  const checkout = path.join(repoTemplate, "checkout with spaces");
  const bin = path.join(root, "bin");
  mkdirSync(upstream, { recursive: true });
  git(upstream, "init", "-q", "-b", "main");
  const first = commit(upstream, "first");
  git(repoTemplate, "clone", "-q", upstream, checkout);
  write(path.join(checkout, ".env"), "RAKAZO_HOST=app.example.test\n");
  // Record every privileged or network command instead of running it.
  write(path.join(bin, "sudo"), '#!/bin/bash\nexec "$@"\n', 0o755);
  write(
    path.join(bin, "timeout"),
    '#!/bin/bash\nwhile [[ "$1" == --* ]]; do shift; done\nshift\nexec "$@"\n',
    0o755,
  );
  write(
    path.join(bin, "docker"),
    `#!/bin/bash
revision="$(<revision.txt)"
echo "docker $* @ $revision" >> "$COMMAND_LOG"
case "$1" in
  container)
    if [[ "$2" == inspect ]]; then
      echo "0 running healthy"
      echo "\${ROLLOUT_RESTARTS:-0} running healthy"
      exit 0
    fi
    ;;
  info)
    echo /var/lib/docker
    exit 0
    ;;
  run)
    [[ -z "\${FAIL_PROBE:-}" ]] || exit 1
    exit 0
    ;;
  pull)
    [[ -z "\${FAIL_PULL:-}" && "$3" != "\${MISSING_IMAGE:-}" ]] || exit 1
    exit 0
    ;;
  tag)
    [[ -z "\${FAIL_TAG:-}" ]] || exit 1
    exit 0
    ;;
  wait)
    [[ -z "\${DRAIN_NEVER_ENDS:-}" ]] || exit 124
    exit 0
    ;;
  start)
    [[ -z "\${FAIL_START:-}" ]] || exit 1
    exit 0
    ;;
  image)
    if [[ "$2" == ls ]]; then echo rakazo-rollback:old; fi
    exit 0
    ;;
  inspect)
    if [[ "$*" == *"{{.Image}}"* ]]; then
      [[ -n "\${PREVIOUS_IMAGE-sha256:previous}" ]] || exit 1
      echo "\${PREVIOUS_IMAGE-sha256:previous}"
      exit 0
    fi
    if [[ "$*" == *run-drain-signal* ]]; then
      echo "\${API_DRAIN_SIGNAL-SIGUSR2}"
      exit 0
    fi
    if [[ "$*" != *RestartPolicy* ]]; then
      echo "0 \${CONTAINER_HEALTH:-running healthy}"
      exit 0
    fi
    ;;
esac
if [[ "$*" == *" build "* && "$revision" == "\${FAIL_BUILD:-}" ]]; then exit 1; fi
if [[ "$*" == *" config" ]]; then printf "services:\\n  api:\\n    image: ${APP_IMAGE}\\n"; exit 0; fi
if [[ "$*" == *" ps --quiet api" ]]; then [[ -n "\${FRESH:-}" ]] || echo api-old; exit 0; fi
if [[ "$*" == *" run --rm --no-deps -T --entrypoint sh postgres "* ]]; then
  [[ -z "\${POSTGRES_16:-}" ]] || echo upgrade
  exit 0
fi
if [[ "$*" == *" config --services" && -n "\${MIGRATE_LISTED_FIRST:-}" ]]; then
  echo migrate
  sleep 0.2
  echo api
  echo web
  exit 0
elif [[ "$*" == *" config --services" ]]; then
  echo api
  echo web
  [[ "$revision" == "\${NO_MIGRATE_REVISION:-}" ]] || echo migrate
  exit 0
fi
if [[ "$*" == *" run --rm -T -e RAKAZO_DEPLOYED_MIGRATIONS="* ]]; then
  [[ -z "\${FAIL_MIGRATE:-}" && "$revision" != "\${NO_MIGRATE_REVISION:-}" ]] || exit 1
  exit 0
fi
if [[ "$*" == *" images -q" ]]; then echo sha256:running; exit 0; fi
# Containers as "<name> <restart policy> <state>", named after their service. Each rolled service
# starts with one (two API and worker containers with TWO_OLD), --scale adds new ones, and
# EXTRA_WORKER and EXTRA_API add one an earlier deploy drained. ONEOFF_API adds a running
# \`compose run api\` container, which Compose marks as one-off and leaves out of --scale.
containers="$COMMAND_LOG.containers"
if [[ ! -e "$containers" ]]; then
  : >"$containers"
  [[ -z "\${STOPPED_API:-}" ]] || echo "api-stopped unless-stopped exited" >"$containers"
  [[ -n "\${FRESH:-}" ]] || printf '%s unless-stopped running\n' api-old web-old worker-old >>"$containers"
  [[ -z "\${TWO_OLD:-}" ]] || printf '%s unless-stopped running\n' api-old2 worker-old2 >>"$containers"
  [[ -z "\${EXTRA_WORKER:-}" ]] || echo "worker-older no \${EXTRA_WORKER}" >>"$containers"
  [[ -z "\${EXTRA_API:-}" ]] || echo "api-older no \${EXTRA_API}" >>"$containers"
  [[ -z "\${ONEOFF_API:-}" ]] || echo "api-run-1234 no running oneoff" >>"$containers"
fi
service="\${*: -1}"
if [[ "$*" == *" ps --all --no-trunc "* ]]; then
  while read -r cname _ _ cflag; do
    if [[ "$cname" == "$service-"* ]]; then
      if [[ "$cflag" == oneoff ]]; then echo "$cname True"; else echo "$cname False"; fi
    fi
  done <"$containers"
  exit 0
fi
if [[ "$*" == *" up -d --no-deps --wait "* ]]; then
  echo "$service-new unless-stopped running" >>"$containers"
  exit 0
fi
if [[ "$*" == *" --scale "* ]]; then
  target="$*"
  target="\${target#*--scale $service=}"
  target="\${target%% *}"
  count=0
  existing=""
  while read -r cname _ _ cflag; do
    existing="$existing $cname "
    if [[ "$cname" == "$service-"* && "$cflag" != oneoff ]]; then
      count=$((count + 1))
    fi
  done <"$containers"
  name="$service-new"
  while (( count < target )); do
    while [[ "$existing" == *" $name "* ]]; do name="\${name}x"; done
    existing="$existing $name "
    echo "$name unless-stopped running" >>"$containers"
    count=$((count + 1))
  done
  exit 0
fi
if [[ "$1" == rm ]]; then
  targets=" \${*:2} "
  out=""
  while IFS= read -r line; do
    cname="\${line%% *}"
    [[ "$targets" == *" $cname "* ]] || out="\${out}\${line}"$'\\n'
  done <"$containers"
  printf '%s' "$out" >"$containers"
  exit 0
fi
if [[ "$1" == update ]]; then
  targets=" \${*:4} "
  out=""
  while read -r cname cpol cstate cflag; do
    if [[ "$targets" == *" $cname "* ]]; then cpol="no"; fi
    if [[ -n "$cflag" ]]; then out="\${out}\${cname} \${cpol} \${cstate} \${cflag}"$'\\n'
    else out="\${out}\${cname} \${cpol} \${cstate}"$'\\n'; fi
  done <"$containers"
  printf '%s' "$out" >"$containers"
  exit 0
fi
if [[ "$1" == kill && -n "\${DRAIN_EXITS:-}" ]]; then
  targets=" \${*:4} "
  out=""
  while read -r cname cpol cstate cflag; do
    if [[ "$targets" == *" $cname "* ]]; then cstate="exited"; fi
    if [[ -n "$cflag" ]]; then out="\${out}\${cname} \${cpol} \${cstate} \${cflag}"$'\\n'
    else out="\${out}\${cname} \${cpol} \${cstate}"$'\\n'; fi
  done <"$containers"
  printf '%s' "$out" >"$containers"
  exit 0
fi
if [[ "$1" == inspect && "$*" == *RestartPolicy* ]]; then
  for target in "\${@:4}"; do
    while read -r cname cpol cstate _; do
      if [[ "$cname" == "$target" ]]; then
        if [[ "$cstate" == exited ]]; then echo "$cname $cpol false"; else echo "$cname $cpol true"; fi
      fi
    done <"$containers"
  done
  exit 0
fi
exit 0
`,
    0o755,
  );
  write(
    path.join(bin, "df"),
    `#!/bin/bash
echo "df $*" >> "$COMMAND_LOG"
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "/dev/fake 104857600 0 \${FREE_KB:-52428800} 0% /"
`,
    0o755,
  );
  write(
    path.join(bin, "curl"),
    `#!/bin/bash\necho "curl \${*: -1}" >> "$COMMAND_LOG"\n[[ -z "\${FAIL_HEALTH:-}" ]]\n`,
    0o755,
  );
  write(path.join(bin, "flock"), `#!/bin/bash\n[[ -z "\${LOCK_HELD:-}" ]]\n`, 0o755);
  write(path.join(bin, "uname"), `#!/bin/bash\necho "\${TEST_ARCH:-x86_64}"\n`, 0o755);
  fixtureTemplate = { root, repoRoot: repoTemplate, bin, upstream, first };
  return fixtureTemplate;
}

function fixture() {
  const template = ensureFixtureTemplate();
  const root = mkdtempSync(path.join(os.tmpdir(), "rakazo-deploy-"));
  temporaryDirectories.push(root);
  cpSync(template.repoRoot, root, { recursive: true });
  const upstream = path.join(root, "upstream");
  const checkout = path.join(root, "checkout with spaces");
  const bin = template.bin;
  const first = template.first;
  const gitConfigPath = path.join(checkout, ".git", "config");
  writeFileSync(
    gitConfigPath,
    readFileSync(gitConfigPath, "utf8").replaceAll(template.upstream, upstream),
  );
  const log = path.join(root, "commands.log");
  const env = {
    PATH: [bin, "/usr/bin", "/bin"].join(path.delimiter),
    HOME: root,
    COMMAND_LOG: log,
    RAKAZO_DEPLOY_DIR: checkout,
    RAKAZO_DEPLOY_HEALTH_INTERVAL: "0",
  };
  return {
    upstream,
    checkout,
    first,
    async run(overrides: Record<string, string> = {}) {
      if (activeDeploys >= MAX_CONCURRENT_DEPLOYS) {
        await new Promise<void>((resolve) => {
          deployQueue.push(resolve);
        });
      }
      activeDeploys += 1;
      try {
        return await new Promise<{ status: number | null; stdout: string; stderr: string }>(
          (resolve) => {
            execFile(
              "/bin/bash",
              [path.join(repoRoot, "infra/compose/deploy-main.sh")],
              {
                cwd: root,
                env: { ...env, ...overrides },
                encoding: "utf8",
                timeout: 20_000,
              },
              (error, stdout, stderr) => {
                const spawnError =
                  error && (error.killed || typeof error.code !== "number") ? error : undefined;
                expect(spawnError).toBeUndefined();
                const status = error ? (typeof error.code === "number" ? error.code : null) : 0;
                resolve({ status, stdout, stderr });
              },
            );
          },
        );
      } finally {
        activeDeploys -= 1;
        deployQueue.shift()?.();
      }
    },
    commands(): string[] {
      try {
        return readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
      } catch {
        return [];
      }
    },
    head: () => git(checkout, "rev-parse", "HEAD"),
    deployed: () => readFileSync(path.join(checkout, ".last-deployed-revision"), "utf8").trim(),
  };
}

describe.concurrent("production deploy script", () => {
  it("fails instead of reporting success while another deploy holds the lock", async () => {
    const deploy = fixture();
    const next = commit(deploy.upstream, "next");
    const result = await deploy.run({ LOCK_HELD: "1" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("holds the lock");
    expect(deploy.head()).not.toBe(next);
    expect(deploy.commands()).toEqual([]);
  });

  it("only checks health when production is already current", async () => {
    const deploy = fixture();
    write(path.join(deploy.checkout, ".last-deployed-revision"), `${deploy.first}\n`);
    const result = await deploy.run();
    expect(result.status).toBe(0);
    expect(deploy.commands().filter((line) => !/^(df|docker info) /.test(line))).toEqual([
      "curl https://app.example.test/health",
    ]);
  });

  it("reads quoted and commented .env settings as Compose does", async () => {
    const deploy = fixture();
    write(
      path.join(deploy.checkout, ".env"),
      "RAKAZO_HOST=\"app.example.test\"\r\nRAKAZO_API_REPLICAS='1' # one\nRAKAZO_WORKER_REPLICAS=1 # one\n",
    );
    write(path.join(deploy.checkout, ".last-deployed-revision"), `${deploy.first}\n`);

    const result = await deploy.run();

    expect(result.status, result.stderr).toBe(0);
    expect(deploy.commands()).toContain("curl https://app.example.test/health");
  });

  it("deploys when the checkout matches but that revision was never recorded", async () => {
    const deploy = fixture();
    const result = await deploy.run();
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("already at");
    expect(deploy.head()).toBe(deploy.first);
    expect(deploy.deployed()).toBe(deploy.first);
    expect(rollout(deploy.commands())).toEqual([...rolloutSteps(deploy.first), ...finishDraining]);
  });

  it("deploys the revision the launcher pinned even after main moves on", async () => {
    const deploy = fixture();
    const pinned = commit(deploy.upstream, "pinned");
    commit(deploy.upstream, "later");
    const result = await deploy.run({ RAKAZO_DEPLOY_REVISION: pinned });
    expect(result.status).toBe(0);
    expect(deploy.head()).toBe(pinned);
    expect(deploy.deployed()).toBe(pinned);
    expect(rollout(deploy.commands())).toContain(`${COMPOSE} build --build-arg GIT_SHA=${pinned}`);
  });

  it("builds, starts, records, and prunes after a healthy rollout", async () => {
    const deploy = fixture();
    const next = commit(deploy.upstream, "next");
    const result = await deploy.run({ RAKAZO_DEPLOY_BUILD_CACHE_GB: "3" });
    expect(result.status).toBe(0);
    expect(deploy.head()).toBe(next);
    expect(deploy.deployed()).toBe(next);
    expect(rollout(deploy.commands())).toEqual([...rolloutSteps(next), ...finishDraining]);
    expect(deploy.commands().some((line) => line.includes(" caddy"))).toBe(false);
    const commands = deploy.commands().map((line) => line.split(" @ ")[0]!);
    expect(commands.slice(commands.indexOf("curl https://app.example.test/health"))).toEqual([
      "curl https://app.example.test/health",
      "docker image ls --format {{.Repository}}:{{.Tag}} rakazo-rollback",
      "docker rmi rakazo-rollback:old",
      "docker tag sha256:running rakazo-rollback:running",
      "docker image prune --force",
      "docker builder prune --force --keep-storage 3GB",
      ...finishDraining,
    ]);
  });

  it("leaves a one-off compose run of the API alone", async () => {
    const deploy = fixture();
    const next = commit(deploy.upstream, "next");
    const result = await deploy.run({ ONEOFF_API: "1" });
    expect(result.status, result.stderr).toBe(0);
    expect(deploy.deployed()).toBe(next);
    // Its restart policy of "no" must not make it look like a draining API, a replica to retire
    // or one counted towards --scale.
    expect(rollout(deploy.commands())).toEqual([...rolloutSteps(next), ...finishDraining]);
    expect(deploy.commands().filter((line) => line.includes("api-run-"))).toEqual([]);
  });

  it("runs migrations when Compose is still listing services after migrate", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    expect((await deploy.run({ MIGRATE_LISTED_FIRST: "1" })).status).toBe(0);
    expect(rollout(deploy.commands())).toContain(
      `${COMPOSE} run --rm -T -e RAKAZO_DEPLOYED_MIGRATIONS= migrate`,
    );
  });

  it("refuses malformed size settings before deploying", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    const cache = await deploy.run({ RAKAZO_DEPLOY_BUILD_CACHE_GB: "8GB" });
    expect(cache.status).toBe(1);
    expect(cache.stderr).toContain("RAKAZO_DEPLOY_BUILD_CACHE_GB must be a whole number");
    const threshold = await deploy.run({ RAKAZO_DEPLOY_MIN_FREE_GB: "08" });
    expect(threshold.status).toBe(1);
    expect(threshold.stderr).toContain("RAKAZO_DEPLOY_MIN_FREE_GB must be a whole number");
    expect(deploy.commands()).toEqual([]);
    expect(deploy.head()).toBe(deploy.first);
  });

  it("keeps every image when the previous ones could not be tagged", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    const result = await deploy.run({ FAIL_TAG: "1" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("skipping image prune");
    expect(deploy.commands().some((line) => line.startsWith("docker image prune"))).toBe(false);
  });

  it("refuses to build with too little free disk", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    const result = await deploy.run({
      FREE_KB: String(2 * 1024 * 1024),
      RAKAZO_DEPLOY_MIN_FREE_GB: "5",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Only 2GB free");
    expect(deploy.head()).toBe(deploy.first);
    expect(deploy.commands().some((line) => line.includes(" build"))).toBe(false);
  });

  it("replaces nothing while the database still needs its upgrade to Postgres 18", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    const result = await deploy.run({ POSTGRES_16: "1" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("one-time upgrade to 18");
    expect(deploy.head()).toBe(deploy.first);
    expect(rollout(deploy.commands()).filter((line) => / (build|up) /.test(`${line} `))).toEqual(
      [],
    );
  });

  it("restores the tag without migrating or replacing services when the image probe fails", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "broken");
    expect((await deploy.run({ FAIL_PROBE: "1" })).status).toBe(1);
    expect(deploy.head()).toBe(deploy.first);
    const commands = deploy.commands().join("\n");
    expect(commands).toContain(`docker tag sha256:previous ${APP_IMAGE}`);
    expect(commands).not.toMatch(/ migrate | up -d |docker (kill|stop|update) /);
  });

  it("rolls back to the image the previous containers ran when the build fails", async () => {
    const deploy = fixture();
    const broken = commit(deploy.upstream, "broken");
    const result = await deploy.run({ FAIL_BUILD: "broken" });
    expect(result.status).toBe(1);
    expect(deploy.head()).toBe(deploy.first);
    const commands = deploy.commands().map((line) => line.split(" @ ")[0]!);
    expect(commands.filter((line) => line.startsWith(`${COMPOSE} build`))).toEqual([
      `${COMPOSE} build --build-arg GIT_SHA=${broken}`,
    ]);
    expect(commands).toContain(`docker tag sha256:previous ${APP_IMAGE}`);
    expect(deploy.commands()).toContainEqual(
      expect.stringMatching(/ up -d --no-deps --remove-orphans web @ first$/),
    );
    expect(commands.slice(-7)).toEqual([
      "docker stop worker-old",
      "docker rm worker-old",
      `${PS} api`,
      `${RESTART_POLICIES} api-old api-new`,
      "docker wait api-old",
      "docker stop --time 30 api-old",
      "docker rm api-old",
    ]);
  });

  it("rebuilds the previous revision when the running image is unknown", async () => {
    const deploy = fixture();
    const broken = commit(deploy.upstream, "broken");
    const result = await deploy.run({ FAIL_BUILD: "broken", PREVIOUS_IMAGE: "" });
    expect(result.status).toBe(1);
    expect(deploy.head()).toBe(deploy.first);
    expect(
      rollout(deploy.commands()).filter((line) => line.startsWith(`${COMPOSE} build`)),
    ).toEqual([
      `${COMPOSE} build --build-arg GIT_SHA=${broken}`,
      `${COMPOSE} build --build-arg GIT_SHA=${deploy.first}`,
    ]);
  });

  describe.concurrent("with published images", () => {
    const REGISTRY = "registry.example.test/rakazo/app";
    const published = (revision: string) => `${REGISTRY}:sha-${revision}`;
    const commandsOf = (deploy: ReturnType<typeof fixture>) =>
      deploy.commands().map((line) => line.split(" @ ")[0]!);

    it.each([
      ["x86_64", "cloud-amd64"],
      ["aarch64", "sha"],
    ])("pulls the checked image for a CI rollout on %s", async (arch, tag) => {
      const deploy = fixture();
      const next = commit(deploy.upstream, "next");
      const result = await deploy.run({
        TEST_ARCH: arch,
        SSH_ORIGINAL_COMMAND: `deploy-main ${next}`,
        RAKAZO_DEPLOY_REVISION: next,
        RAKAZO_DEPLOY_IMAGE: REGISTRY,
      });
      expect(result.status).toBe(0);
      expect(commandsOf(deploy)).toContain(`docker pull --quiet ${REGISTRY}:${tag}-${next}`);
    });

    it("uses the same commit's multi-arch image when a pinned deploy lacks a cloud tag", async () => {
      const deploy = fixture();
      const next = commit(deploy.upstream, "next");
      const cloud = `${REGISTRY}:cloud-amd64-${next}`;
      const result = await deploy.run({
        SSH_ORIGINAL_COMMAND: `deploy-main ${next}`,
        RAKAZO_DEPLOY_REVISION: next,
        RAKAZO_DEPLOY_IMAGE: REGISTRY,
        MISSING_IMAGE: cloud,
      });
      expect(result.status).toBe(0);
      const commands = commandsOf(deploy);
      expect(commands.filter((line) => line.startsWith("docker pull"))).toEqual([
        `docker pull --quiet ${cloud}`,
        `docker pull --quiet ${published(next)}`,
      ]);
      expect(commands).toContain(`docker tag ${published(next)} ${APP_IMAGE}`);
      expect(commands.some((line) => line.startsWith(`${COMPOSE} build`))).toBe(false);
    });

    it("pulls the image published for the commit instead of building", async () => {
      const deploy = fixture();
      const next = commit(deploy.upstream, "next");
      const result = await deploy.run({ RAKAZO_DEPLOY_IMAGE: REGISTRY });
      expect(result.status).toBe(0);
      expect(deploy.deployed()).toBe(next);
      const commands = commandsOf(deploy);
      expect(commands.some((line) => line.startsWith(`${COMPOSE} build`))).toBe(false);
      const pull = commands.indexOf(`docker pull --quiet ${published(next)}`);
      expect(pull).toBeGreaterThan(-1);
      // Tagged as the image Compose runs, and the sha- tag dropped so they cannot pile up.
      expect(commands.slice(pull + 1, pull + 3)).toEqual([
        `docker tag ${published(next)} ${APP_IMAGE}`,
        `docker rmi ${published(next)}`,
      ]);
      const up = commands.indexOf(`${COMPOSE} up -d --no-deps --remove-orphans web`);
      expect(up).toBeGreaterThan(pull);
      expect(commands.slice(commands.indexOf("curl https://app.example.test/health", up))).toEqual([
        "curl https://app.example.test/health",
        "docker image ls --format {{.Repository}}:{{.Tag}} rakazo-rollback",
        "docker rmi rakazo-rollback:old",
        "docker tag sha256:running rakazo-rollback:running",
        "docker image prune --force",
        "docker builder prune --force --keep-storage 8GB",
        ...finishDraining,
      ]);
    });

    it("uses the GHCR image of the GitHub repository the checkout tracks by default", async () => {
      const deploy = fixture();
      const next = commit(deploy.upstream, "next");
      const github = "https://github.com/Example/Rakazo.git";
      git(deploy.checkout, "remote", "set-url", "origin", github);
      // The deploy runs with HOME set to the fixture root, so fetches still reach the local upstream.
      write(
        path.join(path.dirname(deploy.checkout), ".gitconfig"),
        `[url "${deploy.upstream}"]\n\tinsteadOf = ${github}\n`,
      );
      expect((await deploy.run()).status).toBe(0);
      expect(commandsOf(deploy)).toContain(
        `docker pull --quiet ghcr.io/example/rakazo/app:sha-${next}`,
      );
    });

    it("builds on the host, loudly, when the image cannot be pulled", async () => {
      const deploy = fixture();
      const next = commit(deploy.upstream, "next");
      const result = await deploy.run({ RAKAZO_DEPLOY_IMAGE: REGISTRY, FAIL_PULL: "1" });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain(`::warning::Could not pull ${published(next)}`);
      expect(deploy.deployed()).toBe(next);
      const commands = commandsOf(deploy);
      expect(commands).toContain(`${COMPOSE} build --build-arg GIT_SHA=${next}`);
      expect(commands).not.toContain(`docker tag ${published(next)} ${APP_IMAGE}`);
    });

    it("rolls back by retagging the previous image when production never becomes healthy", async () => {
      const deploy = fixture();
      commit(deploy.upstream, "unhealthy");
      const result = await deploy.run({ RAKAZO_DEPLOY_IMAGE: REGISTRY, FAIL_HEALTH: "1" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("did not recover");
      expect(deploy.head()).toBe(deploy.first);
      const commands = commandsOf(deploy);
      expect(commands.filter((line) => line.startsWith("docker pull"))).toHaveLength(1);
      expect(commands).toContain(`docker tag sha256:previous ${APP_IMAGE}`);
    });

    it("can roll back a cloud-only commit when the running image is unknown", async () => {
      const deploy = fixture();
      const next = commit(deploy.upstream, "unhealthy");
      const result = await deploy.run({
        RAKAZO_DEPLOY_IMAGE: REGISTRY,
        RAKAZO_DEPLOY_REVISION: next,
        FAIL_HEALTH: "1",
        PREVIOUS_IMAGE: "",
      });
      expect(result.status).toBe(1);
      const commands = commandsOf(deploy);
      expect(commands.filter((line) => line.startsWith("docker pull"))).toEqual([
        `docker pull --quiet ${REGISTRY}:cloud-amd64-${next}`,
        `docker pull --quiet ${REGISTRY}:cloud-amd64-${deploy.first}`,
      ]);
      expect(commands.some((line) => line.startsWith(`${COMPOSE} build`))).toBe(false);
    });
  });

  it("starts the first containers directly when none are running", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    expect((await deploy.run({ FRESH: "1" })).status).toBe(0);
    const commands = rollout(deploy.commands());
    expect(commands).toContain(`${COMPOSE} up -d --no-deps --wait api`);
    expect(commands).toContain(`${COMPOSE} up -d --no-deps --wait web`);
    expect(commands).toContain(`${COMPOSE} up -d --no-deps --wait worker`);
    expect(
      commands.filter((line) => line.includes(" run --rm -T -e RAKAZO_DEPLOYED_MIGRATIONS=")),
    ).toHaveLength(1);
    expect(commands.some((line) => line.includes("--scale"))).toBe(false);
  });

  it("uses only successful release migrations after rollback, retry and a later release", async () => {
    const deploy = fixture();
    const migrations = "packages/db/prisma/migrations";
    write(path.join(deploy.upstream, migrations, "001_add", "migration.sql"), "SELECT 1;\n");
    git(deploy.upstream, "add", migrations);
    commit(deploy.upstream, "release-a");
    expect((await deploy.run()).status).toBe(0);

    write(
      path.join(deploy.upstream, migrations, "002_drop", "migration.sql"),
      "-- deferred\nSELECT 1;\n",
    );
    git(deploy.upstream, "add", migrations);
    commit(deploy.upstream, "release-b");
    let start = deploy.commands().length;
    expect((await deploy.run({ FAIL_HEALTH: "1" })).status).toBe(1);
    const migrationCommands = () =>
      deploy
        .commands()
        .slice(start)
        .filter((line) => line.includes(" run --rm -T -e "));
    // Both the failed rollout and its rollback retain the last healthy release's eligibility.
    expect(migrationCommands()).toHaveLength(2);
    for (const line of migrationCommands()) {
      expect(line).toContain("RAKAZO_DEPLOYED_MIGRATIONS=001_add migrate");
    }
    start = deploy.commands().length;
    expect((await deploy.run({ FAIL_HEALTH: "1" })).status).toBe(1);
    for (const line of migrationCommands()) {
      expect(line).toContain("RAKAZO_DEPLOYED_MIGRATIONS=001_add migrate");
    }
    commit(deploy.upstream, "release-c");
    start = deploy.commands().length;
    expect((await deploy.run()).status).toBe(0);
    expect(migrationCommands()[0]).toContain("RAKAZO_DEPLOYED_MIGRATIONS=001_add migrate");

    commit(deploy.upstream, "release-d");
    start = deploy.commands().length;
    expect((await deploy.run()).status).toBe(0);
    expect(migrationCommands()[0]).toContain("RAKAZO_DEPLOYED_MIGRATIONS=001_add,002_drop migrate");
  });

  it("starts no new container and keeps the old one serving when migrations fail", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    expect((await deploy.run({ FAIL_MIGRATE: "1" })).status).toBe(1);
    const commands = rollout(deploy.commands());
    expect(commands).toContain(`${COMPOSE} run --rm -T -e RAKAZO_DEPLOYED_MIGRATIONS= migrate`);
    expect(commands.some((line) => line.includes(" up "))).toBe(false);
    expect(commands.some((line) => line.startsWith("docker stop"))).toBe(false);
    expect(deploy.head()).toBe(deploy.first);
  });

  it("rolls back to a release whose API still migrates on start", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "unhealthy");
    const result = await deploy.run({ FAIL_HEALTH: "1", NO_MIGRATE_REVISION: "first" });
    expect(result.status).toBe(1);
    expect(deploy.head()).toBe(deploy.first);
    const commands = rollout(deploy.commands());
    expect(
      commands.filter((line) => line.includes(" run --rm -T -e RAKAZO_DEPLOYED_MIGRATIONS=")),
    ).toHaveLength(1);
    expect(commands).toContain(`${COMPOSE} up -d --wait postgres`);
    // The rollback still replaces the failed release's containers.
    expect(commands.filter((line) => line.startsWith("docker stop --time 30 api-"))).toEqual([
      "docker stop --time 30 api-old",
      "docker stop --time 30 api-new",
    ]);
    // The failed release's worker stops claiming jobs, and the restored one starts once it and
    // the worker the deploy replaced have both exited.
    const failed = commands.indexOf("docker kill --signal SIGTERM worker-new");
    expect(failed).toBeGreaterThan(commands.indexOf("docker kill --signal SIGTERM worker-old"));
    expect(
      commands
        .slice(failed)
        .filter((line) => /^docker (stop|rm) |up -d --no-deps --wait worker$/.test(line)),
    ).toEqual([
      "docker stop worker-old worker-new",
      "docker rm worker-old worker-new",
      `${COMPOSE} up -d --no-deps --wait worker`,
      // The failed release's API let its turns end meanwhile; the rollback waits for it last.
      "docker stop --time 30 api-new",
      "docker rm api-new",
    ]);
  });

  it("waits for a worker an earlier deploy left draining before migrating", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    expect((await deploy.run({ EXTRA_WORKER: "running" })).status).toBe(0);
    const commands = rollout(deploy.commands());
    const migrate = commands.indexOf(
      `${COMPOSE} run --rm -T -e RAKAZO_DEPLOYED_MIGRATIONS= migrate`,
    );
    expect(commands.slice(migrate - 6, migrate)).toEqual([
      `${RESTART_POLICIES} worker-old worker-older`,
      "docker stop worker-older",
      "docker rm worker-older",
      `${PS} api`,
      `${RESTART_POLICIES} api-old`,
      `${COMPOSE} config --services`,
    ]);
  });

  it("never scales up beside a worker that may have exited while a rollback drains it", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "unhealthy");
    expect((await deploy.run({ FAIL_HEALTH: "1", DRAIN_EXITS: "1" })).status).toBe(1);
    const commands = rollout(deploy.commands());
    const replaced = commands.indexOf("docker kill --signal SIGTERM worker-old");
    const removed = commands.indexOf("docker rm worker-old worker-new");
    expect(removed).toBeGreaterThan(replaced);
    expect(commands.slice(replaced).some((line) => line.includes("--scale worker"))).toBe(false);
    expect(commands.slice(removed)).toContain(`${COMPOSE} up -d --no-deps --wait worker`);
  });

  it("stops an API whose image names no drain signal as before", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    expect((await deploy.run({ API_DRAIN_SIGNAL: "" })).status).toBe(0);
    const commands = rollout(deploy.commands());
    const retired = commands.indexOf(`${DRAIN_SIGNAL} api-old`);
    expect(commands.slice(retired + 1, retired + 3)).toEqual([
      "docker stop --time 30 api-old",
      "docker rm api-old",
    ]);
    expect(commands.some((line) => line.startsWith("docker kill --signal SIGUSR2"))).toBe(false);
    expect(commands.some((line) => line.startsWith("docker wait"))).toBe(false);
  });

  it("waits for an API an earlier deploy left draining before migrating", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    expect((await deploy.run({ EXTRA_API: "running" })).status).toBe(0);
    const commands = rollout(deploy.commands());
    const migrate = commands.indexOf(
      `${COMPOSE} run --rm -T -e RAKAZO_DEPLOYED_MIGRATIONS= migrate`,
    );
    expect(commands.slice(migrate - 5, migrate)).toEqual([
      `${RESTART_POLICIES} api-old api-older`,
      "docker wait api-older",
      "docker stop --time 30 api-older",
      "docker rm api-older",
      `${COMPOSE} config --services`,
    ]);
    // The image to roll back to is the serving API's, not the draining one's.
    expect(commands.slice(0, 3)).toEqual([
      `${PS} api`,
      `${RESTART_POLICIES} api-old api-older`,
      "docker inspect --format {{.Image}} api-old",
    ]);
  });

  it("rolls back to the serving API's image, not a stopped one's", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    expect((await deploy.run({ STOPPED_API: "1" })).status).toBe(0);
    expect(rollout(deploy.commands()).slice(0, 3)).toEqual([
      `${PS} api`,
      `${RESTART_POLICIES} api-stopped api-old`,
      "docker inspect --format {{.Image}} api-old",
    ]);
  });

  it("hands back the turns of an API a rollback finds draining before it scales up", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "unhealthy");
    expect((await deploy.run({ FAIL_HEALTH: "1", DRAIN_EXITS: "1" })).status).toBe(1);
    const commands = rollout(deploy.commands());
    const drained = commands.indexOf("docker kill --signal SIGUSR2 api-old");
    const removed = commands.indexOf("docker rm api-old");
    const restored = commands.lastIndexOf(
      `${COMPOSE} up -d --no-deps --no-recreate --no-start --scale api=2 api`,
    );
    expect(drained).toBeGreaterThan(-1);
    expect(commands.slice(drained, removed + 1)).toContain("docker stop --time 30 api-old");
    expect(restored).toBeGreaterThan(removed);
    // The failed release's API lets its turns end too, and the rollback waits for it.
    expect(commands.slice(restored)).toEqual(
      expect.arrayContaining([
        "docker kill --signal SIGUSR2 api-new",
        "docker wait api-new",
        "docker rm api-new",
      ]),
    );
  });

  it("replaces the API and worker containers one at a time", async () => {
    const deploy = fixture();
    write(
      path.join(deploy.checkout, ".env"),
      "RAKAZO_HOST=app.example.test\nRAKAZO_API_REPLICAS=2\nRAKAZO_WORKER_REPLICAS=3\n",
    );
    commit(deploy.upstream, "next");
    expect((await deploy.run({ TWO_OLD: "1" })).status).toBe(0);
    const commands = rollout(deploy.commands());
    const steps = (expected: string[]) => {
      const first = commands.indexOf(expected[1]!) - 1;
      return commands.slice(first, first + expected.length);
    };
    // Each old one retires once its replacement is healthy, and the next starts once it has
    // exited. It still counts toward the scale until it is removed, so Compose adds exactly one.
    const api = [
      ...startOne("api", 3),
      `${DRAIN_SIGNAL} api-old`,
      "docker update --restart no api-old",
      "docker kill --signal SIGUSR2 api-old",
      "docker wait api-old",
      ...startOne("api", 4, "api-newx"),
      `${DRAIN_SIGNAL} api-old2`,
      "docker update --restart no api-old2",
      "docker kill --signal SIGUSR2 api-old2",
    ];
    expect(steps(api)).toEqual(api);
    const worker = [
      ...startOne("worker", 3),
      "docker update --restart no worker-old",
      "docker kill --signal SIGTERM worker-old",
      "docker wait worker-old",
      ...startOne("worker", 4, "worker-newx"),
      "docker update --restart no worker-old2",
      "docker kill --signal SIGTERM worker-old2",
      "docker wait worker-old2",
      ...startOne("worker", 5, "worker-newxx"),
    ];
    expect(steps(worker)).toEqual(worker);
  });

  it("starts the next replacement, with a warning, when a replaced one drains past its cap", async () => {
    const deploy = fixture();
    write(
      path.join(deploy.checkout, ".env"),
      "RAKAZO_HOST=app.example.test\nRAKAZO_API_REPLICAS=2\n",
    );
    commit(deploy.upstream, "next");
    const result = await deploy.run({ TWO_OLD: "1", DRAIN_NEVER_ENDS: "1" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      "::warning::Could not see replaced container api-old exit in time",
    );
    const commands = rollout(deploy.commands());
    const waited = commands.indexOf("docker wait api-old");
    expect(commands.slice(waited + 1, waited + 3)).toEqual(
      startOne("api", 4, "api-newx").slice(0, 2),
    );
  });

  it("refuses a replica count below one before deploying", async () => {
    const deploy = fixture();
    write(
      path.join(deploy.checkout, ".env"),
      "RAKAZO_HOST=app.example.test\nRAKAZO_API_REPLICAS=0\n",
    );
    commit(deploy.upstream, "next");
    const result = await deploy.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("must be whole numbers of at least 1");
    expect(deploy.commands().some((line) => line.includes(" up "))).toBe(false);
  });

  it("rolls back a replacement that restarted even if it is healthy again", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "crash");
    const result = await deploy.run({ ROLLOUT_RESTARTS: "1" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Replacement restarted");
    expect(deploy.head()).toBe(deploy.first);
    expect(deploy.commands()).toContainEqual(expect.stringContaining("docker tag sha256:previous"));
  });

  it("keeps the old container serving when the new one fails its health check", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "unhealthy");
    const result = await deploy.run({ CONTAINER_HEALTH: "running unhealthy" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("did not become healthy");
    const commands = rollout(deploy.commands());
    expect(commands).toContain("docker rm --force api-new");
    expect(commands).not.toContain("docker stop --time 30 api-old");
    expect(commands).not.toContain("docker kill --signal SIGUSR2 api-old");
    expect(deploy.head()).toBe(deploy.first);
  });

  it("accepts a running container whose revision has no health check", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    expect((await deploy.run({ CONTAINER_HEALTH: "running" })).status).toBe(0);
    expect(rollout(deploy.commands())).toContain("docker stop --time 30 web-old");
  });

  it("removes a replacement that fails to start", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    expect((await deploy.run({ FAIL_START: "1" })).status).toBe(1);
    const commands = rollout(deploy.commands());
    const started = commands.indexOf("docker start api-new");
    expect(commands[started + 1]).toBe("docker rm --force api-new");
    expect(deploy.head()).toBe(deploy.first);
  });

  it("removes a replacement that exits before it is ready", async () => {
    const deploy = fixture();
    commit(deploy.upstream, "next");
    const result = await deploy.run({ CONTAINER_HEALTH: "exited healthy" });
    expect(result.status).toBe(1);
    expect(rollout(deploy.commands())).toContain("docker rm --force api-new");
  });

  it("recreates Caddy when its config changed", async () => {
    const deploy = fixture();
    write(path.join(deploy.upstream, "infra/compose/Caddyfile.prod"), ":80\n");
    git(deploy.upstream, "add", "infra/compose/Caddyfile.prod");
    commit(deploy.upstream, "caddy");
    expect((await deploy.run()).status).toBe(0);
    expect(deploy.commands()).toContainEqual(
      expect.stringContaining(`${COMPOSE} up -d --no-deps --force-recreate caddy`),
    );
  });
});

describe("production deploy launcher", () => {
  const launcher = path.join(repoRoot, "infra/compose/deploy-launcher.sh");
  let root: string;
  let checkout: string;
  let tested: string;
  let later: string;

  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "rakazo-launcher-"));
    const upstream = path.join(root, "upstream");
    checkout = path.join(root, "checkout with spaces");
    const script = path.join("infra", "compose", "deploy-main.sh");
    mkdirSync(upstream);
    git(upstream, "init", "-q", "-b", "main");
    write(path.join(upstream, script), 'echo "stale $*"\n');
    git(upstream, "add", script);
    commit(upstream, "first");
    git(root, "clone", "-q", upstream, checkout);
    write(path.join(upstream, script), 'echo "deploy $RAKAZO_DEPLOY_REVISION $0 $*"\n');
    git(upstream, "add", script);
    tested = commit(upstream, "tested");
    later = commit(upstream, "merged after the green run");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function launch(command?: string, ...args: string[]) {
    return spawnSync("/bin/bash", [launcher, ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        RAKAZO_DEPLOY_DIR: checkout,
        ...(command === undefined ? {} : { SSH_ORIGINAL_COMMAND: command }),
      },
      encoding: "utf8",
      timeout: 20_000,
    });
  }

  it("runs the deploy script from origin/main, not the checkout", () => {
    const result = launch(undefined, "--flag");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(`deploy ${later} rakazo-deploy-main --flag`);
  });

  it("deploys the commit CI tested, not a newer main", () => {
    const result = launch(`deploy-main ${tested}`);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(`deploy ${tested} rakazo-deploy-main`);
  });

  it("does not roll back to an older commit than production runs", () => {
    const recorded = path.join(checkout, ".last-deployed-revision");
    write(recorded, `${later}\n`);
    try {
      const result = launch(`deploy-main ${tested}`);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("nothing to deploy");
      expect(result.stdout).not.toContain("deploy ");
    } finally {
      rmSync(recorded);
    }
  });

  it("refuses a commit that is not on main or not a full SHA", () => {
    const offMain = launch(`deploy-main ${"a".repeat(40)}`);
    expect(offMain.status).toBe(1);
    expect(offMain.stderr).toContain("not on main");
    const short = launch("deploy-main main");
    expect(short.status).toBe(1);
    expect(short.stderr).toContain("full commit SHA");
  });

  it("refuses a relative checkout path", () => {
    const result = spawnSync("/bin/bash", [launcher], {
      env: { PATH: process.env.PATH, RAKAZO_DEPLOY_DIR: "relative" },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("absolute path");
  });
});
