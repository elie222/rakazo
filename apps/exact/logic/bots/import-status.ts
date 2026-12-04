import type { AgentImportNeed, AgentImportStatus } from "@rakazo/contracts";

/** What an imported item needs, as the review and the chat's checklist both say it. */
export function need(item: AgentImportNeed): string {
  switch (item.kind) {
    case "api_key":
      return `API key for ${item.provider}`;
    case "credentials":
      return `Credentials: ${item.names.join(", ")}`;
    case "env":
      return `Environment variables: ${item.names.join(", ")}`;
    case "program":
      return `Program: ${item.name}`;
    case "local_paths":
      return "Uses paths on your computer";
    case "requires":
      return `Needs: ${item.names.join(", ")}`;
    case "turn_on":
      return "Paused";
    case "webhook":
      return "Point its source at the new webhook";
    case "email_address":
      return "Needs an email address";
    case "chat_app":
      return `Connect it to ${item.provider}`;
    case "bundled_files":
      return "Uses files that are not imported";
  }
}

export function importStatusText(status: AgentImportStatus): string {
  switch (status.kind) {
    case "ready":
      return "Ready";
    case "needs_setup":
      return status.needs.map(need).join(", ");
    case "needs_review":
      return "Contains code to run";
    case "unsupported":
      return status.reason === "not_in_catalog"
        ? "Not in Rakazo's catalog"
        : "Not supported in Rakazo";
  }
}
