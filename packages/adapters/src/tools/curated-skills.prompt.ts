import { createHash } from "node:crypto";
import { buildSkillMd } from "@rakazo/core";

type BundledCuratedSkill = {
  slug: string;
  source: string;
  name: string;
  description: string;
  content: string;
};

const SKILLS: ReadonlyArray<{
  slug: string;
  name: string;
  description: string;
  body: string;
}> = [
  {
    slug: "find-skills",
    name: "Find Skills",
    description: "Search skills.sh to find reusable skills for a task, or create a custom one.",
    body: `Help the user find an existing agent skill on skills.sh or create a custom one in Rakazo.

## Search skills.sh

Turn the user's request into a short 1-3 word search query (for example \`react\`, \`testing\`, \`postgres\`, or \`pr review\`) and fetch:

\`https://skills.sh/api/search?q=<url-encoded-query>&limit=10\`

Use \`web_fetch\`. If the first query returns nothing useful, try 1-2 broader or alternate keywords.

## Present the best matches

Pick the 3-5 most relevant results (higher \`installs\` is a useful signal when options overlap). For each result from the \`skills\` array, show:
- **Name** (\`name\`) and repository (\`source\`, linked as \`https://github.com/<source>\`)
- Install count (\`installs\`) when helpful
- A brief reason it fits the user's request

Tell the user they can add any of them in **Skills** by searching for the name or choosing **Add -> From GitHub** with the repository URL. Note that skills.sh entries are community-authored and should be reviewed before adding.

## If nothing fits

Offer to create a custom skill for the workflow right here using \`skill_create\`.`,
  },
  {
    slug: "find-a-domain",
    name: "Find a Domain",
    description: "Search available domains and compare registration and renewal prices.",
    body: `Help the user find a domain for their project.

Fetch \`https://vercel.com/domains/get-started.md\` with \`web_fetch\` and follow the guide to search for available domains, compare registration and renewal prices, and return a verified shortlist.

If the guide's CLI or HTTP checks require running commands and no computer is available in this chat, let the user know they can enable a computer so you can run the availability and pricing checks directly.`,
  },
];

/** Optional skill packs bundled with Rakazo and installed on demand from Skills -> Browse. */
const BUNDLED_CURATED_SKILLS: readonly BundledCuratedSkill[] = SKILLS.map(
  ({ slug, name, description, body }) => ({
    slug,
    source: `rakazo://skills/${slug}`,
    name,
    description,
    content: buildSkillMd({ name, description, body }),
  }),
);

const BUNDLED_SKILL_SOURCE = /^rakazo:\/\/skills\/([a-z0-9-]+)(?:@([a-f0-9]{40}))?$/;

/** Resolves a `rakazo://skills/<slug>[@<sha>]` pack without contacting GitHub. */
export function resolveBundledSkillPack(rawSource: string): {
  files: Array<{ path: string; content: string }>;
  resolvedSha: string;
  fallbackName: string;
  source: { gitUrl: string; ref?: string };
} | null {
  const match = BUNDLED_SKILL_SOURCE.exec(rawSource.trim());
  if (!match) return null;
  const [, slug, ref] = match;
  const skill = BUNDLED_CURATED_SKILLS.find((entry) => entry.slug === slug);
  if (!skill) throw new Error(`Unknown bundled skill pack "${slug}"`);
  const resolvedSha = createHash("sha1").update(skill.content).digest("hex");
  if (ref && ref !== resolvedSha) {
    throw new Error("Plugin commit SHA did not match the requested pin");
  }
  return {
    files: [{ path: "SKILL.md", content: skill.content }],
    resolvedSha,
    fallbackName: skill.name,
    source: { gitUrl: skill.source, ...(ref ? { ref } : {}) },
  };
}
