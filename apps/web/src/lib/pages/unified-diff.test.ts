import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "./unified-diff";

const SAMPLE_GIT_DIFF = `diff --git a/apps/landing/public/sitemap.xml b/apps/landing/public/sitemap.xml
index 9f77f9c..35aeb42 100644
--- a/apps/landing/public/sitemap.xml
+++ b/apps/landing/public/sitemap.xml
@@ -100,4 +100,7 @@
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
    expect(files?.[0]?.lines[0]).toEqual({ kind: "hunk", text: "@@ -100,4 +100,7 @@" });
    expect(files?.[0]?.lines[4]).toEqual({ kind: "added", text: "  <url>" });
    expect(files?.[0]?.lines[7]).toEqual({ kind: "removed", text: "  <old />" });
    expect(files?.[1]).toMatchObject({
      path: "apps/landing/src/data/platforms.ts",
      additions: 1,
      deletions: 0,
    });
  });

  it("returns null for ordinary plain text", () => {
    expect(parseUnifiedDiff("Just some notes\n+ a bullet\n- another", "notes.txt")).toBeNull();
  });
});
