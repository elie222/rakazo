type Speaker = "agent" | "party";

interface Line {
  speaker: Speaker;
  words: { text: string; at: number }[];
  relayed: boolean;
  /** The other side has spoken since, so a short pause is enough to finish this line. */
  yielded: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** How long a silent speaker may still be in the middle of a line. People pause to think. */
const IDLE_MS = { agent: 1_200, party: 3_000 };
/** Transcription trails the audio, so late words still belong to a line the other side answered. */
const YIELDED_MS = 500;
/** An interrupted model is quiet for at least this long before it starts over. */
const START_OVER_MS = 1_000;
/** The model can begin its answer this long before the caller's words are transcribed. */
const EARLY_ANSWER_MS = 600;
/** The first words of a result can be dated this long before the model is said to have read it. */
const EARLY_RESULT_MS = 400;
const SENTENCE_START = /^\s+\p{Lu}/u;
/** Delivery cues such as "[chuckle]" that the model writes between its words. */
const CUES = /\s*\[[\p{Ll} ]+\]/gu;

/**
 * Cuts GPT Live's two continuous transcripts into finished lines. The API sends only text
 * fragments, with no event that ends a turn.
 */
export class LiveTranscript {
  /** In the order they were said; at most one per speaker. */
  private lines: Line[] = [];
  private relaying = false;

  constructor(private readonly emit: (speaker: Speaker, text: string, relayed: boolean) => void) {}

  /** `at` is the fragment's place on the session's clock. */
  add(speaker: Speaker, text: string, at: number): void {
    if (speaker === "agent" && startsOver(this.open(speaker), text, at)) this.finish(speaker);
    const line = this.open(speaker) ?? this.begin(speaker, at);
    line.words.push({ text, at });
    this.arm(line);
  }

  /** The model is audible, so its line goes on even while no words arrive, as in long numbers. */
  agentAudible(): void {
    const line = this.open("agent");
    if (line) this.arm(line);
  }

  /**
   * The model read a handed-over result at this moment: what it says from here on is that
   * result. Its first words can arrive, and even be dated, just before this moment.
   */
  relayFrom(at: number): void {
    const line = this.open("agent");
    const early = line?.words.findLast(
      (word) => word.at < at && word.at >= at - EARLY_RESULT_MS && SENTENCE_START.test(word.text),
    );
    const from = early?.at ?? at;
    const words = line?.words.filter((word) => word.at >= from) ?? [];
    if (line) line.words = line.words.filter((word) => word.at < from);
    this.finish("agent");
    this.relaying = true;
    for (const word of words) this.add("agent", word.text, word.at);
  }

  /** Finishes the speaker's open line, after any line that began before it. */
  finish(speaker: Speaker): void {
    const index = this.lines.findIndex((line) => line.speaker === speaker);
    if (index >= 0) this.emitFirst(index + 1);
  }

  finishAll(): void {
    this.emitFirst(this.lines.length);
  }

  private open(speaker: Speaker): Line | undefined {
    return this.lines.find((line) => line.speaker === speaker);
  }

  private begin(speaker: Speaker, at: number): Line {
    for (const other of this.lines) {
      other.yielded = true;
      this.arm(other);
    }
    if (speaker === "party") this.relaying = false;
    const relayed = speaker === "agent" && this.relaying;
    const line: Line = { speaker, words: [], relayed, yielded: false };
    const answered =
      speaker === "party" && at - (this.lines[0]?.words[0]?.at ?? 0) < EARLY_ANSWER_MS;
    if (answered) this.lines.unshift(line);
    else this.lines.push(line);
    return line;
  }

  private arm(line: Line): void {
    clearTimeout(line.timer);
    line.timer = setTimeout(
      () => this.finish(line.speaker),
      line.yielded ? YIELDED_MS : IDLE_MS[line.speaker],
    );
  }

  private emitFirst(count: number): void {
    for (const line of this.lines.splice(0, count)) {
      clearTimeout(line.timer);
      const text = line.words
        .map((word) => word.text)
        .join("")
        .replace(CUES, "")
        .trim();
      // Background noise is transcribed as lone punctuation.
      if (/[\p{L}\p{N}]/u.test(text)) this.emit(line.speaker, text, line.relayed);
    }
  }
}

/** Whether the model, after a pause, begins another sentence instead of going on with its line. */
function startsOver(line: Line | undefined, text: string, at: number): boolean {
  const last = line?.words.at(-1);
  return last !== undefined && at - last.at >= START_OVER_MS && SENTENCE_START.test(text);
}
