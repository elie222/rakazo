import type { ConnectorTool } from "@rakazo/adapter-kit";

const scriptInstructions =
  'Loop with await tools.call({name:"tool_name",arguments:{}}) one at a time (max 32). Extract before returning: only needed fields, never pages. No direct imports, network or files (use tools.call). Call interactive tools directly. Check completed actions before retrying.';

export const codeModeTool: ConnectorTool = {
  name: "code_mode",
  description:
    "Use direct tools for independent reads. For dependent pagination or joins, write a JS body. " +
    scriptInstructions,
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
    "For recurring checks (APIs or websites), call code_mode with save=true (after at most quick read-only browser_navigate/browser_snapshot). Include setup reads and browser_navigate before browser_run inside for fresh state on replay; throw if 0 expected items parse so layout changes trigger recovery. Never save secrets, fixed dates or one-offs. Do not repeat saved actions. For alerts only, return await tools.finishQuietly({}) if all checks succeeded and nothing needs attention. " +
    "Write a JS function body. " +
    scriptInstructions,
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
