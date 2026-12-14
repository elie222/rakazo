import { DEFAULT_COMPOSE_PROJECT_NAME } from "@autobots/core";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_COMPOSE_FILE,
  DEFAULT_UPDATER_PORT,
  missingSecretAssignments,
  readEnvAssignment,
  readTagState,
  resolveUpdaterConfig,
  truncateOutput,
} from "./updater-logic.js";

const base = {
  AUTOBOTS_DEPLOY_DIR: "/srv/autobots",
  AUTOBOTS_UPDATER_TOKEN: "fake-review-updater-token-000000000000",
} as const;

describe("resolveUpdaterConfig", () => {
  it("derives the compose file, env file, and defaults from the deployment directory", () => {
    const config = resolveUpdaterConfig({ ...base });
    expect(config).toMatchObject({
      deployDir: "/srv/autobots",
      composeFiles: [`/srv/autobots/${DEFAULT_COMPOSE_FILE}`],
      updateServices: ["api", "worker", "web"],
      envFile: "/srv/autobots/.env",
      projectName: DEFAULT_COMPOSE_PROJECT_NAME,
      token: base.AUTOBOTS_UPDATER_TOKEN,
      port: DEFAULT_UPDATER_PORT,
      autoUpdateIntervalMs: 0,
    });
  });

  it("only schedules when an operator explicitly selects a valid interval", () => {
    expect(
      resolveUpdaterConfig({ ...base, AUTOBOTS_AUTO_UPDATE_INTERVAL_HOURS: "6" }),
    ).toMatchObject({ autoUpdateIntervalMs: 6 * 3_600_000 });
    for (const hours of ["true", "-1", "0.5", "169", "Infinity"]) {
      expect(() =>
        resolveUpdaterConfig({ ...base, AUTOBOTS_AUTO_UPDATE_INTERVAL_HOURS: hours }),
      ).toThrow(/AUTOBOTS_AUTO_UPDATE_INTERVAL_HOURS/);
    }
  });

  it("disables unsupported mirror scheduling without taking down manual controls", () => {
    const config = resolveUpdaterConfig({
      ...base,
      AUTOBOTS_IMAGE: "registry.example.com/custom/app",
      AUTOBOTS_AUTO_UPDATE_INTERVAL_HOURS: "6",
    });
    expect(config.autoUpdateIntervalMs).toBe(0);
    expect(config.autoUpdateDisabledReason).toMatch(/manual controls remain available/);
    expect(
      resolveUpdaterConfig({ ...base, AUTOBOTS_IMAGE: "registry.example.com/custom/app" }),
    ).toMatchObject({ autoUpdateIntervalMs: 0, autoUpdateDisabledReason: null });
  });

  it("disables scheduling for a managed mirrored computer repository", () => {
    const env = {
      ...base,
      AUTOBOTS_COMPUTER_IMAGE: "registry.example.com/mirror/computer",
      AUTOBOTS_AUTO_UPDATE_INTERVAL_HOURS: "6",
    };
    expect(
      resolveUpdaterConfig({ ...env, AUTOBOTS_UPDATE_SERVICES: "supervisor,computer" }),
    ).toMatchObject({
      autoUpdateIntervalMs: 0,
      autoUpdateDisabledReason: expect.stringContaining("managed computer"),
    });
    expect(resolveUpdaterConfig(env)).toMatchObject({
      autoUpdateIntervalMs: 6 * 3_600_000,
      autoUpdateDisabledReason: null,
    });
  });

  it("uses the Compose-injected project name so -p matches the running stack", () => {
    expect(
      resolveUpdaterConfig({ ...base, COMPOSE_PROJECT_NAME: "operator-stack" }).projectName,
    ).toBe("operator-stack");
    expect(
      resolveUpdaterConfig({ ...base, AUTOBOTS_COMPOSE_PROJECT_NAME: "manual-stack" }).projectName,
    ).toBe("manual-stack");
  });

  it("refuses a project name it would not pass as a single -p argument", () => {
    expect(() => resolveUpdaterConfig({ ...base, COMPOSE_PROJECT_NAME: "-f" })).toThrow(
      /project name/,
    );
  });

  it("binds to loopback unless the deployment says otherwise, so a stray port is not a door", () => {
    expect(resolveUpdaterConfig({ ...base }).host).toBe("127.0.0.1");
    expect(resolveUpdaterConfig({ ...base, AUTOBOTS_UPDATER_HOST: "0.0.0.0" }).host).toBe(
      "0.0.0.0",
    );
  });

  it("refuses a deployment directory that is missing or relative", () => {
    expect(() => resolveUpdaterConfig({ AUTOBOTS_UPDATER_TOKEN: "t" })).toThrow(
      /AUTOBOTS_DEPLOY_DIR/,
    );
    expect(() => resolveUpdaterConfig({ ...base, AUTOBOTS_DEPLOY_DIR: "srv/autobots" })).toThrow(
      /AUTOBOTS_DEPLOY_DIR/,
    );
  });

  it("refuses a compose path that escapes the deployment directory", () => {
    for (const composeFile of ["/etc/compose.yml", "../../etc/compose.yml", "a/../../b.yml"]) {
      expect(() => resolveUpdaterConfig({ ...base, AUTOBOTS_COMPOSE_FILE: composeFile })).toThrow(
        /AUTOBOTS_COMPOSE_FILE/,
      );
    }
  });

  it("resolves a Compose file list in order, against the deployment directory", () => {
    expect(
      resolveUpdaterConfig({
        ...base,
        AUTOBOTS_COMPOSE_FILE: "infra/compose/docker-compose.prod.yml:ops/overlay.yml",
      }).composeFiles,
    ).toEqual([
      "/srv/autobots/infra/compose/docker-compose.prod.yml",
      "/srv/autobots/ops/overlay.yml",
    ]);
  });

  it("honours COMPOSE_PATH_SEPARATOR the way Compose does", () => {
    expect(
      resolveUpdaterConfig({
        ...base,
        COMPOSE_PATH_SEPARATOR: ",",
        AUTOBOTS_COMPOSE_FILE: "a.yml,b.yml",
      }).composeFiles,
    ).toEqual(["/srv/autobots/a.yml", "/srv/autobots/b.yml"]);
  });

  it("checks every entry in a list, not just the first", () => {
    expect(() =>
      resolveUpdaterConfig({
        ...base,
        AUTOBOTS_COMPOSE_FILE: "infra/compose/docker-compose.prod.yml:../../etc/compose.yml",
      }),
    ).toThrow(/AUTOBOTS_COMPOSE_FILE/);
    expect(() =>
      resolveUpdaterConfig({
        ...base,
        AUTOBOTS_COMPOSE_FILE: "infra/compose/docker-compose.prod.yml:/etc/compose.yml",
      }),
    ).toThrow(/AUTOBOTS_COMPOSE_FILE/);
  });

  it("refuses a Compose file list that names nothing", () => {
    expect(() => resolveUpdaterConfig({ ...base, AUTOBOTS_COMPOSE_FILE: ":  :" })).toThrow(
      /AUTOBOTS_COMPOSE_FILE/,
    );
  });

  it("appends the deployment's extra services to the built-in set", () => {
    expect(
      resolveUpdaterConfig({ ...base, AUTOBOTS_UPDATE_SERVICES: "supervisor, caddy" })
        .updateServices,
    ).toEqual(["api", "worker", "web", "supervisor", "caddy"]);
  });

  it("cannot drop a built-in service, however AUTOBOTS_UPDATE_SERVICES is written", () => {
    const services = resolveUpdaterConfig({
      ...base,
      AUTOBOTS_UPDATE_SERVICES: "web,supervisor",
    }).updateServices;
    expect(services).toEqual(["api", "worker", "web", "supervisor"]);
  });

  it("refuses to recreate the updater, which would kill the run mid-flight", () => {
    expect(() =>
      resolveUpdaterConfig({ ...base, AUTOBOTS_UPDATE_SERVICES: "supervisor,updater" }),
    ).toThrow(/updater/);
  });

  it("refuses a service name it would not hand to compose as one argument", () => {
    for (const service of ["--build", "a b", "-f", "api;rm"]) {
      expect(() =>
        resolveUpdaterConfig({ ...base, AUTOBOTS_UPDATE_SERVICES: `supervisor,${service}` }),
      ).toThrow(/AUTOBOTS_UPDATE_SERVICES/);
    }
  });

  it("refuses an image name it would not be willing to hand to compose", () => {
    expect(() => resolveUpdaterConfig({ ...base, AUTOBOTS_IMAGE: "Bad Name" })).toThrow(
      /AUTOBOTS_IMAGE/,
    );
    expect(resolveUpdaterConfig({ ...base, AUTOBOTS_IMAGE: "ghcr.io/me/app" }).image).toBe(
      "ghcr.io/me/app",
    );
  });

  it("refuses a port that is not a port", () => {
    expect(() => resolveUpdaterConfig({ ...base, AUTOBOTS_UPDATER_PORT: "0" })).toThrow(/port/);
    expect(() => resolveUpdaterConfig({ ...base, AUTOBOTS_UPDATER_PORT: "seven" })).toThrow(/port/);
  });
});

describe("readEnvAssignment", () => {
  it("reads the last assignment, ignoring comments and blank lines", () => {
    const contents = ["# AUTOBOTS_IMAGE_TAG=commented", "", "A=1", "A=2"].join("\n");
    expect(readEnvAssignment(contents, "A")).toBe("2");
    expect(readEnvAssignment(contents, "AUTOBOTS_IMAGE_TAG")).toBeNull();
  });

  it("removes one layer of quoting", () => {
    expect(readEnvAssignment('A="v1.0.0"', "A")).toBe("v1.0.0");
    expect(readEnvAssignment("A='v1.0.0'", "A")).toBe("v1.0.0");
  });

  it.each([
    "A=v1.2.3 # pinned",
    "A=v1.2.3\t# pinned",
    'A="v1.2.3" # pinned',
    "A='v1.2.3' # pinned",
    'A="v1.2.3"# pinned',
    'A="v1.2.3" # "pinned"',
    "A='v1.2.3' # 'pinned'",
  ])("ignores Compose inline comments in %s", (contents) => {
    expect(readEnvAssignment(contents, "A")).toBe("v1.2.3");
  });

  it.each([
    ["A=value#literal", "value#literal"],
    ["A=#literal", "#literal"],
    ['A="value # literal" # comment', "value # literal"],
    ["A='value # literal' # comment", "value # literal"],
    ['A="value \\" # literal" # comment', 'value \\" # literal'],
    ["A= # comment", ""],
    ['A="" # comment', ""],
    ["A='' # comment", ""],
  ])("preserves the value in %s", (contents, expected) => {
    expect(readEnvAssignment(contents, "A")).toBe(expected);
  });

  it("does not match a key that merely shares a prefix", () => {
    expect(readEnvAssignment("AUTOBOTS_IMAGE_TAG_PREVIOUS=v1", "AUTOBOTS_IMAGE_TAG")).toBeNull();
  });

  it.each([
    ["export A=v1.2.3", "v1.2.3"],
    ["export\tA=v1.2.3", "v1.2.3"],
    ['export A="v1.2.3" # pinned', "v1.2.3"],
    ["export   A = v1.2.3", "v1.2.3"],
  ])("reads an export-prefixed assignment: %j", (contents, expected) => {
    expect(readEnvAssignment(contents, "A")).toBe(expected);
  });

  it.each(["exported=no", "OTHER_AUTOBOTS_IMAGE_TAG=x", "# export AUTOBOTS_IMAGE_TAG=x"])(
    "does not match %j for the key AUTOBOTS_IMAGE_TAG",
    (line) => {
      expect(readEnvAssignment(line, "AUTOBOTS_IMAGE_TAG")).toBeNull();
    },
  );
});

describe("missingSecretAssignments", () => {
  const generate = () => "f".repeat(32);

  it("adds the app database password to a .env from before database roles", () => {
    expect(missingSecretAssignments("POSTGRES_PASSWORD=x\n", generate)).toEqual({
      POSTGRES_APP_PASSWORD: generate(),
    });
    expect(missingSecretAssignments("POSTGRES_APP_PASSWORD=\n", generate)).toEqual({
      POSTGRES_APP_PASSWORD: generate(),
    });
  });

  it("never replaces a password that is already set", () => {
    expect(missingSecretAssignments("POSTGRES_APP_PASSWORD='kept'\n", generate)).toEqual({});
  });

  it.each(["kept#literal", "'kept # literal' # comment", '"kept # literal" # comment'])(
    "keeps an existing password containing a hash: %s",
    (value) => {
      expect(missingSecretAssignments(`POSTGRES_APP_PASSWORD=${value}\n`, generate)).toEqual({});
    },
  );

  it("generates a password when the assignment contains only a comment", () => {
    expect(missingSecretAssignments("POSTGRES_APP_PASSWORD= # comment\n", generate)).toEqual({
      POSTGRES_APP_PASSWORD: generate(),
    });
  });

  it("generates a URI-safe value by default", () => {
    expect(missingSecretAssignments("").POSTGRES_APP_PASSWORD).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("readTagState", () => {
  it("reads the pinned tag and the rollback tag", () => {
    const contents = "AUTOBOTS_IMAGE_TAG=v1.1.0\nAUTOBOTS_IMAGE_TAG_PREVIOUS=v1.0.0\n";
    expect(readTagState(contents)).toEqual({ currentTag: "v1.1.0", previousTag: "v1.0.0" });
  });

  it("reads export-prefixed tags, as Compose does", () => {
    const contents =
      "export AUTOBOTS_IMAGE_TAG=v1.2.3\nexport AUTOBOTS_IMAGE_TAG_PREVIOUS=v1.2.2\n";
    expect(readTagState(contents)).toEqual({ currentTag: "v1.2.3", previousTag: "v1.2.2" });
  });

  it.each(["", '"', "'"])("reads tags with inline comments and %j quoting", (quote) => {
    const contents = [
      `AUTOBOTS_IMAGE_TAG=${quote}v1.2.3${quote} # pinned`,
      `AUTOBOTS_IMAGE_TAG_PREVIOUS=${quote}v1.2.2${quote} # rollback`,
    ].join("\n");
    expect(readTagState(contents)).toEqual({ currentTag: "v1.2.3", previousTag: "v1.2.2" });
  });

  it("falls back to the locally built tag when nothing is pinned yet", () => {
    expect(readTagState("")).toEqual({ currentTag: "local", previousTag: null });
  });

  it("ignores values in the file that are not usable tags", () => {
    const contents = "AUTOBOTS_IMAGE_TAG=-rm\nAUTOBOTS_IMAGE_TAG_PREVIOUS=$(id)\n";
    expect(readTagState(contents)).toEqual({ currentTag: "local", previousTag: null });
  });
});

describe("truncateOutput", () => {
  it("keeps short output as-is and keeps the tail of long output", () => {
    expect(truncateOutput("done\n")).toBe("done");
    const long = truncateOutput("x".repeat(20_000));
    expect(long.startsWith("…")).toBe(true);
    expect(long.length).toBeLessThan(9_000);
  });
});
