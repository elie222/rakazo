import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { loadRules, report, scan, violations } from "./ratchets.mjs";

const rule = (await loadRules()).find((candidate) => candidate.name === "mobile-stacked-form-gap");

const fixture = mkdtempSync(path.join(tmpdir(), "mobile-stacked-form-gap-"));
after(() => rmSync(fixture, { recursive: true }));

const sources = {
  "apps/mobile/app/touching-view.tsx": `
export default function Screen() {
  return (
    <View style={styles.section}>
      <TextInput />
      <SettingsGroup><MenuPicker /></SettingsGroup>
    </View>
  );
}
const styles = StyleSheet.create({ section: { marginTop: 4 } });
`,
  "apps/mobile/app/touching-scroll.tsx": `
export default function Screen() {
  return (
    <ScrollView contentContainerStyle={styles.content}>
      <SettingsGroup><SettingsRow /></SettingsGroup>
      <SettingsGroup><SettingsRow /></SettingsGroup>
    </ScrollView>
  );
}
const styles = StyleSheet.create({ content: { paddingTop: 12 } });
`,
  "apps/mobile/app/spaced-view.tsx": `
export default function Screen() {
  return (
    <View style={styles.section}>
      <TextInput />
      <SettingsGroup><MenuPicker /></SettingsGroup>
    </View>
  );
}
const styles = StyleSheet.create({ section: { marginTop: 4, gap: 12 } });
`,
  "apps/mobile/app/inline-gap.tsx": `
export default function Screen() {
  return (
    <View style={{ gap: 12 }}>
      <TextInput />
      <TextInput />
    </View>
  );
}
`,
  "apps/mobile/app/horizontal-row.tsx": `
export default function Screen() {
  return (
    <View style={{ flexDirection: "row" }}>
      <TextInput />
      <TextInput />
    </View>
  );
}
`,
  "apps/mobile/app/exclusive-ternary.tsx": `
export default function Screen({ a }: { a: boolean }) {
  return (
    <ScrollView>
      {a ? (
        <SettingsGroup><SettingsRow /></SettingsGroup>
      ) : (
        <SettingsGroup><SettingsRow /></SettingsGroup>
      )}
    </ScrollView>
  );
}
`,
  "apps/mobile/app/inside-group.tsx": `
export default function Screen() {
  return (
    <SettingsGroup>
      <MenuPicker />
      <MenuPicker />
    </SettingsGroup>
  );
}
`,
};

for (const [file, text] of Object.entries(sources)) {
  mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
  writeFileSync(path.join(fixture, file), text);
}

const found = scan([rule], Object.keys(sources), fixture).get(rule.name);

test("flags vertical View and ScrollView containers stacking controls without gap", () => {
  assert.deepEqual(
    Object.fromEntries([...found].map(([file, hits]) => [file, hits.map((hit) => hit.line)])),
    {
      "apps/mobile/app/touching-scroll.tsx": [4],
      "apps/mobile/app/touching-view.tsx": [4],
    },
  );
});

test("allows containers with gap, horizontal rows, exclusive ternaries, and rows inside SettingsGroup", () => {
  for (const file of [
    "apps/mobile/app/spaced-view.tsx",
    "apps/mobile/app/inline-gap.tsx",
    "apps/mobile/app/horizontal-row.tsx",
    "apps/mobile/app/exclusive-ternary.tsx",
    "apps/mobile/app/inside-group.tsx",
  ]) {
    assert.equal(found.has(file), false, file);
  }
});

test("reports the fix when a container omits gap", () => {
  const failure = report(rule, violations({}, found));
  assert.match(failure, /gap/);
  assert.match(failure, /apps\/mobile\/app\/touching-view\.tsx:4/);
  assert.match(failure, /apps\/mobile\/app\/touching-scroll\.tsx:4/);
});
