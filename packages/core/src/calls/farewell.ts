/**
 * Lead-ins and tails that may wrap a closing phrase without changing what it means.
 * Spanish and Polish are written without accents, which `isFarewell` strips before matching.
 */
const FILLER = [
  "thank you",
  "for today",
  "for now",
  "alright",
  "perfect",
  "thanks",
  "great",
  "okay",
  "cool",
  "bye",
  "ok",
  "muchas gracias",
  "gracias",
  "por hoy",
  "por ahora",
  "perfecto",
  "genial",
  "listo",
  "bueno",
  "dale",
  "dzieki",
  "dziekuje",
  "dobra",
  "dobrze",
  "super",
  "swietnie",
  "na dzis",
  "na dzisiaj",
  "na razie",
  "no to",
  "prosze",
  "please",
  "to",
];

const CLOSING = [
  "that'll be all",
  "that will be all",
  "that's all for now",
  "that's everything",
  "that's all",
  "that's it",
  "talk to you later",
  "catch you later",
  "talk later",
  "goodbye",
  "good bye",
  "see you",
  "see ya",
  "end the call",
  "end call",
  "hang up",
  "you can hang up",
  "you can end the call",
  "i'm done",
  "we're done",
  "nothing else",
  "bye",
  "eso es todo",
  "eso seria todo",
  "eso era todo",
  "es todo",
  "nada mas",
  "hasta luego",
  "hasta pronto",
  "hasta manana",
  "nos vemos",
  "hablamos luego",
  "adios",
  "chao",
  "chau",
  "termina la llamada",
  "corta la llamada",
  "cuelga",
  "ya termine",
  "ya terminamos",
  "to wszystko",
  "to bedzie wszystko",
  "do widzenia",
  "do uslyszenia",
  "do zobaczenia",
  "do jutra",
  "na razie",
  "pa pa",
  "papa",
  "pa",
  "czesc pa",
  "to na tyle",
  "rozlacz",
  "rozlacz sie",
  "rozlacze",
  "rozlacze sie",
  "rozlaczam sie",
  "rozlaczmy sie",
  "rozlacz mnie",
  "konczmy",
  "skonczmy na tym",
  "mozesz sie rozlaczyc",
  "mozesz sie juz rozlaczyc",
  "mozesz konczyc",
  "mozesz juz konczyc",
  "zakoncz rozmowe",
  "zakoncz polaczenie",
  "koncze",
  "konczymy",
];

const filler = FILLER.join("|");
const closing = CLOSING.join("|");
const and = "(?:(?:and|y|i) )?";
// Whole-utterance only: closing phrases alone, give or take filler on either side.
const FAREWELL = new RegExp(
  `^(?:${and}(?:${filler}) )*${and}(?:${closing})(?: ${and}(?:${filler}|${closing}))*$`,
);

const ASSENT = [
  "sure",
  "of course",
  "all right",
  "claro",
  "vale",
  "jasne",
  "oczywiscie",
  "rozumiem",
];
const ENDING = [
  "i'm hanging up",
  "i'll hang up",
  "hanging up",
  "i'm ending the call",
  "i'll end the call",
  "ending the call",
  "cuelgo",
  "voy a colgar",
  "termino la llamada",
  "rozlaczam",
  "rozlaczam sie",
  "juz sie rozlaczam",
  "koncze rozmowe",
  "koncze polaczenie",
  "koncze te rozmowe",
  "koncze",
  "goodbye",
  "good bye",
  "talk to you later",
  "hasta luego",
  "adios",
  "do uslyszenia",
  "do widzenia",
];
const around = [...FILLER, ...ASSENT, ...CLOSING].join("|");
const HANGING_UP = new RegExp(`^(?:(?:${around}) )*(?:${ENDING.join("|")})(?: (?:${around}))*$`);
const MAX_WORDS = 8;

/** True when the whole utterance is the caller saying goodbye, not a sentence mentioning one. */
export function isFarewell(text: string): boolean {
  return isWholly(FAREWELL, text);
}

/** True when a live model only says goodbye or that it is ending the call, which it cannot do. */
export function announcesHangUp(text: string): boolean {
  return isWholly(HANGING_UP, text);
}

function isWholly(pattern: RegExp, text: string): boolean {
  // "¿Eso es todo?" asks whether the call is over.
  if (/[?¿]/.test(text)) return false;
  const words = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replaceAll("ł", "l")
    .replace(/[‘’]/g, "'")
    .replace(/[^a-z0-9'\s]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length || words.length > MAX_WORDS) return false;
  return pattern.test(words.join(" "));
}
