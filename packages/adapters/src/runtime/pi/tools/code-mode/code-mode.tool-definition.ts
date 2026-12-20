import type { ConnectorTool } from "@rakazo/adapter-kit";

export const codeModeTool: ConnectorTool = {
  name: "code_mode",
  description:
    'For pagination or joins, write a JS function body. Use await tools.call({name:"tool_name",arguments:{}}) sequentially (max 32). For independent reads, onOversize:"returnError" alongside name returns {error:"result_too_large"} instead of stopping. Keep failed items pending. Return only needed fields and aggregates, omit raw rows. No imports, network or files. Call interactive tools directly. Check completed actions before retrying.',
  inputSchema: {
    type: "object",
    properties: { code: { type: "string", minLength: 1, maxLength: 16000 } },
    required: ["code"],
    additionalProperties: false,
  },
};

export const routineCodeModeTool: ConnectorTool = {
  ...codeModeTool,
  description:
    "For recurring checks call code_mode first with save=true, before any exploration. Include setup reads inside for fresh state on replay. Never save secrets, fixed dates or one-offs. Do not repeat saved actions. For alerts only, the script must return await tools.finishQuietly({}) if all checks succeeded and nothing needs attention. " +
    codeModeTool.description,
  inputSchema: {
    ...codeModeTool.inputSchema,
    properties: {
      code: { type: "string", minLength: 1, maxLength: 16000 },
      save: { type: "boolean" },
    },
  },
};

export const savedScriptFailure =
  "Saved script stopped. Report gaps as unknown, never clear. Verify completed actions before retrying.";

export const codeModeErrors = {
  quietFailed: "Cannot finish quietly. Verify the checks before reporting.",
  invalidRequest: "Invalid code mode request.",
  outputTooLarge: "Code mode output too large.",
  toolLimit: "Code mode tool limit reached.",
  interactiveTool: "Call interactive tools directly.",
  resultTooLarge: "Tool result too large for code mode. Request fewer rows or fields.",
  stopped: "Code mode stopped. Check completed actions before retrying.",
  scriptFailed: (detail: string) =>
    `Script failed. Report unchecked results as unknown, never empty. Verify actions before retrying. ${detail}`,
};

export const interruptedScript =
  "Script stopped at the pending call. Earlier calls are listed in order. Check their status before repeating any action. Continue the remaining work without restarting the script.";
