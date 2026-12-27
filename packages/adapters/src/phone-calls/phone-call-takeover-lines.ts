import type { PhoneSpokenLine } from "@rakazo/adapter-kit";

/** What the phone network says itself during a takeover, in the languages it can say it in. */
const LINES = {
  en: {
    tag: "en-US",
    hold: "Please hold while I connect you with the person this call is for.",
    back: "They could not join the call. The assistant is back on the line. Please go ahead.",
    join: "Your assistant has a phone call for you to join. Press 1 to join.",
  },
  es: {
    tag: "es-MX",
    hold: "Espere un momento, por favor. Le comunico con la persona en cuyo nombre llamo.",
    back: "La persona no pudo unirse a la llamada. El asistente está de nuevo en la línea. Adelante, por favor.",
    join: "Su asistente tiene una llamada telefónica para usted. Presione 1 para unirse.",
  },
  fr: {
    tag: "fr-CA",
    hold: "Veuillez patienter pendant que je vous mets en communication avec la personne pour qui j'appelle.",
    back: "La personne n'a pas pu se joindre à l'appel. L'assistant est de retour en ligne. Allez-y, je vous en prie.",
    join: "Votre assistant a un appel téléphonique pour vous. Appuyez sur 1 pour vous joindre à l'appel.",
  },
} as const;

/** `language` is a language tag, or a name as a call stores it, such as "Spanish" or "español". */
export function takeoverLine(
  line: "hold" | "back" | "join",
  language: string | null,
): PhoneSpokenLine {
  const wanted = language?.toLowerCase() ?? "";
  const known = (["es", "fr"] as const).find((code) => {
    const names = ["en", code].flatMap((locale) => {
      const display = new Intl.DisplayNames([locale], { type: "language" });
      return [display.of(code), display.of(LINES[code].tag)];
    });
    return wanted.split("-")[0] === code || names.some((name) => name?.toLowerCase() === wanted);
  });
  const { tag, [line]: text } = LINES[known ?? "en"];
  return { text, language: tag };
}
