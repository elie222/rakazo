import { access, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadIosScreenshotCatalog } from "./ios-screenshot-catalog.js";

const mobileDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../apps/mobile",
);
const catalogDir = path.join(mobileDir, "e2e", "ios-screenshots");

/** Screens the catalog cannot reach yet, and why. Capture one and remove it here. */
const UNCOVERED: Record<string, string> = {
  "appearance/custom-theme":
    "opens from the Theme menu's Custom option; the catalog flow does not open it yet",
  "calendar/index": "behind the calendar Labs toggle; the catalog fixtures do not enable it",
  "collections/index": "behind the collections Labs toggle; the catalog fixtures do not enable it",
  "dashboard/index": "behind the dashboard Labs toggle; the catalog fixtures do not enable it",
  "feedback/index": "opens only on billing deployments; the catalog fixtures run without billing",
  "integration-setup": "redirects to Integrations",
  "mail/index": "behind the mail Labs toggle; the catalog fixtures do not enable it",
  "meeting-calendar": "the catalog fixtures do not enable a meeting calendar",
  "meeting-transcript": "the catalog fixtures produce no meeting transcripts",
  meetings: "the catalog fixtures do not enable a meeting provider",
  "model-settings": "opens only for a model the catalog cannot describe; the fixtures connect none",
  "new-section":
    "opens on Android or when the account has multiple spaces; single-space iOS uses the native prompt",
  "onboarding/apps":
    "opens after the signup survey only when a managed connector catalog is configured; the catalog fixtures run without one",
  pair: "requires a desktop This computer pairing code; the catalog fixtures run without a desktop host",
  share: "Android only: iOS has no share extension yet",
  "skill/changes": "opens from a skill of your own; the catalog fixtures create none",
  "bot-templates/share":
    "opens from a bot's own menu with its id; the catalog flow does not open one yet",
  "this-phone": "Android only: iOS has no app usage action yet",
};

/** Route names under app/, without route groups, layouts, or Expo Router hooks. */
async function appRoutes(dir: string, prefix = ""): Promise<string[]> {
  const routes: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const group = /^\(.*\)$/.test(entry.name);
      routes.push(
        ...(await appRoutes(
          path.join(dir, entry.name),
          group ? prefix : `${prefix}${entry.name}/`,
        )),
      );
    } else if (/\.tsx$/.test(entry.name) && !/^[_+]/.test(entry.name)) {
      routes.push(`${prefix}${entry.name.replace(/\.tsx$/, "")}`);
    }
  }
  return routes;
}

describe("iOS screenshot catalog", () => {
  it("lists named sections whose flow files exist", async () => {
    const sections = await loadIosScreenshotCatalog(catalogDir);
    for (const section of sections) {
      await access(path.join(catalogDir, section.flow));
    }
  });

  it("captures every app screen or says why not", async () => {
    const routes = (await appRoutes(path.join(mobileDir, "app"))).sort();
    const captured = new Set(
      (await loadIosScreenshotCatalog(catalogDir)).flatMap((section) => section.screens),
    );
    expect(routes.filter((route) => !captured.has(route) && !UNCOVERED[route])).toEqual([]);
    expect(
      [...captured, ...Object.keys(UNCOVERED)].filter((route) => !routes.includes(route)),
    ).toEqual([]);
    expect(Object.keys(UNCOVERED).filter((route) => captured.has(route))).toEqual([]);
  });
});
