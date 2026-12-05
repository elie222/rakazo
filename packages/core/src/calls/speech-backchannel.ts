const BACKCHANNELS = new Set([
  "对",
  "对对",
  "好",
  "好的",
  "好吧",
  "是的",
  "是啊",
  "對",
  "はい",
  "うん",
  "ええ",
  "ああ",
  "なるほど",
  "そうですね",
  "そうですか",
  "ครับ",
  "ค่ะ",
  "ใช่",
  "โอเค",
  "uh",
  "um",
  "mm",
  "hmm",
  "yeah",
  "okay",
  "ok",
]);

export function normalizeBargeInText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function isSpeechBackchannel(normalized: string): boolean {
  const compact = normalized.replace(/ /g, "");
  return BACKCHANNELS.has(compact) || /^[嗯啊哦噢呃唔欸]+$/u.test(compact);
}
