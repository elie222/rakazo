import type { AuditEventFilter } from "@rakazo/contracts";
import { auditExportPath } from "@rakazo/core";
import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import {
  captureApiRequestContext,
  currentApiBase,
  currentSpaceSelectionGeneration,
} from "../api/api";
import { currentSessionGeneration } from "../api/session";
import { downloadToFile } from "../artifacts/artifact-bytes";

export async function shareAuditExport(filter: AuditEventFilter) {
  const selection = currentSpaceSelectionGeneration();
  const context = await captureApiRequestContext();
  const file = new File(Paths.cache, `audit-${Date.now()}.jsonl`);
  function assertCurrent() {
    if (
      selection !== currentSpaceSelectionGeneration() ||
      context.apiBase !== currentApiBase() ||
      context.sessionGeneration !== currentSessionGeneration()
    )
      throw new Error("Session changed");
  }
  try {
    if (!(await downloadToFile(context, auditExportPath(filter), file, assertCurrent)))
      throw new Error("Export unavailable");
    assertCurrent();
    await Sharing.shareAsync(file.uri, { mimeType: "application/x-ndjson" });
  } finally {
    if (file.exists) file.delete();
  }
}
