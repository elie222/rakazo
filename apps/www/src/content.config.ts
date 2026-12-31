import { defineCollection } from "astro:content";
import { readFile } from "node:fs/promises";
import { plainTextFromMarkdown } from "@rakazo/core";
import { parseChangelog } from "@rakazo/core/release-notes";
import { z } from "astro/zod";
import type { collections as marketingCollections } from "marketing-content";
import { filterPublishedChangelog, prefixHeadingIds } from "./changelog";
import { DOCS_SLUGS } from "./docs";
import { rewriteDocsLinks, rewriteRepoLinks } from "./docs-links";
import { latestPublishedReleaseVersion } from "./github";

const marketing = import.meta.glob<{ collections: typeof marketingCollections }>(
  "./marketing/content.ts",
  { eager: true },
);

/** The paragraph right under a doc's H1, as plain text, for its meta description. */
function leadParagraph(markdown: string): string | undefined {
  const blocks = markdown.split(/\n\s*\n/).map((block) => block.trim());
  const heading = blocks.findIndex((block) => block.startsWith("# "));
  const lead = heading < 0 ? undefined : blocks[heading + 1];
  if (!lead || /^[#>!<|`*\-\d]/.test(lead)) return undefined;
  return plainTextFromMarkdown(lead) || undefined;
}

const docs = defineCollection({
  schema: z.object({ description: z.string().optional() }),
  loader: {
    name: "repo-docs",
    async load({ store, renderMarkdown, watcher }) {
      store.clear();
      for (const slug of DOCS_SLUGS) {
        const url = new URL(`../../../docs/${slug}.md`, import.meta.url);
        const body = rewriteDocsLinks(await readFile(url, "utf8"), slug);
        store.set({
          id: slug,
          data: { description: leadParagraph(body) },
          body,
          rendered: await renderMarkdown(body),
        });
        watcher?.add(url.pathname);
      }
    },
  },
});

/** The repository's own release notes, served as markdown for bots and rendered at /changelog/. */
const changelog = defineCollection({
  schema: z.object({
    releases: z.array(
      z.object({
        version: z.string(),
        date: z.string().nullable(),
        anchor: z.string(),
        html: z.string(),
      }),
    ),
  }),
  loader: {
    name: "repo-changelog",
    async load({ store, renderMarkdown, watcher }) {
      store.clear();
      const url = new URL("../../../CHANGELOG.md", import.meta.url);
      const raw = rewriteRepoLinks(await readFile(url, "utf8"), "CHANGELOG.md");
      const body = filterPublishedChangelog(raw, await latestPublishedReleaseVersion());
      const releases = await Promise.all(
        parseChangelog(body).map(async (section) => ({
          version: section.version,
          date: section.date,
          anchor: section.anchor,
          html: prefixHeadingIds((await renderMarkdown(section.body)).html, section.anchor),
        })),
      );
      store.set({ id: "changelog", data: { releases }, body });
      watcher?.add(url.pathname);
    },
  },
});

export const collections = {
  docs,
  changelog,
  ...marketing["./marketing/content.ts"]?.collections,
};
