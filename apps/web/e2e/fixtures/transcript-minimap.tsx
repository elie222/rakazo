import { I18nProvider } from "@lingui/react";
import type { ProductEvent } from "@rakazo/contracts";
import { createRoot } from "react-dom/client";
import { bootstrapI18n, i18n } from "../../src/lib/locale/i18n";
import "../../src/styles.css";
import { FixtureTranscript, reduceThreadEvents } from "./thread-fixture";

const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "light" ? "light" : "dark";
document.documentElement.dataset.theme = theme;
document.documentElement.style.colorScheme = theme;

const turns: ReadonlyArray<{ prompt: string; reply: string }> = [
  {
    prompt: "Outline a five-day autumn itinerary for Kyoto and Nara",
    reply:
      "Here is a balanced five-day route pairing early morning temple visits with quieter afternoon neighborhoods.\n\n- **Day 1:** Higashiyama walk from Kiyomizu-dera down to Yasaka Shrine.\n- **Day 2:** Arashiyama bamboo grove at sunrise, Tenryu-ji garden, and a river walk.\n- **Day 3:** Day trip to Nara Park, Todai-ji, and Kasuga Taisha lantern paths.",
  },
  {
    prompt: "Compare JR Pass against using a standard IC card for this route",
    reply:
      "For a Kansai-only itinerary covering Kyoto, Nara, and Osaka, a national JR Pass costs substantially more than point-to-point fares.\n\nUse an IC card (Suica, Pasmo, or ICOCA) across JR West, Hankyu, Keihan, and city buses. Total local transit for five days usually lands between ¥4,500 and ¥6,500.",
  },
  {
    prompt: "Recommend three specialty coffee shops near Kawaramachi",
    reply:
      "Three calm roasters within walking distance of Kawaramachi:\n\n1. **Weekenders Coffee Tominokoji**: standing pour-over courtyard tucked behind a parking lot.\n2. **Kurasu Kyoto Stand**: light-roast seasonal filter menu near Kyoto Station and Ebisugawa.\n3. **Style Coffee**: small counter focused on washed single-origin beans.",
  },
  {
    prompt: "What reservations need to be booked more than two weeks ahead?",
    reply:
      "Book these early in autumn foliage season:\n\n- Saiho-ji (Moss Temple) entry slot via their online booking window.\n- Shinkansen oversized-luggage seats if carrying suitcases above 160 cm.\n- Any kaiseki or counter omakase dinner on Friday or Saturday evenings.",
  },
  {
    prompt: "Draft a compact packing checklist for cool November weather",
    reply:
      "November averages 8°C to 16°C with crisp mornings:\n\n- Packable light down vest or shell jacket.\n- Slip-on walking shoes for frequent temple shoe removal.\n- Compact folding umbrella, power bank, and small coin pouch.",
  },
  {
    prompt: "Estimate a realistic daily budget for mid-range meals and entry fees",
    reply:
      "A comfortable mid-range daily estimate per person:\n\n- Breakfast and coffee: ¥1,500\n- Lunch (soba, ramen, or set meal): ¥1,800\n- Temple admissions (3–4 sites): ¥2,200\n- Dinner (izakaya or neighborhood bistro): ¥4,500",
  },
  {
    prompt: "Suggest a rain-day backup plan if Thursday is heavy rain",
    reply:
      "Shift outdoor gardens to covered arcades and museums:\n\n- **Kyoto National Museum** or **Kyocera Museum of Art** in Okazaki.\n- **Nishiki Market** and **Teramachi Shopping Arcade** for covered strolling.\n- Afternoon tea house visit in Uji or a ceramics workshop near Gojo.",
  },
  {
    prompt: "Turn the final schedule into a quick morning-to-evening summary",
    reply:
      "Morning blocks focus on outdoor landmarks before 9:00 AM, midday stays near covered markets and coffee stops, and evenings group dinner within one neighborhood to cut transit back-and-forth.",
  },
];

const events: Partial<ProductEvent>[] = turns.flatMap((turn, index) => [
  {
    type: "thread.message.created",
    payload: {
      messageId: `user-${index + 1}`,
      role: "user",
      blocks: [{ kind: "text", text: turn.prompt }],
    },
  },
  {
    type: "thread.message.created",
    payload: {
      messageId: `bot-${index + 1}`,
      role: "bot",
      blocks: [{ kind: "text", text: turn.reply }],
    },
  },
]);

const snapshot = reduceThreadEvents(events);

void bootstrapI18n("en").then(() => {
  createRoot(document.getElementById("root")!).render(
    <I18nProvider i18n={i18n}>
      <FixtureTranscript
        messages={snapshot.messages}
        running={false}
        showToolActivity={false}
        group={false}
      />
    </I18nProvider>,
  );
});
