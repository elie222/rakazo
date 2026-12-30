import type { APIRoute } from "astro";
import { markdownResponse } from "../agent-content";
import { benchmarks, clientLinks, clients, limitations, method } from "../native-clients";

export function getStaticPaths() {
  return clients.map((client) => ({ params: { client: client.slug }, props: client }));
}

export const GET: APIRoute<(typeof clients)[number]> = async ({ props, request }) => {
  const { github, app } = clientLinks(props.slug);
  return markdownResponse(
    `# ${props.name}

${props.stage}

${props.description}

${props.detail}

${props.caution}

[Build ${props.name} from source](${github}) · [Try Rakazo](${app})

## Mac benchmarks

| Measurement | BloodBot | ExactBot | Electron |
| --- | ---: | ---: | ---: |
${benchmarks.map((row) => `| ${row.join(" | ")} |`).join("\n")}

${method}

${limitations}
`,
    request.method,
  );
};
