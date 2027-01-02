import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lingui } from "@lingui/vite-plugin";
import { defineConfig } from "vitest/config";
import { partitionTestFiles } from "./scripts/vitest-project-paths.ts";

const include = [
  ".agents/skills/*/*.test.ts",
  "packages/*/src/**/*.test.{ts,tsx}",
  "infra/sandboxes/supervisor/src/**/*.test.ts",
  "infra/updater/src/**/*.test.ts",
  "apps/desktop/src/**/*.test.ts",
  "apps/web/src/**/*.test.{ts,tsx}",
  "apps/web/server/**/*.test.ts",
  "apps/mobile/{lib,components}/**/*.test.{ts,tsx}",
  "apps/mobile/plugins/**/*.test.js",
  "apps/api/src/**/*.test.ts",
  "apps/worker/src/**/*.test.ts",
  "apps/cli/src/**/*.test.ts",
];

// Package scripts run from their own folder, so paths resolve from the repo root, not the cwd.
const root = path.dirname(fileURLToPath(import.meta.url));
// The slowest files start processes (shell scripts, CLIs, servers). CI runs them in their own job
// beside the unit shards, so they never set a shard's finish time. List a new one in
// vitest.processes.json when it takes more than a few seconds.
const processes: string[] = JSON.parse(
  readFileSync(path.join(root, "vitest.processes.json"), "utf8"),
);

// Files that mock modules, assign globals, or change the environment by hand keep a fresh module
// graph; the rest share one per worker, which skips re-importing the same modules for every file.
// Spies, stubbed envs and globals, and fake timers are undone before each test (see `test` below
// and pin-test-env.ts), so files that only use those share too.
// Files that replace prototype methods or reference `@hono/node-server` directly keep a fresh
// graph too. By default, starting a Hono listener replaces the global Request and Response.
// The model catalog is built once per process from the model env vars, so files that stub them
// stay isolated too. Clean `@vitest-environment jsdom` files share one jsdom environment per
// worker (`shared-jsdom`); other `@vitest-environment` directives stay isolated.
// Under `COPY_TEST_DATABASE`, clean Postgres suites share a worker database truncated between
// files (`shared`), while suites that alter tables, schemas, policies, or grants stay isolated
// on their own fresh copy.
const mutatesSharedState =
  /vi\.(mock|doMock|resetModules)\(|globalThis\.\w+ *=[^=]|(globalThis|global|window)\[[^\]]+\] *=[^=]|process\.env(\.\w+|\[[^\]]+\]) *=[^=]|delete process\.env|defineProperty\((globalThis|global|window|document|navigator|process)|process\.chdir|\.prototype\.\w+ *=[^=]|stubEnv\(\s*["'`](RAKAZO_LOCAL_|RAKAZO_OPENAI_COMPATIBLE|PI_)|@hono\/node-server/;
const ctrlDomEnvironment = /@vitest-environment\s+ctrl-dom\b/;
const anyVitestEnvironment = /@vitest-environment\b/;
const mutatesDatabaseSchema =
  /\b(ALTER\s+TABLE|CREATE\s+TABLE|DROP\s+TABLE|CREATE\s+SCHEMA|DROP\s+SCHEMA|DROP\s+POLICY|CREATE\s+POLICY|CREATE\s+ROLE|ALTER\s+ROLE)\b|\b(GRANT|REVOKE)\s+(SELECT|INSERT|UPDATE|DELETE|USAGE|EXECUTE|ALL)\b/i;
// Opt-in database, canary, live-E2E, and backup suites skip every test unless their env flag is
// set. Excluding them up front avoids transforming and importing 250+ heavy suites during offline
// unit runs.
const skippedSuites = [
  ...(process.env.VERIFY_DATABASE === "1" || process.env.COPY_TEST_DATABASE === "1"
    ? []
    : [
        "**/*.postgres.test.*",
        "packages/testkit/src/product/{journeys,authorization,attachments,voice,search,executor-lifecycle,connections,bot-secrets}.test.ts",
      ]),
  ...(process.env.VERIFY_PROVIDERS ? [] : ["**/*.canary.test.*"]),
  ...(process.env.RUN_COMPUTER_E2E === "1" ? [] : ["**/*.e2e.test.*"]),
  ...(process.env.VERIFY_COMPOSE_BACKUP === "1" ? [] : ["**/*.backup.test.*"]),
];

const copyTestDatabase = Boolean(process.env.COPY_TEST_DATABASE);
const { isolated, isolatedDom, sharedDom } = partitionTestFiles(
  include.flatMap((pattern) => globSync(pattern, { cwd: root, exclude: skippedSuites })),
  processes,
  (file) => {
    const source = readFileSync(path.join(root, file), "utf8");
    const isCtrlDom = ctrlDomEnvironment.test(source);
    if (mutatesSharedState.test(source)) return isCtrlDom ? "isolated-dom" : "isolated";
    if (copyTestDatabase && mutatesDatabaseSchema.test(source)) return "isolated";
    if (isCtrlDom) return "shared-dom";
    if (anyVitestEnvironment.test(source)) return "isolated";
    return "shared";
  },
);

// `@ctrl/dom` requires Node >= 26 and is listed in optionalDependencies so Node 24 Docker builds
// and local Node 24 installs succeed under engineStrict. Fall back to jsdom when it is absent.
const ctrlDomPlugin = await import("@ctrl/dom/vitest")
  .then((mod) => mod.ctrlDom({ testingLibrary: false }))
  .catch(() => null);
const ctrlDomFallbackId = "\0vitest-environment-ctrl-dom-fallback";
const domEnvironmentPlugin = ctrlDomPlugin ?? {
  name: "ctrl-dom-jsdom-fallback",
  resolveId(id: string) {
    return id === "vitest-environment-ctrl-dom" ? ctrlDomFallbackId : null;
  },
  load(id: string) {
    return id === ctrlDomFallbackId
      ? 'import { builtinEnvironments } from "vitest/runtime"; export default builtinEnvironments.jsdom;'
      : null;
  },
};

export default defineConfig({
  // Mobile imports its translation catalogs as `.po` files.
  // Some runs start outside the repo, so the config is named rather than searched for.
  plugins: [domEnvironmentPlugin, lingui({ configPath: path.join(root, "lingui.config.ts") })],
  resolve: {
    alias: [
      {
        // Importing Electron under Node can download its binary in every worker.
        // Tests that exercise native APIs supply their own vi.mock("electron").
        find: /^electron$/,
        replacement: path.join(root, "apps/desktop/src/electron-test-stub.ts"),
      },
      {
        // The published dist keeps JSX inside .js files, which vite cannot parse;
        // tests load the package's shipped TypeScript source instead.
        find: /^@ronradtke\/react-native-markdown-display$/,
        replacement: fileURLToPath(
          new URL(
            "./packages/chat-ui/node_modules/@ronradtke/react-native-markdown-display/src/index.tsx",
            import.meta.url,
          ),
        ),
      },
      {
        find: /^@lingui\/core\/macro$/,
        replacement: fileURLToPath(
          new URL("./packages/testkit/src/lingui-core-macro.ts", import.meta.url),
        ),
      },
      {
        find: /^@lingui\/react\/macro$/,
        replacement: fileURLToPath(
          new URL("./packages/testkit/src/lingui-react-macro.ts", import.meta.url),
        ),
      },
      {
        // A native keychain; tests get an in-memory one.
        find: /^expo-secure-store$/,
        replacement: fileURLToPath(
          new URL("./packages/testkit/src/expo-secure-store.ts", import.meta.url),
        ),
      },
      {
        // Native navigation; tests get a focused screen with fake router calls.
        find: /^expo-router$/,
        replacement: fileURLToPath(
          new URL("./apps/mobile/lib/navigation/expo-router-test-stub.tsx", import.meta.url),
        ),
      },
      {
        // A native view; tests see its Markdown as text.
        find: /^react-native-enriched-markdown$/,
        replacement: fileURLToPath(
          new URL("./packages/chat-ui/src/enriched-markdown-test-stub.tsx", import.meta.url),
        ),
      },
      // Native-only transitive deps of the renderer contain uncompiled Flow
      // source; stub them out in tests (they never render anyway).
      ...["react-native-fit-image", "@react-native-vector-icons/material-design-icons"].map(
        (dep) => ({
          find: new RegExp(`^${dep.replace(/[/]/g, "\\/")}$`),
          replacement: fileURLToPath(
            new URL("./packages/chat-ui/src/native-test-stubs.tsx", import.meta.url),
          ),
        }),
      ),
    ],
  },
  test: {
    // Load the markdown renderer's shipped TypeScript source through vite so
    // react-native can be mocked in node tests.
    server: { deps: { inline: [/react-native-markdown-display/] } },
    environment: "node",
    // Set here, not in `ctrlDom()`: inline projects do not inherit `test` options a plugin adds.
    environmentOptions: { "ctrl-dom": { timeSkip: false } },
    setupFiles: ["./packages/testkit/src/pin-test-env.ts"],
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    projects: [
      { extends: true, test: { name: "processes", include: processes } },
      { extends: true, test: { name: "isolated", include: isolated } },
      {
        extends: true,
        test: {
          name: "isolated-dom",
          environment: ctrlDomPlugin ? "ctrl-dom" : "jsdom",
          ...(ctrlDomPlugin ? { pool: "vmForks" as const } : {}),
          include: isolatedDom,
        },
      },
      {
        extends: true,
        test: {
          name: "shared-dom",
          environment: ctrlDomPlugin ? "ctrl-dom" : "jsdom",
          include: sharedDom,
          isolate: false,
        },
      },
      {
        extends: true,
        test: {
          name: "shared",
          include,
          exclude: [...processes, ...isolated, ...isolatedDom, ...sharedDom, ...skippedSuites],
          isolate: false,
          ...(copyTestDatabase ? { env: { RAKAZO_REUSE_WORKER_DB: "1" } } : {}),
        },
      },
    ],
  },
});
