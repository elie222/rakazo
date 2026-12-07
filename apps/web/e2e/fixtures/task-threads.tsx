import { I18nProvider } from "@lingui/react";
import type { Bot, Group, ThreadMessage } from "@rakazo/contracts";
import { foldPeerReplies } from "@rakazo/core";
import { ToggleGroup, ToggleGroupItem } from "@rakazo/ui-web";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRef, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { bootstrapI18n, i18n } from "../../src/lib/locale/i18n";
import type { ResolvedAppearance } from "../../src/lib/preferences/ui-appearance";
import { applyResolvedAppearance } from "../../src/lib/preferences/ui-appearance";
import { queryClient } from "../../src/lib/query/query";
import { rpc } from "../../src/lib/query/rpc";
import { ChatColumn } from "../../src/pages/shell/chat/chat-column";
import { ChatHeader } from "../../src/pages/shell/chat/chat-header";
import type { TaskBot } from "../../src/pages/shell/chat/tasks/task-model";
import {
  chatTaskLayout,
  collectTaskThreads,
  needsYouCount,
  TaskThreadsContext,
  taskThreadReplyIds,
  useResolvedTasks,
} from "../../src/pages/shell/chat/tasks/task-model";
import { TaskThreadsPanel } from "../../src/pages/shell/chat/tasks/task-threads-panel";
import { Transcript } from "../../src/pages/shell/chat/transcript";
import { Composer } from "../../src/pages/shell/composer/composer";
import type { Panel } from "../../src/pages/shell/right-panel-state";
import { ShellSidePanel } from "../../src/pages/shell/side-panel";
import "../../src/styles.css";

// The real chat column, header, transcript, composer and side panel over sample messages, with
// background helpers shown as task threads. ?panel=tasks opens the panel, &task=<agent id> a task,
// &theme=light|dark picks the appearance (the system's by default).

const params = new URLSearchParams(location.search);
// Without ?theme the page follows the system, so a static copy matches the viewer's setting.
const themeParam = params.get("theme");
const theme: ResolvedAppearance =
  themeParam === "light" || themeParam === "dark"
    ? themeParam
    : matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";

// Nothing here talks to a server: every list the panels ask for comes back empty.
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.includes("/rpc/")) {
    const path = new URL(url, location.origin).pathname.replace(/^\/rpc\//, "");
    return new Response(JSON.stringify({ json: path === "me" ? null : [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  return realFetch(input, init);
};

const bot: Bot = {
  id: "bot-1",
  spaceId: "space-demo",
  name: "Chief",
  title: "Runs errands and plans",
  description: "",
  instructions: "",
  color: "blue",
  notifyOnFinish: true,
  pinned: false,
  sectionId: null,
  archivedAt: null,
  unread: false,
  parentBotId: null,
  memoryScope: null,
  threadId: "thread-1",
  preview: "",
  status: "working",
  computerMode: "team",
  updatedAt: "2027-03-02T09:00:00.000Z",
  createdAt: "2027-03-01T09:00:00.000Z",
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
};

// ?chat=group shows a group chat with two bots, Chief and Scout, and a third that has left.
// Without the param, the sample switch's last choice for this tab decides.
const sampleKey = "rakazo:task-threads-sample";
function savedSample(): string | null {
  try {
    return sessionStorage.getItem(sampleKey);
  } catch {
    return null;
  }
}
const inGroupChat = params.has("chat") ? params.get("chat") === "group" : savedSample() === "group";
const scout: Bot = { ...bot, id: "bot-2", name: "Scout", color: "green", threadId: "thread-2" };
const atlas: Bot = { ...bot, id: "bot-3", name: "Atlas", color: "orange", threadId: "thread-3" };
const group: Group = {
  id: "group-1",
  spaceId: "space-demo",
  name: "Lisbon trip",
  pinned: false,
  sectionId: null,
  archivedAt: null,
  members: [bot, scout].map((member) => ({
    botId: member.id,
    name: member.name,
    color: member.color,
  })),
  threadId: "thread-g",
  preview: "",
  unread: false,
  updatedAt: "2027-03-02T09:00:00.000Z",
  createdAt: "2027-03-01T09:00:00.000Z",
};

let seq = 0;
// Times count back from when the page opens, so the sample reads as today's chat.
const opened = Date.now();
function message(
  role: ThreadMessage["role"],
  blocks: ThreadMessage["blocks"],
  minutesAgo: number,
  options: { replyTo?: string; from?: Bot; runId?: string } = {},
): ThreadMessage {
  seq += 1;
  return {
    id: `msg-${seq}`,
    threadId: inGroupChat ? group.threadId : "thread-1",
    seq,
    role,
    blocks,
    botId: role === "bot" ? (options.from ?? bot).id : undefined,
    ...(options.replyTo ? { replyToMessageId: options.replyTo } : {}),
    ...(options.runId ? { runId: options.runId } : {}),
    createdAt: new Date(opened - minutesAgo * 60_000).toISOString(),
  };
}
const text = (value: string) => ({ kind: "text" as const, text: value });
// In the group the dinner and museum tasks are Scout's; in the plain chat everything is Chief's.
const second = inGroupChat ? scout : bot;

// An earlier question, from before the trip plan: the weather task ran then and was stopped.
const earlyAsk = message(
  "user",
  [
    text(
      inGroupChat
        ? "@Atlas what's Lisbon usually like in mid March?"
        : "What's Lisbon usually like in mid March?",
    ),
  ],
  95,
);
const ask = message(
  "user",
  [
    text(
      inGroupChat
        ? "@Chief sort flights and the hotel, @Scout find Friday dinner and museum tickets. Lisbon, March 12 to 16."
        : "Plan my Lisbon trip for March 12 to 16: flights, a hotel near Alfama, and somewhere good for dinner on the Friday.",
    ),
  ],
  32,
);
const split = message(
  "bot",
  [text("On it. I've split this into tasks so we can keep talking while they run.")],
  31,
  { runId: "run-1" },
);
const flights = message(
  "bot",
  [
    {
      kind: "subagent",
      agentId: "flights",
      name: "Flights to Lisbon",
      task: "Find round-trip flights from Bengaluru to Lisbon, out March 12 and back March 16. Prefer one stop and a morning arrival.",
      status: "running",
      progress:
        "Listed fares from Bengaluru for March 12 and 16.\n  14 fares across four airlines.\nDropped arrivals after noon.\nChecking whether the Frankfurt connection leaves enough time.",
    },
  ],
  31,
);
const hotel = message(
  "bot",
  [
    {
      kind: "subagent",
      agentId: "hotel",
      name: "Hotel near Alfama",
      task: "Shortlist hotels within a ten-minute walk of Alfama for March 12 to 16, under 200 euros a night, with good reviews for quiet rooms.",
      status: "completed",
      progress:
        "Searched hotels within a ten-minute walk of Alfama.\nRead recent reviews for quiet rooms.\n  Three stood out.\nChecked prices for March 12 to 16.",
      result:
        "**Casa do Largo** fits best: 186 euros a night, a six-minute walk to the 28 tram, and recent reviews call the rooms quiet.\n\n- **Pátio Azul:** 172 euros, but rooms face a busy street.\n- **Miradouro House:** 199 euros, with a rooftop and no lift.",
    },
  ],
  31,
);
const scoutTurn = inGroupChat
  ? [
      message("bot", [text("I'll take dinner and the museum.")], 31, {
        from: scout,
        runId: "run-2",
      }),
    ]
  : [];
const dinner = message(
  "bot",
  [
    {
      kind: "subagent",
      agentId: "dinner",
      name: "Friday dinner",
      task: "Find a dinner spot for two on Friday, March 14, around 8:30 PM, walking distance from Alfama, with fish on the menu.",
      status: "running",
      progress: "Found five places with fish on the menu.\nChecking which have a table at 8:30.",
    },
  ],
  31,
  { from: second },
);
const museum = message(
  "bot",
  [
    {
      kind: "subagent",
      agentId: "museum",
      name: "Tile museum tickets",
      task: "Check opening hours and ticket prices for the National Tile Museum on March 13.",
      status: "completed",
      progress: "Read the museum's hours for March 13.\nCompared ticket options.",
      result:
        "**Open 10 AM to 6 PM** on Thursday, March 13. Tickets are 8 euros, and it's quietest before noon.",
    },
  ],
  30,
  { from: second },
);
const packing = message(
  "bot",
  [
    {
      kind: "subagent",
      agentId: "packing",
      name: "Packing list",
      task: "Draft a packing list for four days in Lisbon in March.",
      status: "completed",
      progress: "Checked the forecast.\nWrote the list.",
      result: "Light layers, a rain jacket and shoes that grip on wet cobbles.",
    },
  ],
  30,
);
const weather = message(
  "bot",
  [
    {
      kind: "subagent",
      agentId: "weather",
      name: "Lisbon weather",
      task: "Check the usual weather in Lisbon in mid March.",
      status: "failed",
      result: "stopped",
    },
  ],
  94,
  { from: inGroupChat ? atlas : bot },
);

// Replies to a helper's card stay in its thread, so the chat itself stays quiet.
const dinnerQuestion = message(
  "bot",
  [
    {
      kind: "ask",
      text: "Two places have a table at 8:30 on Friday. Is a counter seat fine, or should I hold out for a table?",
      status: "pending",
    },
  ],
  2,
  { from: second, runId: "helper-run-dinner" },
);

const messages: ThreadMessage[] = [
  earlyAsk,
  weather,
  ask,
  split,
  flights,
  hotel,
  packing,
  ...scoutTurn,
  dinner,
  museum,
  message("user", [text("Keep the hotel under 200 a night, please.")], 12, { replyTo: hotel.id }),
  message(
    "bot",
    [text("Already done. Casa do Largo is 186 euros a night, and all three picks are under 200.")],
    12,
    { runId: "run-3" },
  ),
  message(
    "bot",
    [
      {
        kind: "file",
        artifactId: "artifact-hotels",
        mimeType: "application/pdf",
        name: "Alfama hotels.pdf",
        size: 182_000,
      },
      { kind: "page", pageId: "page-1", version: 1, title: "Hotel shortlist" },
    ],
    12,
    { runId: "run-3" },
  ),
  ...(inGroupChat
    ? [
        message("user", [text("@Scout is there a good dinner place near Casa do Largo?")], 6, {
          replyTo: hotel.id,
        }),
        message(
          "bot",
          [
            text(
              "Yes. **Taberna da Rua** is a four-minute walk from Casa do Largo and has a table at 8:30 on Friday.",
            ),
          ],
          5,
          { from: scout, runId: "run-4" },
        ),
      ]
    : []),
  message("user", [text("Only morning arrivals, please.")], 3, { replyTo: flights.id }),
  message(
    "bot",
    [
      text(
        "Got it. I'll drop anything that lands after noon and keep checking the Frankfurt connection.",
      ),
    ],
    3,
    { runId: "run-5" },
  ),
  // The dinner helper asks from its own run, so the question waits in the chat.
  dinnerQuestion,
];
const members: TaskBot[] = inGroupChat
  ? [
      ...[bot, scout].map((member) => ({ id: member.id, name: member.name, color: member.color })),
      { id: atlas.id, name: atlas.name, color: atlas.color, removed: true },
    ]
  : [];

// A wider panel, as on a laptop with the thread open beside the chat.
try {
  localStorage.setItem("rakazo:right-panel-width", "540");
  // The packing list is marked done, so it folds to one quiet line.
  localStorage.setItem("rakazo:resolved-tasks", JSON.stringify(["packing"]));
} catch {
  /* Storage may be disabled. */
}

// ?baseline shows the same chat as Rakazo draws it today, with helper cards and no task threads.
const baseline = params.has("baseline");
// ?shot hides the sample switch, for screenshots.
const showSwitch = !params.has("shot");

/** Switches between the one-bot chat and the group chat, keeping the other settings. */
function SampleSwitch() {
  // Reloads in place where it can, so a page whose address carries its own query keeps it.
  const choose = (next: string) => {
    try {
      sessionStorage.setItem(sampleKey, next);
      if (!params.has("chat") && !params.has("task")) {
        location.reload();
        return;
      }
    } catch {}
    const query = new URLSearchParams(location.search);
    if (next === "group") query.set("chat", "group");
    else query.delete("chat");
    query.delete("task");
    location.search = query.toString();
  };
  return (
    <div className="fixed bottom-24 start-1/2 z-40 -translate-x-1/2 rtl:translate-x-1/2 md:start-4 md:top-3 md:bottom-auto md:translate-x-0">
      <ToggleGroup
        aria-label="Sample chat"
        value={[inGroupChat ? "group" : "one"]}
        onValueChange={([next]) => next && choose(next)}
        spacing={1}
        variant="segmented"
        size="sm"
        className="bg-muted shadow-sm"
      >
        <ToggleGroupItem value="one">One bot</ToggleGroupItem>
        <ToggleGroupItem value="group">Group of bots</ToggleGroupItem>
      </ToggleGroup>
    </div>
  );
}

const noop = () => {};
const resolved = async () => {};
const done = async () => {};

function TaskThreadsShot() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [panel, setPanel] = useState<Panel>(params.get("panel") === "tasks" ? "tasks" : null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(params.get("task"));
  const tasks = useMemo(() => collectTaskThreads(messages, members), []);
  const needsInput = useMemo(
    () =>
      new Set(tasks.flatMap((task) => (task.run === "working" && task.ask ? [task.agentId] : []))),
    [tasks],
  );
  const layout = useMemo(() => chatTaskLayout(messages, tasks), [tasks]);
  const transcript = useMemo(() => {
    const inThreads = baseline ? new Set<string>() : taskThreadReplyIds(tasks);
    if (!baseline) for (const id of layout.hidden) inThreads.add(id);
    return foldPeerReplies(
      messages.filter((item) => !inThreads.has(item.id)),
      { includePeerReceipts: true },
    );
  }, [tasks, layout]);
  const [resolvedTasks, toggleResolved] = useResolvedTasks();
  const taskThreads = useMemo(
    () => ({
      selectedId: panel === "tasks" ? selectedTaskId : null,
      open: (agentId: string) => {
        setSelectedTaskId(agentId);
        setPanel("tasks");
      },
      resolved: resolvedTasks,
      needsInput,
      layout,
    }),
    [panel, selectedTaskId, resolvedTasks, needsInput, layout],
  );
  return (
    <div className="flex h-dvh overflow-hidden bg-background text-foreground">
      {showSwitch ? <SampleSwitch /> : null}
      <TaskThreadsContext value={baseline ? null : taskThreads}>
        <ChatColumn
          drawerOpen={false}
          covered={false}
          findOpen={false}
          findInputRef={findInputRef}
          onCloseFind={noop}
          header={
            <ChatHeader
              inGroup={inGroupChat}
              active={inGroupChat ? undefined : bot}
              activeGroup={inGroupChat ? group : undefined}
              activeSnapshot={null}
              phoneCallsEnabled
              voiceReady
              inCall={false}
              panelOpen={false}
              onOpenNavigation={noop}
              onTogglePanel={noop}
              onCall={noop}
              tasks={
                baseline
                  ? undefined
                  : {
                      total: tasks.length,
                      working: tasks.filter((task) => task.run === "working").length,
                      needsYou: needsYouCount(tasks, resolvedTasks),
                      open: panel === "tasks",
                      onToggle: () => {
                        setSelectedTaskId(null);
                        setPanel(panel === "tasks" ? null : "tasks");
                      },
                    }
              }
            />
          }
          composer={
            <div className="pointer-events-none relative z-30 -mt-7">
              <Composer
                artifactTarget={{ botId: bot.id }}
                activeName={inGroupChat ? group.name : bot.name}
                running={false}
                pendingAttachments={[]}
                attachmentNotice={null}
                sendError={null}
                onOpenModels={noop}
                onOpenConnections={noop}
                onOpenBilling={noop}
                runError={null}
                runErrorId={null}
                onRunErrorPresented={noop}
                onDismissError={noop}
                sending={false}
                fileInputRef={createRef()}
                onAttachmentPick={() => true}
                onRemoveAttachment={noop}
                onSend={async () => true}
                onStop={resolved}
                draftKey="task-threads-fixture"
                enterToSend
                mentionTargets={[]}
                agentSkills={[]}
              />
            </div>
          }
        >
          <Transcript
            rpc={rpc}
            scrollRef={scrollRef}
            scrollRequest={null}
            onScrollRequestHandled={noop}
            followRequest={0}
            callHoldsSpeaker={false}
            artifactTarget={{ botId: bot.id }}
            transcript={transcript}
            showToolActivity={false}
            olderCursor={null}
            unreadAfterSeq={null}
            loadingOlder={false}
            answerableAskIds={new Set([dinnerQuestion.id])}
            dismissableAskIds={new Set()}
            running={false}
            workingBots={[]}
            onLoadOlder={noop}
            onOpenBot={noop}
            onAnswer={resolved}
            onReply={noop}
            onMarkUnread={noop}
            onQuote={noop}
            onReact={resolved}
            onJumpToMessage={noop}
            onOpenPeerMessages={noop}
            memberName={(id) =>
              [bot, scout, atlas].find((item) => item.id === id)?.name ?? bot.name
            }
            peerBot={(id) => {
              const item = [bot, scout, atlas].find((candidate) => candidate.id === id) ?? bot;
              return { botId: item.id, name: item.name, color: item.color };
            }}
            onRefresh={resolved}
            onBotChanged={resolved}
            onAddRoutine={noop}
            voiceReady={false}
            speakingMessageId={null}
            onSpeak={noop}
            onOpenComputer={noop}
            onReleaseComputer={resolved}
          />
        </ChatColumn>
      </TaskThreadsContext>
      <ShellSidePanel
        rpc={rpc as never}
        panel={panel}
        setPanel={setPanel}
        active={bot}
        activeGroup={undefined}
        bots={[bot]}
        groups={[]}
        setBots={noop}
        setGroups={noop}
        navigate={noop}
        refreshBots={resolved}
        refreshGroupThread={async () => {
          throw new Error("No groups in this fixture");
        }}
        discardChatAttachments={noop}
        onCoversChat={noop}
        onOverlays={noop}
        computerOpen={false}
        computerPanel={null}
        tasksPanel={
          <TaskThreadsPanel
            tasks={tasks}
            selectedId={selectedTaskId}
            onSelect={setSelectedTaskId}
            onClose={() => setPanel(null)}
            resolved={resolvedTasks}
            onToggleResolved={toggleResolved}
            onStop={done}
            onReply={done}
            onShowInChat={noop}
            voice={{}}
            members={members}
          />
        }
        routineList={{} as never}
        routineEditorProps={null}
        openBot={noop}
        modelFocusRequest={0}
        onClearBot={noop}
      />
    </div>
  );
}

applyResolvedAppearance(theme);
void bootstrapI18n("en").then(() => {
  createRoot(document.getElementById("root")!).render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <TaskThreadsShot />
        </MemoryRouter>
      </QueryClientProvider>
    </I18nProvider>,
  );
});
