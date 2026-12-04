import type { AgentImportNeed } from "@rakazo/contracts";

type ImportNeedMessage = { id: string; message: string; values?: Record<string, string> };

export function importNeedMessage(need: AgentImportNeed): ImportNeedMessage {
  switch (need.kind) {
    case "api_key":
      return /* i18n */ {
        id: "API key for {provider}",
        message: "API key for {provider}",
        values: { provider: need.provider },
      };
    case "credentials":
      return /* i18n */ {
        id: "Credentials: {names}",
        message: "Credentials: {names}",
        values: { names: need.names.join(", ") },
      };
    case "env":
      return /* i18n */ {
        id: "Environment variables: {names}",
        message: "Environment variables: {names}",
        values: { names: need.names.join(", ") },
      };
    case "program":
      return /* i18n */ {
        id: "Program: {name}",
        message: "Program: {name}",
        values: { name: need.name },
      };
    case "local_paths":
      return /* i18n */ {
        id: "Uses paths on your computer",
        message: "Uses paths on your computer",
      };
    case "requires":
      return /* i18n */ {
        id: "Needs: {names}",
        message: "Needs: {names}",
        values: { names: need.names.join(", ") },
      };
    case "turn_on":
      return /* i18n */ { id: "Paused", message: "Paused" };
    case "webhook":
      return /* i18n */ {
        id: "Point its source at the new webhook",
        message: "Point its source at the new webhook",
      };
    case "email_address":
      return /* i18n */ { id: "Needs an email address", message: "Needs an email address" };
    case "chat_app":
      return /* i18n */ {
        id: "Connect it to {app}",
        message: "Connect it to {app}",
        values: { app: need.provider },
      };
    case "bundled_files":
      return /* i18n */ {
        id: "Uses files that are not imported",
        message: "Uses files that are not imported",
      };
  }
}

export function englishImportNeed({ message, values }: ImportNeedMessage): string {
  return message.replace(/\{(\w+)\}/g, (match, name: string) => values?.[name] ?? match);
}
