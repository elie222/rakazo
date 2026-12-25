import { describe, expect, it } from "vitest";
import {
  appendConnectorIntent,
  buildComposerMentionOptions,
  canMentionTeammates,
  composerMentionGroup,
  connectorIntentLine,
  filterComposerMentionTargets,
  mentionChipKey,
  mentionConnectorsFrom,
  partitionComposerMentions,
  resolveComposerSendPlan,
  routineScheduleSubtitle,
  splitMentionText,
  stripMentionKinds,
  stripMentionToken,
  toThreadMentionPayload,
} from "./composer-mentions.js";
import { mentionedGroupBotIds } from "./group-mentions.js";

import { userMentionTargets } from "./user-mentions.js";

describe("buildComposerMentionOptions", () => {
  it("offers other people in shared chats and keeps their names and IDs on send", () => {
    const roster = {
      query: "",
      bots: [],
      groups: [],
      routines: [],
      connectors: [],
      myUserId: "me",
      people: [
        { userId: "me", name: "Pat", email: "pat@example.test" },
        { userId: "bea", name: "Bea Lee", email: "bea@example.test" },
      ],
    };
    expect(canMentionTeammates({ conversationMode: "private" })).toBe(false);
    expect(canMentionTeammates({ conversationMode: "shared", access: "selected" })).toBe(false);
    expect(canMentionTeammates({ conversationMode: "shared" })).toBe(true);
    const mentions = buildComposerMentionOptions(roster);
    expect(mentions).toEqual(buildComposerMentionOptions({ ...roster, currentGroupId: "group" }));
    const plan = resolveComposerSendPlan({
      text: "@Bea Lee hello",
      mentions,
      hasAttachments: false,
    });
    expect(plan.trimmed).toBe("@Bea Lee hello");
    expect(plan.mentionPayload).toEqual([{ kind: "person", id: "bea" }]);
  });

  it("lists bots groups routines connectors and everyone", () => {
    const options = buildComposerMentionOptions({
      query: "",
      includeEveryone: true,
      bots: [{ id: "b1", name: "Chief", color: "#111" }],
      groups: [{ id: "g1", name: "Planning" }],
      routines: [
        { id: "r1", name: "Daily digest", crons: ["0 9 * * 1-5"], botId: "b1", botName: "Chief" },
      ],
      connectors: [
        { id: "c1", name: "Gmail", authStatus: "connected", connectionId: "c1" },
        { id: "catalog:stripe", name: "Stripe", authStatus: "needs_auth" },
      ],
    });
    expect(options.map((option) => option.kind)).toEqual([
      "everyone",
      "bot",
      "connector",
      "connector",
      "group",
      "routine",
    ]);
    expect(options.find((option) => option.kind === "bot")?.subtitle).toBe("Bot");
    expect(options.find((option) => option.name === "Gmail")?.subtitle).toBe("Connected");
    expect(options.find((option) => option.name === "Stripe")?.subtitle).toBe("Needs auth");
    expect(options.find((option) => option.kind === "routine")?.subtitle).toMatch(/Weekdays/i);
  });

  it("shows group members in the first ten empty-query options, in workspace order", () => {
    const bots = Array.from({ length: 12 }, (_, index) => ({
      id: `b${index}`,
      name: `Bot ${index}`,
    }));
    const options = buildComposerMentionOptions({
      query: "",
      ...composerMentionGroup("g1", [
        { botId: "b11", name: "Eleven" },
        { botId: "b10", name: "Ten" },
      ]),
      bots,
      groups: [],
      routines: [],
      connectors: [],
    });
    expect(
      filterComposerMentionTargets(options, "")
        .slice(0, 10)
        .map(({ id }) => id),
    ).toEqual(["everyone", "b10", "b11", ...bots.slice(0, 7).map(({ id }) => id)]);
  });

  it("keeps workspace order for tied typed matches in a group", () => {
    const options = buildComposerMentionOptions({
      query: "",
      currentGroupId: "g1",
      groupMemberBotIds: ["b2"],
      bots: [
        { id: "b1", name: "Research Assistant" },
        { id: "b2", name: "Research Bot" },
      ],
      groups: [],
      routines: [],
      connectors: [],
    });
    expect(filterComposerMentionTargets(options, "research").map(({ id }) => id)).toEqual([
      "b1",
      "b2",
    ]);
  });

  it("disambiguates same-name routines with bot name", () => {
    const options = buildComposerMentionOptions({
      query: "daily",
      bots: [],
      groups: [],
      routines: [
        { id: "r1", name: "Daily", crons: ["0 9 * * *"], botId: "b1", botName: "Chief" },
        { id: "r2", name: "Daily", crons: ["0 10 * * *"], botId: "b2", botName: "Writer" },
      ],
      connectors: [],
    });
    expect(options).toHaveLength(2);
    expect(options[0]?.subtitle).toContain("Chief");
    expect(options[1]?.subtitle).toContain("Writer");
    expect(mentionChipKey(options[0]!)).toBe("routine:r1");
    expect(mentionChipKey(options[1]!)).toBe("routine:r2");
  });

  it("skips the current group", () => {
    const options = buildComposerMentionOptions({
      query: "",
      currentGroupId: "g1",
      bots: [],
      groups: [
        { id: "g1", name: "Here" },
        { id: "g2", name: "Elsewhere" },
      ],
      routines: [],
      connectors: [],
    });
    expect(options.map((option) => option.id)).toEqual(["g2"]);
  });

  it("filters by query before applying limit so later kinds stay reachable", () => {
    const bots = Array.from({ length: 40 }, (_, index) => ({
      id: `b${index}`,
      name: `Bot${index}`,
    }));
    const options = buildComposerMentionOptions({
      query: "gmail",
      bots,
      groups: [],
      routines: [],
      connectors: [
        { id: "c1", name: "Gmail", authStatus: "connected", connectionId: "c1" },
        { id: "c2", name: "Granola", authStatus: "needs_auth" },
      ],
      limit: 10,
    });
    expect(options.map((option) => option.name)).toEqual(["Gmail"]);
  });

  it("returns the full catalog when limit is omitted", () => {
    const bots = Array.from({ length: 80 }, (_, index) => ({
      id: `b${index}`,
      name: `Bot${index}`,
    }));
    const options = buildComposerMentionOptions({
      query: "",
      bots,
      groups: [],
      routines: [],
      connectors: [{ id: "c1", name: "Gmail", authStatus: "connected", connectionId: "c1" }],
    });
    expect(options).toHaveLength(81);
    expect(options.at(-1)?.name).toBe("Gmail");
  });
});

describe("resolveComposerSendPlan", () => {
  it("opens a chip-only @Group from a 1:1 without sending", () => {
    const plan = resolveComposerSendPlan({
      text: "@Planning",
      mentions: [{ kind: "group", id: "g1", name: "Planning" }],
      hasAttachments: false,
    });
    expect(plan.isNoOp).toBe(false);
    expect(plan.shouldSend).toBe(false);
    expect(plan.shouldOpenGroup).toBe(true);
    expect(plan.rerouteGroupId).toBe("g1");
    expect(plan.trimmed).toBe("");
  });

  it("sends leftover text into the mentioned group", () => {
    const plan = resolveComposerSendPlan({
      text: "@Planning follow up",
      mentions: [{ kind: "group", id: "g1", name: "Planning" }],
      hasAttachments: false,
    });
    expect(plan.shouldSend).toBe(true);
    expect(plan.shouldOpenGroup).toBe(true);
    expect(plan.trimmed).toBe("follow up");
  });

  it("runs routines then opens the group when both chips have no text", () => {
    const plan = resolveComposerSendPlan({
      text: "@Planning @Digest",
      mentions: [
        { kind: "group", id: "g1", name: "Planning" },
        { kind: "routine", id: "r1", name: "Digest" },
      ],
      hasAttachments: false,
    });
    expect(plan.shouldRunRoutines).toBe(true);
    expect(plan.routineIds).toEqual(["r1"]);
    expect(plan.shouldOpenGroup).toBe(true);
    expect(plan.shouldSend).toBe(false);
    expect(plan.isNoOp).toBe(false);
  });

  it("opens another group from inside a group thread", () => {
    const plan = resolveComposerSendPlan({
      text: "@Other",
      mentions: [{ kind: "group", id: "g2", name: "Other" }],
      hasAttachments: false,
    });
    expect(plan.shouldOpenGroup).toBe(true);
    expect(plan.rerouteGroupId).toBe("g2");
    expect(plan.shouldSend).toBe(false);
    expect(plan.isNoOp).toBe(false);
  });
});

describe("partition and payload", () => {
  it("partitions typed mentions", () => {
    const parts = partitionComposerMentions([
      { kind: "bot", id: "b1", name: "Chief" },
      { kind: "group", id: "g1", name: "Planning" },
      { kind: "routine", id: "r1", name: "Digest" },
      { kind: "connector", id: "c1", name: "Gmail", authStatus: "connected", connectionId: "c1" },
      { kind: "everyone", id: "everyone", name: "everyone" },
    ]);
    expect(parts.bots).toHaveLength(1);
    expect(parts.groups).toHaveLength(1);
    expect(parts.routines).toHaveLength(1);
    expect(parts.connectors).toHaveLength(1);
    expect(parts.everyone).toBe(true);
  });

  it("omits needs-auth catalog connectors from API payload", () => {
    expect(
      toThreadMentionPayload([
        { kind: "bot", id: "b1", name: "Chief" },
        {
          kind: "connector",
          id: "catalog:stripe",
          name: "Stripe",
          authStatus: "needs_auth",
        },
        {
          kind: "connector",
          id: "c1",
          name: "Gmail",
          authStatus: "connected",
          connectionId: "c1",
        },
      ]),
    ).toEqual([
      { kind: "bot", id: "b1" },
      { kind: "connector", id: "c1" },
    ]);
  });
});

describe("strip and connector intent", () => {
  it("preserves code indentation and double spaces when stripping a typed mention", () => {
    const code = 'if ready:\n    print("a  b")';
    expect(stripMentionToken(`Run @Planning this:\n${code}`, "Planning")).toBe(
      `Run this:\n${code}`,
    );
  });

  it("preserves formatting in the send plan when removing an exact connector range", () => {
    const code = 'if ready:\n    print("a  b")';
    const text = `Run @Calendar this:\n${code}`;
    const plan = resolveComposerSendPlan({
      text,
      mentions: [
        { kind: "connector", id: "calendar", name: "Calendar", ranges: [{ start: 4, end: 13 }] },
      ],
      hasAttachments: false,
    });
    expect(plan.trimmed).toBe(`Run this:\n${code}`);
  });

  it("does not rewrite whitespace when a legacy mention does not match", () => {
    expect(stripMentionToken("one  two\n\tthree", "Planning")).toBe("one  two\n\tthree");
  });

  it("strips selected mention kinds from prompt text", () => {
    expect(
      stripMentionKinds(
        "@Planning @Chief check this",
        [
          { kind: "group", name: "Planning" },
          { kind: "bot", name: "Chief" },
        ],
        ["group"],
      ),
    ).toBe("@Chief check this");
  });

  it("strips multi-word mention tokens", () => {
    expect(stripMentionToken("Ask @Draft team please", "Draft team")).toBe("Ask please");
  });

  it("preserves newlines when stripping mention tokens", () => {
    expect(stripMentionToken("@Planning\n\nline two", "Planning")).toBe("line two");
    expect(stripMentionToken("one\n@Planning\ntwo", "Planning")).toBe("one\n\ntwo");
  });

  it("builds connector intent lines", () => {
    expect(connectorIntentLine(["Gmail", "Stripe"])).toBe(
      "Use these connectors if relevant: Gmail, Stripe.",
    );
    expect(appendConnectorIntent("check inbox", ["Gmail"])).toBe(
      "check inbox\n\nUse these connectors if relevant: Gmail.",
    );
    expect(appendConnectorIntent("", ["Gmail"])).toBe("Use these connectors if relevant: Gmail.");
  });

  it("formats routine subtitles", () => {
    expect(routineScheduleSubtitle(["0 9 * * 1-5"])).toMatch(/Weekdays/i);
    expect(routineScheduleSubtitle(["0 9 * * 1-5"], "Chief")).toContain("Chief");
  });
});

it("searches the readable fallback when a mention name is opaque", () => {
  expect(
    buildComposerMentionOptions({
      query: "bot",
      bots: [{ id: "bot-1", name: "__TestTok1__" }],
      groups: [],
      routines: [],
      connectors: [],
    }),
  ).toEqual([{ kind: "bot", id: "bot-1", name: "Bot", subtitle: "Bot", color: undefined }]);
});

describe("mentionConnectorsFrom", () => {
  it("lists only real connections (connected first, then needing auth) and attaches catalog logos", () => {
    const catalogItem = { connected: false, noAuth: false };
    expect(
      mentionConnectorsFrom(
        [
          {
            id: "c1",
            connectorId: "k",
            displayName: "Gmail",
            provider: "gmail",
            status: "connected",
          },
          {
            id: "c2",
            connectorId: "k",
            displayName: "Notion",
            provider: "notion",
            status: "revoked",
          },
        ],
        [
          {
            ...catalogItem,
            connectorId: "k",
            slug: "GMAIL",
            name: "Google Mail",
            logo: "https://example.test/gmail.svg",
          },
          { ...catalogItem, connectorId: "k", slug: "notion", name: "Notion", logo: null },
          { ...catalogItem, connectorId: "k", slug: "slack", name: "Slack", connected: false },
          { ...catalogItem, connectorId: "k", slug: "weather", name: "Weather", noAuth: true },
        ],
      ),
    ).toEqual([
      {
        id: "c1",
        name: "Gmail",
        authStatus: "connected",
        connectionId: "c1",
        logo: "https://example.test/gmail.svg",
      },
      { id: "c2", name: "Notion", authStatus: "needs_auth" },
    ]);
  });

  it("omits needs_auth real connections from mentionPayload and appends connector intent", () => {
    const [notion] = buildComposerMentionOptions({
      query: "",
      bots: [],
      groups: [],
      routines: [],
      connectors: mentionConnectorsFrom([
        { id: "c2", displayName: "Notion", provider: "notion", status: "revoked" },
      ]),
    });
    const plan = resolveComposerSendPlan({
      text: "@Notion summarize",
      mentions: [notion!],
      hasAttachments: false,
    });
    expect(plan.mentionPayload).toEqual([]);
    expect(plan.trimmed).toBe("summarize\n\nUse these connectors if relevant: Notion.");
  });
});

describe("filterComposerMentionTargets", () => {
  const everyone = {
    kind: "everyone",
    name: "everyone",
    aliases: ["everyone", "all", "所有人"],
  } as const;
  const targets = [
    everyone,
    { kind: "bot", name: "Research Bot" },
    { kind: "bot", name: "Chef" },
    { kind: "bot", name: "Robot Arm" },
    { kind: "bot", name: "Zoë Rivera" },
  ] as const;
  const names = (query: string) => filterComposerMentionTargets(targets, query).map((t) => t.name);

  it("keeps the given order for an empty query", () => {
    expect(names("  ")).toEqual(targets.map((target) => target.name));
  });

  it("ranks a word that starts a name word above one inside it, ties in given order", () => {
    expect(names("bo")).toEqual(["Research Bot", "Robot Arm"]);
    expect(names("ro")).toEqual(["Robot Arm"]);
  });

  it("requires every word and ignores accents and case", () => {
    expect(names("research bo")).toEqual(["Research Bot"]);
    expect(names("zoe")).toEqual(["Zoë Rivera"]);
    expect(names("chef bot")).toEqual([]);
  });

  it("answers to all, 所有人 and everyone for the everyone row only", () => {
    expect(names("al")).toEqual(["everyone"]);
    expect(names("every")).toEqual(["everyone"]);
    expect(names("所有")).toEqual(["everyone"]);
  });

  it("leaves all to a group member named All, as routing does, but not to a bot outside it", () => {
    const everyoneIn = (memberNames: string[]) =>
      buildComposerMentionOptions({
        query: "",
        includeEveryone: true,
        groupMemberNames: memberNames,
        bots: [{ id: "bot-all", name: "All" }],
        groups: [],
        routines: [],
        connectors: [],
      });
    const pick = (memberNames: string[], query: string) =>
      filterComposerMentionTargets(everyoneIn(memberNames), query).map((t) => t.kind);
    expect(pick(["All", "Chef"], "al")).toEqual(["bot"]);
    expect(pick(["All", "Chef"], "every")).toEqual(["everyone"]);
    // The bot named All is not in this group, so "all" still names everyone here.
    expect(pick(["Chef"], "al")).toEqual(["everyone", "bot"]);
    for (const members of [["All", "Chef"], ["Chef"]]) {
      const routed = mentionedGroupBotIds({
        text: "@all",
        members: members.map((name) => ({ id: name, name })),
      });
      expect(routed).toEqual(members.includes("All") ? ["All"] : members);
    }
  });
});

describe("splitMentionText", () => {
  const targets = [{ name: "Ada" }, { name: "Ada Lovelace" }, { name: "everyone" }];

  it("cuts out each known @Name, longest name first, and keeps the rest as plain runs", () => {
    expect(splitMentionText("hi @Ada Lovelace and @ada, @everyone!", targets)).toEqual([
      { text: "hi " },
      { text: "@Ada Lovelace", target: targets[1] },
      { text: " and " },
      { text: "@ada", target: targets[0] },
      { text: ", " },
      { text: "@everyone", target: targets[2] },
      { text: "!" },
    ]);
  });

  it("keeps a shared longer name plain without linking its unique prefix", () => {
    const text = "ask @Research Writer and @Research";
    const roster = userMentionTargets(
      [
        { botId: "short", name: "Research", color: "orange" },
        { botId: "long", name: "Research Writer", color: "green" },
      ],
      text,
      [{ id: "other", name: "research writer", color: "blue" }],
    );
    expect(splitMentionText(text, roster)).toEqual([
      { text: "ask @Research Writer and " },
      { text: "@Research", target: expect.objectContaining({ id: "short" }) },
    ]);
  });

  it("leaves text without a known name, an email address and a longer word alone", () => {
    expect(splitMentionText("mail ada@example.test or @Adam", targets)).toEqual([
      { text: "mail ada@example.test or @Adam" },
    ]);
  });

  it("reads mentions the way group messages wake bots", () => {
    expect(splitMentionText("请@Ada看下", targets)).toEqual([
      { text: "请" },
      { text: "@Ada", target: targets[0] },
      { text: "看下" },
    ]);
  });
});
