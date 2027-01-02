/**
 * Lead-ins and tails that may wrap a closing phrase without changing what it means.
 * Phrases are written without accents, which `isFarewell` strips before matching. That turns the
 * Cyrillic "й", "ё" and "ї" into "и", "е" and "і".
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
  "ну",
  "все",
  "ладно",
  "спасибо",
  "пожалуиста",
  "дякую",
  "будь ласка",
];

/** Said to whoever holds the call, while the other closing phrases can be meant for anyone nearby. */
const HANG_UP_REQUESTS = [
  "end the call",
  "end call",
  "hang up",
  "you can hang up",
  "you can end the call",
  "termina la llamada",
  "corta la llamada",
  "cuelga",
  "rozlacz",
  "rozlacz sie",
  "rozlacze",
  "rozlacze sie",
  "rozlaczam sie",
  "rozlaczmy sie",
  "rozlacz mnie",
  "mozesz sie rozlaczyc",
  "mozesz sie juz rozlaczyc",
  "mozesz konczyc",
  "mozesz juz konczyc",
  "zakoncz rozmowe",
  "zakoncz polaczenie",
  "положи трубку",
  "клади трубку",
  "можешь положить трубку",
  "заверши звонок",
  "завершаи звонок",
  "заверши разговор",
  "закончи разговор",
  "отключись",
  "отключаися",
  "поклади слухавку",
  "клади слухавку",
  "можеш покласти слухавку",
  "заверши дзвінок",
  "закінчи дзвінок",
  "заверши розмову",
  "закінчи розмову",
  "відключись",
  "відключаися",
];

const CLOSING = [
  ...HANG_UP_REQUESTS,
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
  "konczmy",
  "skonczmy na tym",
  "koncze",
  "konczymy",
  "пока",
  "до свидания",
  "до встречи",
  "до связи",
  "до завтра",
  "всего доброго",
  "спокоинои ночи",
  "на сегодня все",
  "на этом все",
  "поки",
  "буваи",
  "па па",
  "до побачення",
  "до зустрічі",
  "до зв'язку",
  "на все добре",
  "на добраніч",
  "на сьогодні все",
  "на цьому все",
];

const filler = FILLER.join("|");
const closing = CLOSING.join("|");
const and = "(?:(?:and|y|i|и|і) )?";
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
const HANG_UP_REQUEST = new RegExp(`(?:^| )(?:${HANG_UP_REQUESTS.join("|")})(?: |$)`);
const MAX_WORDS = 8;

/** True when the whole utterance is the caller saying goodbye, not a sentence mentioning one. */
export function isFarewell(text: string): boolean {
  return isWholly(FAREWELL, text);
}

/** True when a farewell asks in so many words to end the call. */
export function asksToHangUp(text: string): boolean {
  return isFarewell(text) && HANG_UP_REQUEST.test(plainWords(text));
}

/** True when a live model only says goodbye or that it is ending the call, which it cannot do. */
export function announcesHangUp(text: string): boolean {
  return isWholly(HANGING_UP, text);
}

function isWholly(pattern: RegExp, text: string): boolean {
  // "¿Eso es todo?" asks whether the call is over.
  if (/[?¿]/.test(text)) return false;
  const words = plainWords(text);
  return words !== "" && words.split(" ").length <= MAX_WORDS && pattern.test(words);
}

function plainWords(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replaceAll("ł", "l")
    .replace(/[‘’]/g, "'")
    .replace(/[^a-z0-9а-яіє']+/g, " ")
    .trim();
}
