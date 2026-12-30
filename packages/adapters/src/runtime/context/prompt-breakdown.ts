export interface PromptSectionInput {
  name: string;
  text: string;
}

export interface PromptSectionMeasurement {
  name: string;
  chars: number;
  estimatedTokens: number;
  /** Fraction of total estimated tokens in `[0, 1]`. */
  share: number;
}

export interface PromptBreakdown {
  totalChars: number;
  totalEstimatedTokens: number;
  /** Sections sorted largest-first by estimated token count. */
  sections: PromptSectionMeasurement[];
}

/**
 * Lightweight token estimate (4 chars per token) for prompt-size diagnostics.
 */
export function estimatePromptTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Measure per-section character and estimated token counts, sorted largest-first,
 * so operators can identify which prompt sections dominate local-model prefill cost.
 */
export function measurePromptSections(sections: readonly PromptSectionInput[]): PromptBreakdown {
  const raw = sections
    .filter((section) => section.text.length > 0)
    .map((section) => ({
      name: section.name.trim() || "unnamed",
      chars: section.text.length,
      estimatedTokens: estimatePromptTokens(section.text),
    }));

  const totalChars = raw.reduce((sum, entry) => sum + entry.chars, 0);
  const totalEstimatedTokens = raw.reduce((sum, entry) => sum + entry.estimatedTokens, 0);

  const measured: PromptSectionMeasurement[] = raw
    .map((entry) => ({
      ...entry,
      share: totalEstimatedTokens > 0 ? entry.estimatedTokens / totalEstimatedTokens : 0,
    }))
    .sort((a, b) => b.estimatedTokens - a.estimatedTokens || a.name.localeCompare(b.name));

  return {
    totalChars,
    totalEstimatedTokens,
    sections: measured,
  };
}

/**
 * Format a measured prompt breakdown into compact lines suitable for logs or debug views.
 */
export function formatPromptBreakdown(breakdown: PromptBreakdown): string {
  const lines = [
    `Prompt breakdown (~${breakdown.totalEstimatedTokens} tokens, ${breakdown.totalChars} chars):`,
  ];
  for (const section of breakdown.sections) {
    const pct = (section.share * 100).toFixed(1);
    lines.push(`- ${section.name}: ~${section.estimatedTokens} tokens (${pct}%)`);
  }
  return lines.join("\n");
}
