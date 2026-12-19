import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "./unified-diff";

const SAMPLE_GIT_DIFF = `diff --git a/apps/landing/public/sitemap.xml b/apps/landing/public/sitemap.xml
index 9f77f9c..35aeb42 100644
--- a/apps/landing/public/sitemap.xml
+++ b/apps/landing/public/sitemap.xml
@@ -100,4 +100,6 @@
   <url>
     <loc>https://example.com/old</loc>
   </url>
+  <url>
+    <loc>https://example.com/new</loc>
+  </url>
-  <old />
diff --git a/apps/landing/src/data/platforms.ts b/apps/landing/src/data/platforms.ts
--- a/apps/landing/src/data/platforms.ts
+++ b/apps/landing/src/data/platforms.ts
@@ -1,2 +1,3 @@
 export const platforms = [
+  "hermes",
 ];
`;

describe("parseUnifiedDiff", () => {
  it("parses multi-file git diffs with counts and stripped prefixes", () => {
    const files = parseUnifiedDiff(SAMPLE_GIT_DIFF, "changes.patch.txt");
    expect(files).toHaveLength(2);
    expect(files?.[0]).toMatchObject({
      path: "apps/landing/public/sitemap.xml",
      additions: 3,
      deletions: 1,
    });
    expect(files?.[0]?.lines[0]).toEqual({ kind: "hunk", text: "@@ -100,4 +100,6 @@" });
    expect(files?.[0]?.lines[4]).toEqual({ kind: "added", text: "  <url>" });
    expect(files?.[0]?.lines[7]).toEqual({ kind: "removed", text: "  <old />" });
    expect(files?.[1]).toMatchObject({
      path: "apps/landing/src/data/platforms.ts",
      additions: 1,
      deletions: 0,
    });
  });

  it("tracks hunk line counts so ---/+++ edits stay in the hunk and trailing signatures are ignored", () => {
    const patch = `--- a/doc.md
+++ b/doc.md
@@ -1,2 +1,2 @@
--- old rule
+++ new rule
 keep
-- 
2.44.0
`;
    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(1);
    expect(files?.[0]).toMatchObject({ path: "doc.md", additions: 1, deletions: 1 });
    expect(files?.[0]?.lines.map((l) => l.kind)).toEqual(["hunk", "removed", "added", "context"]);
  });

  it("splits multi-file unified diffs without diff --git headers", () => {
    const patch = `--- a/one.ts
+++ b/one.ts
@@ -1,1 +1,1 @@
-a
+b
--- a/two.ts
+++ b/two.ts
@@ -1,1 +1,1 @@
-c
+d
`;
    const files = parseUnifiedDiff(patch);
    expect(files?.map((f) => f.path)).toEqual(["one.ts", "two.ts"]);
  });

  it("keeps the entire path when a mode-only diff contains a directory ending in b", () => {
    const patch = `diff --git a/project b/notes b/project b/notes
old mode 100644
new mode 100755
`;
    expect(parseUnifiedDiff(patch)?.[0]?.path).toBe("project b/notes");
  });

  it("uses explicit rename and copy destinations when Git paths are ambiguous", () => {
    const patch = `diff --git a/foo b/foo b/foo b/foo
similarity index 100%
rename from foo b/foo b/foo
rename to foo
diff --git a/foo b/b/project b/notes
similarity index 100%
copy from foo
copy to b/project b/notes
`;
    expect(parseUnifiedDiff(patch)?.map((file) => file.path)).toEqual(["foo", "b/project b/notes"]);
  });

  it("preserves non-hunk git file changes and decodes quoted UTF-8 paths", () => {
    const patch = `diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"
rename from old.txt
rename to "caf\\303\\251.txt"
`;
    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(1);
    expect(files?.[0]?.path).toBe("café.txt");
    expect(files?.[0]?.lines).toHaveLength(2);
  });

  it("preserves non-BMP characters in quoted diff paths", () => {
    const patch = `--- "a/😀.txt"\n+++ "b/😀.txt"\n@@ -1,1 +1,1 @@\n-a\n+b\n`;
    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(1);
    expect(files?.[0]?.path).toBe("😀.txt");
  });

  it("keeps new-file mode metadata and trailing no-newline markers on the same file card", () => {
    const patch = `diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,1 @@
+export const x = 1;
\\ No newline at end of file
`;
    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(1);
    expect(files?.[0]).toMatchObject({ path: "new.ts", additions: 1, deletions: 0 });
    expect(files?.[0]?.lines.at(-1)).toEqual({
      kind: "hunk",
      text: "\\ No newline at end of file",
    });
  });

  it("returns null for plain text that quotes a hunk header or exceeds the line/size cap", () => {
    expect(parseUnifiedDiff("Notes:\n@@ -1,2 +1,3 @@\n+ bullet", "notes.txt")).toBeNull();
    const huge = `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,5001 @@\n${"+x\n".repeat(5001)}`;
    expect(parseUnifiedDiff(huge, "huge.patch.txt")).toBeNull();
    const longLine = `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n+${"x".repeat(512_001)}\n`;
    expect(parseUnifiedDiff(longLine, "long.patch.txt")).toBeNull();
  });
});
