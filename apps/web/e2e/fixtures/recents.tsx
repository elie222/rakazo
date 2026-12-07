import { I18nProvider } from "@lingui/react";
import type { Bot, Group } from "@rakazo/contracts";
import { addDays, isoDay, shippedRandom } from "@rakazo/core";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { bootstrapI18n, i18n } from "../../src/lib/locale/i18n";
import type { RecentsView } from "../../src/lib/preferences/recents-view";
import { isRecentsView } from "../../src/lib/preferences/recents-view";
import type { ResolvedAppearance } from "../../src/lib/preferences/ui-appearance";
import { applyResolvedAppearance } from "../../src/lib/preferences/ui-appearance";
import type { ChatDay, RecentsChat } from "../../src/pages/shell/recents/recents-data";
import { recentsChats } from "../../src/pages/shell/recents/recents-data";
import { RecentsDialog } from "../../src/pages/shell/recents/recents-dialog";
import "../../src/styles.css";

// Recents over sample chats and a year of sample activity, with no server. ?view=list|week|month|year
// picks the view, ?theme=light|dark the appearance (the system's by default). The clock is fixed so
// shots are stable.

const params = new URLSearchParams(location.search);
const themeParam = params.get("theme");
const theme: ResolvedAppearance =
  themeParam === "light" || themeParam === "dark"
    ? themeParam
    : matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";
const NOW = new Date(2026, 11, 7, 16, 12);
const viewParam = params.get("view");
const initialView: RecentsView = isRecentsView(viewParam) ? viewParam : "month";

function bot(id: string, name: string, color: string, weight: number): Bot & { weight: number } {
  return {
    id,
    spaceId: "space-demo",
    name,
    title: "",
    description: "",
    instructions: "",
    color,
    notifyOnFinish: true,
    pinned: false,
    sectionId: null,
    archivedAt: null,
    unread: false,
    parentBotId: null,
    memoryScope: null,
    threadId: `thread-${id}`,
    preview: "",
    status: "idle",
    computerMode: "team",
    updatedAt: NOW.toISOString(),
    createdAt: "2026-01-01T09:00:00.000Z",
    voiceId: null,
    autoSpeak: false,
    replyMode: "chat",
    modelProvider: "openai",
    modelId: "gpt-4.1",
    thinkingLevel: null,
    teamChatAmbientEnabled: false,
    teamChatRules: "",
    webhookConfigured: false,
    spawnKey: null,
    runErrorId: null,
    fleetManagement: true,
    disabledBuiltinTools: [],
    weight,
  };
}

const bots = [
  bot("chief", "Chief", "violet", 0.55),
  bot("trips", "Trip planner", "cyan", 0.16),
  bot("writer", "Writer", "orange", 0.24),
  bot("research", "Research", "blue", 0.2),
  bot("coach", "Fitness coach", "green", 0.18),
  bot("recipes", "Recipes", "yellow", 0.1),
  bot("money", "Finance", "brown", 0.08),
  bot("spanish", "Spanish tutor", "red", 0.12),
  bot("code", "Code review", "magenta", 0.14),
];

function group(id: string, name: string, memberIds: string[], weight: number) {
  const members = memberIds.map((botId) => {
    const member = bots.find((candidate) => candidate.id === botId)!;
    return { botId, name: member.name, color: member.color };
  });
  const value: Group & { weight: number } = {
    id,
    spaceId: "space-demo",
    name,
    pinned: false,
    sectionId: null,
    archivedAt: null,
    members,
    threadId: `thread-${id}`,
    preview: "",
    unread: false,
    updatedAt: NOW.toISOString(),
    createdAt: "2026-01-01T09:00:00.000Z",
    weight,
  };
  return value;
}

const groups = [
  group("launch", "Launch team", ["chief", "writer", "research"], 0.14),
  group("home", "Home", ["recipes", "money"], 0.06),
];

// A year of use: busier on weekdays, quieter in August, a little busier lately.
function sampleActivity(): ChatDay[] {
  const random = shippedRandom(7);
  const today = isoDay(NOW);
  const entries: ChatDay[] = [];
  for (let day = "2026-01-01"; day <= today; day = addDays(day, 1)) {
    const date = new Date(`${day}T12:00:00`);
    const weekday = date.getDay();
    const weekend = weekday === 0 || weekday === 6;
    const season = date.getMonth() === 7 ? 0.55 : date.getMonth() >= 9 ? 1.2 : 1;
    for (const chat of [
      ...bots.map((b) => ({ kind: "bot" as const, chat: b })),
      ...groups.map((g) => ({ kind: "group" as const, chat: g })),
    ]) {
      const chance = chat.chat.weight * season * (weekend ? 0.5 : 1);
      if (random() > chance) continue;
      const minutes = 8 * 60 + Math.floor(random() * 15 * 60);
      const at = new Date(`${day}T00:00:00`);
      at.setMinutes(minutes);
      if (day === today && at > NOW)
        at.setTime(NOW.getTime() - Math.floor(random() * 5) * 3_600_000);
      entries.push({
        day,
        kind: chat.kind,
        id: chat.chat.id,
        messages: 1 + Math.floor(random() * 9),
        lastAt: at.toISOString(),
      });
    }
  }
  return entries;
}

const activity = sampleActivity();
// Each chat's roster time is its latest activity, as the server keeps it.
for (const chat of [...bots, ...groups]) {
  const latest = activity
    .filter((entry) => entry.id === chat.id)
    // biome-ignore lint/complexity/useMathMinMax: ISO times compare as strings; Math.max would give NaN.
    .reduce((latest, entry) => (entry.lastAt > latest ? entry.lastAt : latest), "");
  if (latest) chat.updatedAt = latest;
}

const chats: RecentsChat[] = recentsChats(bots, groups);

function RecentsFixture() {
  const [view, setView] = useState<RecentsView>(initialView);
  const [opened, setOpened] = useState(0);
  return (
    <main className="h-dvh bg-background text-foreground">
      <RecentsDialog
        key={opened}
        chats={chats}
        activity={activity}
        view={view}
        onViewChange={(next) => {
          setView(next);
          const url = new URL(location.href);
          url.searchParams.set("view", next);
          history.replaceState(null, "", url);
        }}
        // A sample has no chat to open, so a pick or close starts Recents again.
        onOpenChat={() => setOpened((count) => count + 1)}
        onClose={() => setOpened((count) => count + 1)}
        now={NOW}
      />
    </main>
  );
}

applyResolvedAppearance(theme);
await bootstrapI18n();
createRoot(document.getElementById("root")!).render(
  <I18nProvider i18n={i18n}>
    <RecentsFixture />
  </I18nProvider>,
);
