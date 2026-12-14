import type { AgentImportNeed } from "@autobots/contracts";

type ImportNeedMessage = { id: string; message: string; values?: Record<string, string> };

// Keep the generated Lingui IDs so existing catalogs continue to translate the same messages.
export function importNeedMessage(need: AgentImportNeed): ImportNeedMessage {
  switch (need.kind) {
    case "api_key":
      return /* i18n */ {
        id: "1Gc_Hk",
        message: "API key for {provider}",
        values: { provider: need.provider },
      };
    case "credentials":
      return /* i18n */ {
        id: "R5g2p7",
        message: "Credentials: {names}",
        values: { names: need.names.join(", ") },
      };
    case "env":
      return /* i18n */ {
        id: "TT8c_Y",
        message: "Environment variables: {names}",
        values: { names: need.names.join(", ") },
      };
    case "program":
      return /* i18n */ {
        id: "CjW4M8",
        message: "Program: {name}",
        values: { name: need.name },
      };
    case "local_paths":
      return /* i18n */ {
        id: "JUi7kj",
        message: "Uses paths on your computer",
      };
    case "requires":
      return /* i18n */ {
        id: "lyTF75",
        message: "Needs: {names}",
        values: { names: need.names.join(", ") },
      };
    case "turn_on":
      return /* i18n */ { id: "URAE3q", message: "Paused" };
    case "webhook":
      return /* i18n */ {
        id: "0V8kDP",
        message: "Point its source at the new webhook",
      };
    case "email_address":
      return /* i18n */ { id: "UpjSFi", message: "Needs an email address" };
    case "chat_app":
      return /* i18n */ {
        id: "vHLYdk",
        message: "Connect it to {app}",
        values: { app: need.provider },
      };
    case "bundled_files":
      return /* i18n */ {
        id: "C9v5mW",
        message: "Uses files that are not imported",
      };
  }
}

export function englishImportNeed({ message, values }: ImportNeedMessage): string {
  return message.replace(/\{(\w+)\}/g, (match, name: string) => values?.[name] ?? match);
}
