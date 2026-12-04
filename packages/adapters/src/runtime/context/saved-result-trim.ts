import { truncatePlainText } from "@rakazo/core";

export const COMPACT_SAVED_RESULT_MARKER = '[Saved id "';

function compactSavedResultNote(id: string): string {
  return `${COMPACT_SAVED_RESULT_MARKER}${id}"; use read_tool_result.]`;
}

function parsePlainRecord(json: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

function fitsJsonPreviewBudget(
  annotation: Record<string, unknown>,
  rawPreview: string,
  size: number,
): string | undefined {
  const emptyEncoded = JSON.stringify(annotation);
  if (emptyEncoded.length > size) return undefined;
  const encode = (len: number) =>
    JSON.stringify(
      len > 0 ? { ...annotation, preview: truncatePlainText(rawPreview, len) } : annotation,
    );
  let lo = 0;
  let hi = Math.min(rawPreview.length, size);
  let best = emptyEncoded;
  while (lo <= hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = encode(mid);
    if (candidate.length <= size) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function mergeCompactJsonBody(
  bodyJson: string,
  annotation: Record<string, unknown>,
  size: number,
): { encoded?: string; overshoot: number } {
  const parsed = parsePlainRecord(bodyJson);
  if (!parsed) return { overshoot: 0 };
  const merged = JSON.stringify({ ...parsed, ...annotation });
  return merged.length <= size
    ? { encoded: merged, overshoot: 0 }
    : { overshoot: merged.length - size };
}

/**
 * Shrink retrieval-annotated tool JSON by trimming the outer body first so `rakazoSavedResult.note`
 * stays intact; collapses to compact id + `read_tool_result` guidance only below full-note size.
 */
export function shortenAnnotatedSavedResult(
  source: string,
  size: number,
  shrinkBody: (bodyJson: string, budget: number) => string,
): string | undefined {
  if (!source.includes('"rakazoSavedResult"')) return undefined;
  const record = parsePlainRecord(source);
  if (!record) return undefined;
  const saved = record.rakazoSavedResult;
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return undefined;
  const savedRecord = saved as { id?: unknown; shortenedBy?: unknown; totalChars?: unknown };
  if (
    typeof savedRecord.id !== "string" ||
    !savedRecord.id ||
    savedRecord.shortenedBy !== "rakazo"
  ) {
    return undefined;
  }
  if (source.length <= size) return source;

  const { contextTruncated: _ct, rakazoSavedResult: _saved, ...rest } = record;
  const fullAnnotation: Record<string, unknown> = {
    contextTruncated: true,
    rakazoSavedResult: saved,
  };
  const compactNote = compactSavedResultNote(savedRecord.id);
  const fullShellLength = JSON.stringify(fullAnnotation).length;

  if (fullShellLength <= size) {
    const restKeys = Object.keys(rest);
    if (restKeys.length === 0) return JSON.stringify(fullAnnotation);
    const bodyBudget = size - fullShellLength;
    if (bodyBudget >= 120) {
      const restText = JSON.stringify(rest);
      let shrunkBodyText = shrinkBody(restText, bodyBudget);
      let merged = mergeCompactJsonBody(shrunkBodyText, fullAnnotation, size);
      if (merged.encoded) return merged.encoded;
      if (merged.overshoot > 0 && bodyBudget - merged.overshoot >= 120) {
        shrunkBodyText = shrinkBody(restText, Math.max(120, bodyBudget - merged.overshoot - 8));
        merged = mergeCompactJsonBody(shrunkBodyText, fullAnnotation, size);
        if (merged.encoded) return merged.encoded;
      }
      const previewText =
        typeof rest.preview === "string" && restKeys.length === 1 ? rest.preview : shrunkBodyText;
      const withPreview = fitsJsonPreviewBudget(fullAnnotation, previewText, size);
      if (withPreview) return withPreview;
    }
    return JSON.stringify(fullAnnotation);
  }

  const compactAnnotation = JSON.stringify({
    contextTruncated: true,
    rakazoSavedResult: {
      id: savedRecord.id,
      shortenedBy: "rakazo",
      ...(typeof savedRecord.totalChars === "number" ? { totalChars: savedRecord.totalChars } : {}),
      note: compactNote,
    },
  });
  if (compactAnnotation.length <= size) return compactAnnotation;
  return compactNote;
}
