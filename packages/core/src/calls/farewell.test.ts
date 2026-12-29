import { describe, expect, it } from "vitest";
import { announcesHangUp, asksToHangUp, isFarewell } from "./farewell.js";

describe("isFarewell", () => {
  it.each([
    "That's all",
    "ok thanks, bye!",
    "Goodbye",
    "that'll be all for now",
    "hang up",
    "End the call.",
    "alright, I'm done, thanks",
    "Chao",
    "ok gracias, adiós!",
    "Eso es todo por hoy",
    "bueno, nos vemos",
    "¡Hasta mañana!",
    "listo, eso sería todo, muchas gracias",
    "termina la llamada",
    "Do widzenia!",
    "Dobra, dzięki, to wszystko na dziś.",
    "Ok, na razie",
    "Rozłącz się",
    "Zakończ rozmowę.",
    "To wszystko, kończymy.",
    "Skończmy na tym.",
    "Rozłączę.",
    "Dobra, rozłącz się proszę.",
    "Dzięki, to na tyle, możesz kończyć.",
    "Okay, you can hang up, bye.",
    "i rozłącz się",
    "Dzięki i do widzenia.",
    "and hang up, please",
    "Thanks and goodbye!",
    "y cuelga",
    "Gracias y adiós.",
    "Всё, пока.",
    "Ну ладно, пока-пока",
    "Спасибо и до свидания!",
    "Спокойной ночи",
    "На сегодня всё, спасибо.",
    "Дякую, до побачення",
    "До зв’язку",
    "Бувай",
  ])("hears %j as the end of the call", (text) => {
    expect(isFarewell(text)).toBe(true);
  });

  it.each([
    "bye the way, can you check the deploy",
    "that's all wrong, redo it",
    "tell me about goodbye songs",
    "I'm done with the draft, what's next",
    "",
    "before we wrap up that's all I had on the deploy today",
    "dile adiós al cliente",
    "eso es todo lo que sé del deploy",
    "chao no, espera, revisa los logs",
    "¿Eso es todo?",
    "¿Nada más?",
    "That's all?",
    "to wszystko źle, popraw to",
    "powiedz Ani do widzenia",
    "zakończ rozmowę z klientem mailem",
    "możesz kończyć ten raport",
    "nie rozłączaj się jeszcze",
    "i nie rozłączaj się",
    "rozłącz się i",
    "i rozłącz się z klientem",
    "zadzwoń do Ani i rozłącz się",
    "i dzięki",
    "call her and hang up",
    "dile adiós y cuelga",
    "To wszystko?",
    "dobra, na dziś wystarczy maili, a co jutro",
    "dzięki",
    "Всё.",
    "Пока не надо.",
    "Пока хорошо.",
    "Скажи Ане пока",
    "папа",
    "На сегодня всё?",
    "не клади трубку",
    "заверши звонок с клиентом",
    "Поки що ні",
  ])("keeps the call going for %j", (text) => {
    expect(isFarewell(text)).toBe(false);
  });
});

it("rejects an opening question mark alone or before a farewell", () => {
  expect(isFarewell("¿")).toBe(false);
  expect(isFarewell("¿adiós")).toBe(false);
});

it("tells a request to hang up from a goodbye that can be meant for anyone", () => {
  for (const text of [
    "Okay, you can hang up, bye.",
    "Rozłącz się",
    "y cuelga",
    "Завершай звонок",
    "Поклади слухавку",
  ]) {
    expect(asksToHangUp(text)).toBe(true);
  }
  for (const text of [
    "Bye!",
    "Пока!",
    "To wszystko, na razie.",
    "call her and hang up",
    "Hang up?",
  ]) {
    expect(asksToHangUp(text)).toBe(false);
  }
});

describe("announcesHangUp", () => {
  it.each([
    "Jasne, rozłączam się.",
    "Jasne, kończę połączenie.",
    "Dobrze, kończę rozmowę. Do usłyszenia!",
    "Sure, hanging up. Goodbye!",
    "Claro, cuelgo.",
    "Jasne, kończę.",
    "Jasne, do usłyszenia.",
  ])("hears %j as the bot ending the call", (text) => {
    expect(announcesHangUp(text)).toBe(true);
  });

  it.each([
    "Już kończę.",
    "To wszystko.",
    "Mam się rozłączyć?",
    "Kończę rozmowę z klientem i zaraz wrócę z wynikiem.",
  ])("does not for %j", (text) => {
    expect(announcesHangUp(text)).toBe(false);
  });
});
