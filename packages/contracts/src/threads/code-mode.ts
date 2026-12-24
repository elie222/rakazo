import { z } from "zod";

export const CodeModeActivity = z.object({
  source: z.string().nullable(),
  replay: z.boolean(),
  durationMs: z.number(),
  inputBytes: z.number(),
  outputBytes: z.number(),
  outcome: z.string(),
  calls: z.array(z.object({ name: z.string(), status: z.string() })),
});
export type CodeModeActivity = z.infer<typeof CodeModeActivity>;
