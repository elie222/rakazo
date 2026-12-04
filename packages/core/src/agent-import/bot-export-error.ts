export type GrokBotExportErrorCode = "not_export" | "cut_off" | "too_large" | "newer_version";

export class GrokBotExportError extends Error {
  readonly code: GrokBotExportErrorCode;
  constructor(code: GrokBotExportErrorCode) {
    super(code);
    this.name = "GrokBotExportError";
    this.code = code;
  }
}
