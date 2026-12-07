import { I18nProvider } from "@lingui/react";
import type { Bot, ThreadMessage } from "@rakazo/contracts";
import { foldPeerReplies } from "@rakazo/core";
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
import {
  collectTaskThreads,
  TaskThreadsContext,
  TaskThreadsPanel,
  taskThreadReplyIds,
  useResolvedTasks,
} from "../../src/pages/shell/chat/task-threads";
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

let seq = 0;
// Times count back from when the page opens, so the sample reads as today's chat.
const opened = Date.now();
function message(
  role: ThreadMessage["role"],
  blocks: ThreadMessage["blocks"],
  minutesAgo: number,
  replyToMessageId?: string,
): ThreadMessage {
  seq += 1;
  return {
    id: `msg-${seq}`,
    threadId: "thread-1",
    seq,
    role,
    blocks,
    botId: role === "bot" ? bot.id : undefined,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    createdAt: new Date(opened - minutesAgo * 60_000).toISOString(),
  };
}
const text = (value: string) => ({ kind: "text" as const, text: value });

const ask = message(
  "user",
  [
    text(
      "Plan my Lisbon trip for March 12 to 16: flights, a hotel near Alfama, and somewhere good for dinner on the Friday.",
    ),
  ],
  32,
);
const split = message(
  "bot",
  [text("On it. I've split this into three tasks so we can keep talking while they run.")],
  31,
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
        "Listed fares from Bengaluru for March 12 and 16.\nCompared 14 fares across four airlines.\nChecking whether the Frankfurt connection leaves enough time.",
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
        "Searched hotels within a ten-minute walk of Alfama.\nRead recent reviews for quiet rooms.\nChecked prices for March 12 to 16.",
      result:
        "**Casa do Largo** fits best: 186 euros a night, a six-minute walk to the 28 tram, and recent reviews call the rooms quiet.\n\n- **Pátio Azul:** 172 euros, but rooms face a busy street.\n- **Miradouro House:** 199 euros, with a rooftop and no lift.",
    },
  ],
  31,
);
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
  31,
);

// Replies to a helper's card stay in its thread, so the chat itself stays quiet.
const messages: ThreadMessage[] = [
  ask,
  split,
  flights,
  hotel,
  dinner,
  weather,
  message("user", [text("Keep the hotel under 200 a night, please.")], 10, hotel.id),
  message(
    "bot",
    [text("Already done. Casa do Largo is 186 euros a night, and all three picks are under 200.")],
    10,
  ),
  message("user", [text("Only morning arrivals, please.")], 3, flights.id),
  message(
    "bot",
    [
      text(
        "Got it. I'll drop anything that lands after noon and keep checking the Frankfurt connection.",
      ),
    ],
    3,
  ),
];

// A wider panel, as on a laptop with the thread open beside the chat.
try {
  localStorage.setItem("rakazo:right-panel-width", "540");
} catch {
  /* Storage may be disabled. */
}

const noop = () => {};
const resolved = async () => {};
const done = async () => {};

function TaskThreadsShot() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [panel, setPanel] = useState<Panel>(params.get("panel") === "tasks" ? "tasks" : null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(params.get("task"));
  const tasks = useMemo(() => collectTaskThreads(messages), []);
  const transcript = useMemo(() => {
    const inThreads = taskThreadReplyIds(tasks);
    return foldPeerReplies(
      messages.filter((item) => !inThreads.has(item.id)),
      { includePeerReceipts: true },
    );
  }, [tasks]);
  const [resolvedTasks, toggleResolved] = useResolvedTasks();
  const taskThreads = useMemo(
    () => ({
      selectedId: panel === "tasks" ? selectedTaskId : null,
      open: (agentId: string) => {
        setSelectedTaskId(agentId);
        setPanel("tasks");
      },
      resolved: resolvedTasks,
    }),
    [panel, selectedTaskId, resolvedTasks],
  );
  return (
    <div className="flex h-dvh overflow-hidden bg-background text-foreground">
      <TaskThreadsContext value={taskThreads}>
        <ChatColumn
          drawerOpen={false}
          covered={false}
          findOpen={false}
          findInputRef={findInputRef}
          onCloseFind={noop}
          header={
            <ChatHeader
              inGroup={false}
              active={bot}
              activeGroup={undefined}
              activeSnapshot={null}
              phoneCallsEnabled
              voiceReady
              inCall={false}
              panelOpen={false}
              onOpenNavigation={noop}
              onTogglePanel={noop}
              onCall={noop}
              tasks={{
                total: tasks.length,
                working: tasks.filter((task) => task.run === "working").length,
                open: panel === "tasks",
                onToggle: () => {
                  setSelectedTaskId(null);
                  setPanel(panel === "tasks" ? null : "tasks");
                },
              }}
            />
          }
          composer={
            <div className="pointer-events-none relative z-30 -mt-7">
              <Composer
                artifactTarget={{ botId: bot.id }}
                activeName={bot.name}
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
            answerableAskIds={new Set()}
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
            memberName={() => bot.name}
            peerBot={() => ({ botId: bot.id, name: bot.name, color: bot.color })}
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
            onAddTask={done}
            onShowInChat={noop}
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
