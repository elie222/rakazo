/** Instruction sent to Gemini when transcribing an uploaded audio clip. */
export function googleTranscribePrompt(language?: string): string {
  return language
    ? `Transcribe the audio verbatim in ${language}. Return only the transcript.`
    : "Transcribe the audio verbatim. Return only the transcript.";
}
