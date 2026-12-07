import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";
import * as stub from "./expo-router-test-stub";

const mobileRoot = join(import.meta.dirname, "../..");

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.tsx?$/.test(entry.name)) yield path;
  }
}

it("exports every expo-router name the app imports", () => {
  const missing: string[] = [];
  for (const file of sourceFiles(mobileRoot)) {
    const source = readFileSync(file, "utf8");
    for (const [, names] of source.matchAll(/import\s+\{([^}]*)\}\s+from\s+"expo-router"/g)) {
      for (const raw of names?.split(",") ?? []) {
        const name = raw.trim();
        if (!name || name.startsWith("type ")) continue;
        const imported = name.split(/\s+as\s+/)[0] ?? name;
        if (!(imported in stub)) missing.push(`${imported} (${relative(mobileRoot, file)})`);
      }
    }
  }
  expect(missing).toEqual([]);
});

it("gives its navigation objects every method the app calls on one", () => {
  const navigation = { ...stub.useNavigation(), ...stub.useNavigationContainerRef() };
  const missing = new Set<string>();
  for (const file of sourceFiles(mobileRoot)) {
    if (/\.test\.tsx?$/.test(file)) continue;
    for (const [, method] of readFileSync(file, "utf8").matchAll(/\bnavigation\??\.(\w+)\(/g)) {
      if (method && !(method in navigation)) missing.add(method);
    }
  }
  expect([...missing]).toEqual([]);
});

// These two run in order: the second fails if pin-test-env.ts stops running the stand-in's reset.
it("records a navigation", () => {
  stub.router.push("/settings");
  expect(stub.router.push).toHaveBeenCalledTimes(1);
});

it("starts the next test with no navigations recorded", () => {
  expect(stub.router.push).not.toHaveBeenCalled();
});
