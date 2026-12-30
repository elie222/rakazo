import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { loadRules, report, scan, violations } from "./ratchets.mjs";

const rule = (await loadRules()).find((candidate) => candidate.name === "mobile-side-insets");

const fixture = mkdtempSync(path.join(tmpdir(), "mobile-side-insets-"));
after(() => rmSync(fixture, { recursive: true }));

const sources = {
  "apps/mobile/app/(settings)/missing.tsx":
    'export default function Screen() {\n  return <ScrollView contentInsetAdjustmentBehavior="automatic" />;\n}\n',
  "apps/mobile/app/(settings)/inset.tsx":
    "export default function Screen() {\n  const sideInsets = useSideInsets();\n  return <ScrollView style={sideInsets} />;\n}\n",
  "apps/mobile/app/safe-all.tsx":
    "export default function Screen() {\n  return <SafeAreaView><ScrollView /></SafeAreaView>;\n}\n",
  "apps/mobile/app/safe-bottom-only.tsx":
    'export default function Screen() {\n  return <SafeAreaView edges={["bottom"]}><ScrollView /></SafeAreaView>;\n}\n',
  "apps/mobile/app/non-scrolling-top-only.tsx":
    "export default function Screen() {\n  const insets = useSafeAreaInsets();\n  return <View style={{ paddingTop: insets.top }} />;\n}\n",
  "apps/mobile/components/sheet-missing.tsx":
    'export function Sheet() {\n  return <Modal presentationStyle="pageSheet"><View /></Modal>;\n}\n',
  "apps/mobile/components/sheet-padded.tsx":
    'export function Sheet() {\n  const sheetPadding = useSheetPadding();\n  return <Modal presentationStyle="pageSheet"><View style={sheetPadding} /></Modal>;\n}\n',
  "apps/mobile/components/fullscreen-modal.tsx":
    'export function Full() {\n  return <Modal presentationStyle="fullScreen"><View /></Modal>;\n}\n',
  "apps/mobile/app/_layout.tsx":
    "export default function Layout() {\n  return <ScrollView />;\n}\n",
};

for (const [file, text] of Object.entries(sources)) {
  mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
  writeFileSync(path.join(fixture, file), text);
}

const found = scan([rule], Object.keys(sources), fixture).get(rule.name);

test("flags mobile routes and sheet modals that omit side safe-area insets", () => {
  assert.deepEqual(
    Object.fromEntries([...found].map(([file, hits]) => [file, hits.map((hit) => hit.line)])),
    {
      "apps/mobile/app/(settings)/missing.tsx": [2],
      "apps/mobile/app/non-scrolling-top-only.tsx": [2],
      "apps/mobile/app/safe-bottom-only.tsx": [2],
      "apps/mobile/components/sheet-missing.tsx": [2],
    },
  );
});

test("allows screens with side insets, full SafeAreaView, layouts, and non-sheet modals", () => {
  for (const file of [
    "apps/mobile/app/(settings)/inset.tsx",
    "apps/mobile/app/safe-all.tsx",
    "apps/mobile/components/sheet-padded.tsx",
    "apps/mobile/components/fullscreen-modal.tsx",
    "apps/mobile/app/_layout.tsx",
  ]) {
    assert.equal(found.has(file), false, file);
  }
});

test("reports the fix when a new screen or sheet omits side insets", () => {
  const failure = report(rule, violations({}, found));
  assert.match(failure, /useSideInsets\(\)/);
  assert.match(failure, /useSheetPadding\(\)/);
  assert.match(failure, /apps\/mobile\/app\/\(settings\)\/missing\.tsx:2/);
  assert.match(failure, /apps\/mobile\/components\/sheet-missing\.tsx:2/);
});
