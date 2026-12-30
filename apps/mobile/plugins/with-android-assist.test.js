import { expect, it } from "vitest";
import { ASSIST_ACTIONS, addAssistIntentFilters } from "./with-android-assist.js";

function baseManifest() {
  return {
    application: [
      {
        $: { "android:name": ".MainApplication" },
        activity: [
          {
            $: { "android:name": ".MainActivity" },
            "intent-filter": [
              {
                action: [{ $: { "android:name": "android.intent.action.MAIN" } }],
                category: [{ $: { "android:name": "android.intent.category.LAUNCHER" } }],
              },
            ],
          },
        ],
      },
    ],
  };
}

it("adds Android assist intent filters with DEFAULT category to MainActivity", () => {
  const manifest = addAssistIntentFilters(baseManifest());
  const filters = manifest.application[0].activity[0]["intent-filter"];
  expect(filters).toHaveLength(2);
  expect(filters[0].action[0].$["android:name"]).toBe("android.intent.action.MAIN");
  expect(filters[1]).toEqual({
    action: ASSIST_ACTIONS.map((name) => ({ $: { "android:name": name } })),
    category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
  });
});

it("is idempotent when applied more than once", () => {
  const manifest = baseManifest();
  addAssistIntentFilters(manifest);
  addAssistIntentFilters(manifest);
  expect(manifest.application[0].activity[0]["intent-filter"]).toHaveLength(2);
});

it("fails prebuild when the manifest has no application or activity", () => {
  expect(() => addAssistIntentFilters({})).toThrow(/no <application>/);
  expect(() => addAssistIntentFilters({ application: [{ activity: [] }] })).toThrow(
    /no <activity>/,
  );
});
