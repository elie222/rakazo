import type { AgentImportNeed, AgentImportPlan, AgentImportSource } from "@rakazo/contracts";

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
  return message.replace(/\{(\w+)\}/g, (match, name: string) =>
    values && Object.hasOwn(values, name) ? (values[name] ?? match) : match,
  );
}

export function importSkipMessage(
  entry: Pick<AgentImportPlan["skipped"][number], "reason" | "blockedByOrganization">,
  source: AgentImportSource,
): ImportNeedMessage {
  switch (entry.reason) {
    case "runtime":
      return /* i18n */ { id: "90AAFu", message: "Not used by Rakazo" };
    case "invalid_skill":
      return /* i18n */ { id: "QEZEZN", message: "Not a valid skill" };
    case "builtin":
      return /* i18n */ { id: "-7fBMP", message: "Built-in" };
    case "unsupported":
      return entry.blockedByOrganization
        ? /* i18n */ { id: "JNsT-o", message: "Blocked by your organization" }
        : /* i18n */ { id: "kR-emp", message: "Not supported in Rakazo" };
    case "connected":
      return /* i18n */ { id: "R6lLw5", message: "Already connected" };
    case "invalid_file":
      return /* i18n */ { id: "QUyEZ3", message: "Could not read these files" };
    case "reconnect":
      return /* i18n */ { id: "V8qY-n", message: "Connect it again" };
    case "contains_key":
      return /* i18n */ { id: "I2yMBi", message: "Looks like it contains a key" };
    case "not_copied":
      return /* i18n */ { id: "KJ_eAL", message: "Excluded" };
    case "default":
      return source === "hermes"
        ? /* i18n */ { id: "VHIcxi", message: "Default from Hermes" }
        : /* i18n */ { id: "mxQegU", message: "Default from OpenClaw" };
  }
}
