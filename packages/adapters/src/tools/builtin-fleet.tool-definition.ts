import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  ATTACHMENT_MAX_COUNT,
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  ComputerModeSchema,
  FEEDBACK_DESCRIPTION_MAX_LENGTH,
  FEEDBACK_KINDS,
  MemoryScopeSchema,
  ReplyModeSchema,
  TEAM_CHAT_RULES_MAX_LENGTH,
  ThinkingLevelSchema,
} from "@rakazo/contracts";
import { scheduleTimingBranches } from "./builtin-work.tool-definition.js";

const childRoutineTargetProperties = {
  bot_id: { type: "string", description: "Id of a bot in this space." },
  bot_name: { type: "string", description: "Exact name of a bot in this space." },
};

/** Same exactly-one-timing-method rule as schedule_create, without watches, plus the target bot. */
const createChildRoutineInputSchema = {
  oneOf: scheduleTimingBranches(childRoutineTargetProperties),
};

const fleetBotTargetProperties = {
  bot_id: { type: "string", description: "Id of the bot." },
  bot_name: { type: "string", description: "Exact name of the bot." },
};

const fleetGroupTargetProperties = {
  group_id: { type: "string", description: "Id of the group." },
  group_name: { type: "string", description: "Exact name of the group." },
};

/** Skill, helper, bot, group, preference and feedback tools. */
export const fleetTools: ConnectorTool[] = [
  {
    name: "skill_read",
    description:
      "Load a skill (a reusable how-to recipe) by exact name. Call this when a catalog skill matches the user's request, then follow it immediately. When the result lists files, read one by calling again with its path in file. A folder holds its files on your computer: run its scripts there.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact skill name from the catalog." },
        file: {
          type: "string",
          description: "Optional path of one of the skill's files, e.g. references/billing.md.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "skill_manage",
    description:
      "Create, update, patch, or manage supporting files on user-created skills. Use when a verified multi-step task is worth repeating, steps are outdated, or when asked. Keep standing account details in memory, not hardcoded in a generic skill. Builtin and plugin skills are read-only.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create", "update", "patch", "write_file", "remove_file"],
          description:
            "create: name + description + body (or content). update: name/skillId + fields to change. patch: old_string + new_string on SKILL.md or file. write_file: file + file_content. remove_file: file.",
        },
        name: { type: "string", description: "Skill name." },
        skillId: { type: "string", description: "Optional skill id for an existing skill." },
        newName: { type: "string", description: "New name when renaming with update." },
        description: {
          type: "string",
          description: "When to use this skill (shown in the / picker and used for auto-use).",
        },
        body: {
          type: "string",
          description: "Markdown steps and guidance after the frontmatter.",
        },
        content: {
          type: "string",
          description: "Optional full SKILL.md (frontmatter + body) for create or update.",
        },
        old_string: { type: "string", description: "Exact text to replace (patch)." },
        new_string: { type: "string", description: "Replacement text (patch)." },
        replace_all: { type: "boolean", description: "Replace every match (patch)." },
        file: {
          type: "string",
          description:
            "Supporting file path under references/, templates/, scripts/, or assets/ (for write_file, remove_file, or patching a supporting file).",
        },
        file_content: { type: "string", description: "Full text of the file (write_file)." },
      },
      required: ["action"],
    },
  },
  {
    name: "skill_delete",
    description:
      "Delete a user-created skill by name or id. Builtin and plugin skills cannot be deleted.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        skillId: { type: "string" },
      },
    },
  },
  {
    name: "run_subagent",
    description:
      "Delegate a task to an independent subagent. Returns immediately; its result comes back later. You remain available to the user. Never call this because the user asked to create a bot — that is spawn_bot, and spawn_bot alone.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Short label shown in the thread, e.g. scout or reviewer.",
        },
        task: { type: "string", description: "The work the helper should complete." },
        instructions: {
          type: "string",
          description: "Optional extra system instructions for the helper.",
        },
        model_provider: {
          type: "string",
          description: "Provider id (e.g. opencode-go). Set together with model_id.",
        },
        model_id: {
          type: "string",
          description: "Model id or provider/id. Set together with model_provider.",
        },
        thinking_level: {
          type: "string",
          description: "This subagent only; yours is unchanged.",
        },
      },
      required: ["name", "task"],
    },
  },
  {
    name: "stop_subagent",
    label: "Stopping a subagent",
    description:
      "Stop a working subagent when the user cancels or changes its task. Returns what it had already done. For a change, then start a new one with the corrected task and what is done.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Id run_subagent returned." },
      },
      required: ["id"],
    },
  },
  {
    name: "create_space",
    description:
      "Propose a new space in the current organization when the user asks for a separate data boundary. A space can contain many bots and groups, but its chats, files, memory, tools, and integrations stay isolated from other spaces. Creating the space is the whole action; do not create bots in it unless the user asks later.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          minLength: 1,
          maxLength: 60,
          description: 'Short display name, e.g. "Customer support".',
        },
      },
      required: ["name"],
    },
  },
  {
    name: "spawn_bot",
    description:
      "Create a regular bot once per distinct name in this run. It gets its own thread, screen, and memory, and appears as a peer in the bot list. Do not also call run_subagent. To give the new bot more than instructions (skills, routines, memories, apps to connect) or a task the user wants started, put it in prompt; the bot sets itself up from it. Otherwise creating the bot is the whole action.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: {
          type: "string",
          maxLength: BOT_DESCRIPTION_MAX_LENGTH,
          description:
            "Short public summary of what the new bot is for. Teammates see it in their bot directory.",
        },
        instructions: {
          type: "string",
          maxLength: BOT_INSTRUCTIONS_MAX_LENGTH,
          description:
            "Private operating instructions for the new bot. Only that bot sees them, as its system prompt.",
        },
        prompt: {
          type: "string",
          description:
            "Optional first message to the new bot, which it acts on at once in its own thread: everything it should set up for itself, in full, or the task to start.",
        },
        computer_mode: {
          type: "string",
          enum: ["team", "dedicated"],
          description:
            "Optional. team shares a computer with other Team bots and gives each bot its own screen. dedicated (Private) gives the bot its own computer. Defaults to team.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "update_bot",
    description:
      "Read or change your own settings, or another bot's non-instruction settings with bot_id (use set_child_instructions and set_child_bot_model for another bot's instructions and model). Call with no fields to read yours and the models and thinking levels you can pick; read another bot's with list_bots. Long instructions come in pages; follow instructionsNextOffset before replacing them. If a read comes back with contextTruncated, it was shortened: say so, do not rewrite. Pass fields to change them, only when the user asks; setting your name, description and first instructions when you have none is fine. Never claim a change without calling this.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Display name shown in the chat header and bot list.",
        },
        description: {
          type: "string",
          description:
            "Short public summary of what this bot does. Teammates see it in their bot directory. It does not change your instructions.",
        },
        color: {
          type: "string",
          description:
            "Avatar color or encoded shape, e.g. #8B5CF6 or #8B5CF6::shape_3. Do not pass http URLs.",
        },
        artifact_id: {
          type: "string",
          description:
            "Image artifact in this space to use as the profile picture. Prefer an image the user attached in this chat.",
        },
        use_attached_image: {
          type: "boolean",
          description: "Use the latest image attached to this message as the profile picture.",
        },
        dailyCheckIns: {
          type: "boolean",
          description: "Switch off when the user asks you to stop checking in.",
        },
        notifyOnFinish: {
          type: "boolean",
          description: "Notify the user when this bot finishes a run.",
        },
        instructions: {
          type: "string",
          maxLength: BOT_INSTRUCTIONS_MAX_LENGTH,
          description:
            "Your private operating instructions, replaced as a whole: include what should stay. Read every page before replacing them.",
        },
        instructions_offset: {
          type: "integer",
          minimum: 0,
          description: "Character offset to read long instructions from.",
        },
        model: {
          type: "string",
          description: 'Model to run on: a name like "Claude Sonnet" or an exact id.',
        },
        thinkingLevel: {
          type: "string",
          enum: [...ThinkingLevelSchema.options],
          description:
            "How hard you reason; raise it when asked to think harder, lower it for speed.",
        },
        readAloud: {
          type: "boolean",
          description: "Read your replies aloud.",
        },
        voice: {
          type: "string",
          description: 'Voice to read replies in: a voice name, or "default".',
        },
        replyMode: {
          type: "string",
          enum: [...ReplyModeSchema.options],
          description: "messages: reply in short texts, with working kept private.",
        },
        teamChatAmbientEnabled: {
          type: "boolean",
          description: "Read all team chat, not only mentions.",
        },
        teamChatRules: { type: "string", maxLength: TEAM_CHAT_RULES_MAX_LENGTH },
        memoryScope: { type: "string", enum: [...MemoryScopeSchema.options] },
        disableTools: {
          type: "array",
          items: { type: "string" },
          description: "Built-in tools to turn off.",
        },
        computer: {
          type: "string",
          enum: [...ComputerModeSchema.options],
          description: "With bot_id only.",
        },
        bot_id: {
          type: "string",
          description: "A bot in this space, to change it instead of yourself.",
        },
      },
    },
  },
  {
    name: "list_bots",
    description:
      "List the bots and groups in this space with their ids, sections, pinned state and models. You can manage every bot listed; createdByMe only says which ones you created. Pass bot_id of a bot in this space to read only its settings, full instructions and instructionsVersion, which set_child_instructions needs as expected_version. Call this before changing the bots you manage.",
    inputSchema: {
      type: "object",
      properties: {
        bot_id: {
          type: "string",
          description:
            "A bot in this space, to read its settings and instructions instead of the roster.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_group",
    description:
      "Create a group of 2 to 10 of this user's bots. Pass bot_ids or bot_names (exact).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1 },
        bot_ids: { type: "array", items: { type: "string" } },
        bot_names: { type: "array", items: { type: "string" } },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "update_group",
    description:
      "Rename a group or add and remove its members. Works on any group of this user, not only ones you created. Identify it by group_id or group_name (exact). A group keeps 2 to 10 members.",
    inputSchema: {
      type: "object",
      properties: {
        ...fleetGroupTargetProperties,
        name: { type: "string", minLength: 1, description: "New group name." },
        add_bot_ids: { type: "array", items: { type: "string" } },
        remove_bot_ids: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
  },
  {
    name: "organize_bot",
    description:
      "Move a bot or group into a sidebar section, clear its section, or pin and unpin it. Works on any bot or group of this user, not only ones you created. Identify it by bot_id, bot_name, group_id or group_name (exact). section is a section name; clear_section: true takes it out of its section.",
    inputSchema: {
      type: "object",
      properties: {
        ...fleetBotTargetProperties,
        ...fleetGroupTargetProperties,
        section: { type: "string", minLength: 1, description: "Section name." },
        clear_section: { type: "boolean", description: "Take it out of its section." },
        pinned: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "set_child_instructions",
    description:
      "Replace the instructions of a bot in this space. Identify it by bot_id or bot_name (exact). Pass expected_version from list_bots with that bot_id. One instruction edit per bot per run. Needs the owner's approval.",
    inputSchema: {
      type: "object",
      properties: {
        ...fleetBotTargetProperties,
        instructions: { type: "string", minLength: 1, maxLength: BOT_INSTRUCTIONS_MAX_LENGTH },
        expected_version: {
          type: "string",
          description: "instructionsVersion from list_bots for that bot.",
        },
      },
      required: ["instructions", "expected_version"],
      additionalProperties: false,
    },
  },
  {
    name: "set_child_bot_model",
    description:
      "Set the model of a bot in this space, or reset it to the default with clear: true. Identify it by bot_id or bot_name (exact). Needs the owner's approval.",
    inputSchema: {
      type: "object",
      properties: {
        ...fleetBotTargetProperties,
        model: {
          type: "string",
          description: 'A name like "Claude Sonnet" or an exact id.',
        },
        provider: { type: "string", description: "Optional; limits model to this provider." },
        thinking_level: { type: "string" },
        clear: { type: "boolean", description: "Reset to the default model." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_child_routine",
    description:
      "Schedule a routine that wakes a bot in this space in its own thread. Identify it by bot_id or bot_name (exact). Repeats: cron or every/unit (min 1 minute), optionally until endAt. One-shot: runAt, delayMinutes, or delaySeconds. on: events, as in schedule_create.",
    inputSchema: createChildRoutineInputSchema,
  },
  {
    name: "archive_bot",
    description:
      "Archive a bot in this space, yourself included. Archiving stops its work and routines, hides it from the active list, and preserves its conversation, memory, and files for the user to restore or delete later. confirm_name must exactly match its name. Archiving yourself ends your work once this reply is sent.",
    inputSchema: {
      type: "object",
      properties: {
        confirm_name: { type: "string", description: "Exact current name of the bot to archive." },
        bot_id: {
          type: "string",
          description:
            "Optional bot id. If omitted, the unique bot in this space with confirm_name is archived.",
        },
      },
      required: ["confirm_name"],
    },
  },
  {
    name: "message_bot",
    description:
      "Message a teammate directly. Your final reply already answers a delegated request; never send it twice. You relay a teammate's result, so don't ask it to update the user. Skip acknowledgements and routine progress. Never repeat an update already published as an event.",
    inputSchema: {
      type: "object",
      properties: {
        bot_id: { type: "string", description: "Target bot id from your teammate list." },
        confirm_name: { type: "string", description: "Target's exact name, if no bot_id." },
        message: { type: "string", description: "Send code, logs and long content as files." },
        files: {
          type: "array",
          items: { type: "string" },
          maxItems: ATTACHMENT_MAX_COUNT,
          description:
            "Paths on your computer to send, never their contents. A bot with its own computer gets copies, so zip folders for it.",
        },
        intent: {
          type: "string",
          enum: ["request", "result", "question", "status", "fyi"],
          description: "What the recipient should do with it. Defaults to request.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "message_group",
    description:
      "Post a message in a group. Omit bot_id to post without waking anyone; pass bot_id (or confirm_name) to hand off a distinct next stage and wake that member asynchronously. In a group, omit group_id to stay in it; outside a group, pass group_id or group_name. Never hand back unfinished work.",
    inputSchema: {
      type: "object",
      properties: {
        group_id: {
          type: "string",
          description:
            "Group id from your groups list; omit inside the current group, required outside unless group_name is given.",
        },
        group_name: { type: "string", description: "Exact group name, if no group_id." },
        bot_id: {
          type: "string",
          description: "Optional member bot id to hand off to and wake asynchronously.",
        },
        confirm_name: {
          type: "string",
          description: "Optional exact name of the member to hand off to when bot_id is omitted.",
        },
        message: {
          type: "string",
          description:
            "Message or next stage instructions. Send code, logs or other long content as files instead.",
        },
        files: {
          type: "array",
          items: { type: "string" },
          maxItems: ATTACHMENT_MAX_COUNT,
          description:
            "Paths on your computer to attach, never their contents. A bot on your computer reads them in place; one with its own computer gets copies, so zip folders.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "emit_event",
    description:
      "Publish a structured fact to a Space event topic for subscribed routines. Publishing succeeds even with no subscribers. Use message_bot for a named recipient. Send each update through one channel only.",
    inputSchema: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          description:
            'Lowercase dot-separated event topic, e.g. "server.cpu.high" or "feature.ready".',
        },
        data: {
          type: "object",
          description: "Structured JSON object describing what happened.",
        },
      },
      required: ["topic"],
    },
  },
  {
    name: "update_preferences",
    description:
      "Read or change the user's app preferences. Change only what the user asks. Omit fields to read. A null result for a chat preference means there is no account override. Use update_bot for the agent's own model. Email, password, sign-in, billing and deletion require the app's settings.",
    inputSchema: {
      type: "object",
      properties: {
        timezone: {
          type: "string",
          description: 'IANA timezone, e.g. "America/New_York".',
        },
        marketingEmails: {
          type: "boolean",
          description: "false unsubscribes from Rakazo's product emails; true resubscribes.",
        },
        composerModelPicker: {
          type: "boolean",
          description: "Enable inline model switching in the chat composer.",
        },
        streamReplies: {
          type: "boolean",
          description: "Show replies as they are written.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "update_default_models",
    description:
      "Read or change the user's default main model, its thinking level, and ordered backup models. Omit all fields to read. Use update_bot for a single bot's own model.",
    inputSchema: {
      type: "object",
      properties: {
        primary: {
          type: "object",
          description: "New default primary model.",
          properties: {
            provider: { type: "string" },
            model: { type: "string" },
            thinking_level: { type: ["string", "null"] },
          },
          required: ["provider", "model"],
          additionalProperties: false,
        },
        thinking_level: {
          type: ["string", "null"],
          description: "Change the thinking level on the current primary model.",
        },
        backups: {
          type: "array",
          description: "Ordered backup models to try if the primary model fails.",
          items: {
            type: "object",
            properties: {
              provider: { type: "string" },
              model: { type: "string" },
              thinking_level: { type: ["string", "null"] },
            },
            required: ["provider", "model"],
            additionalProperties: false,
          },
        },
        clear_backups: {
          type: "boolean",
          description: "Remove all backup models when true.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "suggest_approval_rule",
    description:
      "Only when the user asks, propose one approval rule change for exactly one tool or site. Never use for research source preferences. Use find_tool to check unfamiliar names. For app catalog actions, direct the user to the app's permissions in Settings. Nothing changes until they approve the card. Ask them to review it.",
    inputSchema: {
      type: "object",
      properties: {
        change: { type: "string", enum: ["allow", "ask", "block", "remove"] },
        tool: {
          type: "string",
          description: "Exact listed tool name. No categories or wildcards.",
        },
        site: { type: "string", description: "A site such as example.com, instead of a tool." },
        reason: { type: "string", maxLength: 200, description: "Shown on the card." },
      },
      required: ["change"],
      additionalProperties: false,
    },
  },
  {
    name: "diagnose",
    description:
      "Only on request or after a clear Rakazo failure, inspect the previous reply's server timings, tool delays and errors in this chat. Never routine checks. Report evidence, not guesses.",
    inputSchema: {
      type: "object",
      properties: {
        messageId: { type: "string", description: "Earlier message to inspect instead." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "feedback",
    description:
      "Send a bug report or product feedback about Rakazo to the people who run this server. Only when the user asks you to report something. Describe what happened and what was expected in general terms; leave out names, contact details, message text, credentials and other personal details. The report already identifies this chat, bot and run.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: [...FEEDBACK_KINDS] },
        description: {
          type: "string",
          maxLength: FEEDBACK_DESCRIPTION_MAX_LENGTH,
          description: "What went wrong or what the user suggests, without personal details.",
        },
      },
      required: ["kind", "description"],
      additionalProperties: false,
    },
  },
];
