import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  BotSecretName,
  botSecretDestinationSchema,
  GenerateSecretInput,
  LOGIN_FIELD_LIMIT,
  MEMORY_INDEX_PATH,
  MoneyInputSchema,
  PAGE_ICON_COLORS,
  PAGE_LIST_MAX_LIMIT,
  ProductsInputSchema,
  SecretAskPurpose,
  SecretHttpRequest,
} from "@rakazo/contracts";
import { botMemoryBudget } from "@rakazo/core/node/bot-memory-limit";
import { z } from "zod";
import {
  SUGGEST_TEAM_LEARNING_CONTENT_DESCRIPTION,
  SUGGEST_TEAM_LEARNING_DESCRIPTION,
} from "../memory/memory-suggestions.prompt.js";
import { messageUserMaxLength } from "../runs/lifecycle/user-progress.js";
import { allowPrivateHttpSecretOrigins } from "../secrets/bot-secrets.js";

const memoryEntryUntil = z
  .string()
  .optional()
  .describe(
    "For an instruction or state the user set for a period: the last date it holds (YYYY-MM-DD) or the event that ends it. Omit for lasting facts.",
  );
const memoryEntryOldText = (action: string) =>
  z
    .string({ error: `${action} needs old_text, the entry to change.` })
    .min(1, `${action} needs old_text, the entry to change.`);
const replaceContentError =
  "replace needs content, the entry's new text. Use remove to drop an entry.";

export const RememberInputSchema = z.object({
  operations: z
    .array(
      z.discriminatedUnion("action", [
        z.object({
          action: z.literal("add"),
          content: z.string({ error: "add needs content." }).min(1, "add needs content."),
          until: memoryEntryUntil,
        }),
        z.object({
          action: z.literal("replace"),
          old_text: memoryEntryOldText("replace"),
          content: z
            .string({ error: replaceContentError })
            .min(1, replaceContentError)
            .describe("The entry's new text."),
          until: memoryEntryUntil,
        }),
        z.object({ action: z.literal("remove"), old_text: memoryEntryOldText("remove") }),
      ]),
    )
    .min(1),
  path: z
    .string()
    .optional()
    .describe(`Another existing memory document to edit. Defaults to ${MEMORY_INDEX_PATH}.`),
  shared: z
    .boolean()
    .optional()
    .describe(
      "Edit the Space's shared memory, read by every bot here: rules, decisions and facts about the user or team that all bots should follow. Your own role and how you work stay in yours.",
    ),
});

// The owner flag can land in process.env after static imports run (loadRootEnv
// parses .env once the entry module is already executing), so the model-facing
// surface is built lazily on first tool access instead of at module scope.
let secretAskSurface:
  | {
      description: string;
      inputSchema: ConnectorTool["inputSchema"];
    }
  | undefined;
function secretAskToolSurface() {
  const allowPrivateHttpOrigins = allowPrivateHttpSecretOrigins();
  secretAskSurface ??= {
    description: `Collect a credential in a masked field. credential saves a named credential for this bot and user at one ${
      allowPrivateHttpOrigins
        ? "HTTPS origin, or, for API credentials only, a private LAN HTTP origin"
        : "HTTPS origin"
    }; connectionId collects a one-use connector code. Names start with a lowercase letter and use lowercase letters, digits, hyphens or underscores (max 64). A website login the user wants saved, including one without a password such as ID number and Phone: auth {type:"login"}, the HTTPS origin of the sign-in form's page or frame, and fields with the labels the site uses (default Username and Password); browser_act fill_secret types each by its label. Fields labeled ID, phone, email or username start visible and the rest hidden, and the user decides which are hidden; a hidden field is typed only into a password field. If a text input refuses it, ask again with replace true and tell the user which field to mark visible. If the result says saved false, the login lasts only this run: never say it was saved. A value shell commands need: auth {type:"command"}, no origin, exported as the name in upper case with hyphens as underscores (netbird-setup-key becomes $NETBIRD_SETUP_KEY); fill_secret cannot type it. auth {type:"card"} is a payment card you see only as brand, last four and expiry; {type:"contact"} is an address, phone or email named for who or where (home, mom); neither has an origin. Saved credentials and logins are reused unless replace is true. A code the site sent where you cannot read it: oneTimeCode {origin}; you never see it, browser_act fill_code types it, and a rejected or new code needs a fresh request. Never ask for credentials or codes in chat or on the screen; CAPTCHA, passkeys and other live-desktop steps need request_takeover.`,
    inputSchema: {
      oneOf: [
        {
          type: "object",
          properties: {
            label: { type: "string" },
            purpose: { type: "string", enum: SecretAskPurpose.options },
            // The input schema leaves origin optional for credentials that have no site.
            credential: z.toJSONSchema(
              botSecretDestinationSchema({ allowPrivateHttpOrigin: allowPrivateHttpOrigins }),
              { io: "input" },
            ),
            replace: {
              type: "boolean",
              description: "Ask the user to replace a saved value or a login's site.",
            },
            fields: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: LOGIN_FIELD_LIMIT,
              description:
                "For a login: the labels of the values the site signs in with, in order, such as Email and Password or ID number and Phone number.",
            },
          },
          required: ["label", "purpose", "credential"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            label: { type: "string" },
            purpose: { type: "string", enum: SecretAskPurpose.options },
            connectionId: { type: "string" },
          },
          required: ["label", "purpose", "connectionId"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            label: { type: "string" },
            purpose: { type: "string", enum: SecretAskPurpose.options },
            oneTimeCode: {
              type: "object",
              properties: {
                origin: {
                  type: "string",
                  description: "HTTPS origin of the page or frame asking for the code.",
                },
              },
              required: ["origin"],
              additionalProperties: false,
            },
          },
          required: ["label", "purpose", "oneTimeCode"],
          additionalProperties: false,
        },
      ],
    },
  };
  return secretAskSurface;
}

/** On work a teammate handed over, where the reply goes back to that teammate. */
export const messageUserFromDelegatedTurn: ConnectorTool = {
  name: "message_user",
  description: "Send a message to the user in this chat now; your turn continues.",
  inputSchema: {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
  },
};

/** Questions, messages, secrets, plots, pages and connectors. */
export const conversationTools: ConnectorTool[] = [
  {
    name: "ask_user",
    description:
      "Ask one short question. Set multiple=true for multi-select. Omit Other. Users can type. Use detail_markdown only for formatted detail. Never preview or confirm emails, messages or tool calls here. Call the tool for approval.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", maxLength: 240 },
        detail: { type: "string", maxLength: 4_000 },
        detail_markdown: { type: "boolean" },
        multiple: { type: "boolean" },
        options: {
          type: "array",
          items: { type: "string", minLength: 1, maxLength: 80 },
          minItems: 2,
          maxItems: 4,
          uniqueItems: true,
        },
      },
      required: ["question", "options"],
    },
  },
  {
    name: "message_user",
    // Read lazily: the cap comes from process.env, which may be filled after import.
    get description() {
      return `Send a short message to the user in this chat now; your turn continues. No tool logs, thinking or play-by-play. Cut off silently at ${messageUserMaxLength()} characters, so never put a report, final answer or other long content here.`;
    },
    get inputSchema() {
      return {
        type: "object",
        properties: {
          message: {
            type: "string",
            maxLength: messageUserMaxLength(),
            description: "Longer text is silently truncated.",
          },
        },
        required: ["message"],
      };
    },
  },
  {
    name: "request_secret",
    get description() {
      return secretAskToolSurface().description;
    },
    // The original schema is credential XOR connectionId. The wire schema is one
    // object, so a valid credential may also carry connectionId; the executor
    // keeps that credential and uses connectionId only when no credential was sent.
    get inputSchema() {
      return secretAskToolSurface().inputSchema;
    },
  },
  {
    name: "generate_secret",
    description:
      'Create a random password or key and save it for this bot and user; you never see the value. For a new website account, use type "login" with the sign-up site and the username, then type both into the form with browser_act fill_secret; add command: true only when a CLI also needs the password and the site offers no token or browser sign-in for it; that saves it as the command variable <name>-password too. For a value shell commands need, such as a database password you are setting up, use type "command"; it is exported like a request_secret command variable, so pass it from the environment instead of writing it out. Set rules only when the site or tool restricts characters, for example symbols: false for a value inside a URL. An existing credential is never replaced.',
    inputSchema: z.toJSONSchema(GenerateSecretInput, { io: "input" }),
  },
  {
    name: "list_secrets",
    description:
      "List saved credentials with their destinations and command variables, cards (brand, last four, expiry), contacts (all fields) and notes on when to use each. Values are never returned.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "secret_request",
    description:
      "Make an authenticated HTTPS request using a saved credential name. The backend injects authentication only at its saved origin. Redirects are rejected; response echoes of the credential are redacted. Use normal request URLs and bodies without secret placeholders. A paged response returns its Link header as links (request links.next to read on) and paging headers such as x-next-page or x-total-count in headers; when an API pages by headers, build the next page's URL by that API's rules. A missing links.next alone does not mean the list is complete. A response longer than maxChars comes back in parts: body is then that part of the response text; repeat the request with offset set to nextOffset to read on. Each part sends the request again, so the response can change between parts, and only GET can read on. To keep or edit the whole body, set saveTo to a file path on your computer: the redacted body is written there and not returned.",
    inputSchema: z.toJSONSchema(SecretHttpRequest, { io: "input" }),
  },
  {
    name: "forget_secret",
    description:
      "Remove a saved credential for this bot and user, preventing future requests from using it.",
    inputSchema: z.toJSONSchema(z.object({ name: BotSecretName })),
  },
  {
    name: "render_plot",
    description:
      'Render an Observable Plot chart and attach the PNG to chat. Pass spec with data or data_path. For example, {"spec":{"marks":[{"type":"barY","options":{"x":"quarter","y":"sales"}}]},"data_path":"sales.csv"}.',
    inputSchema: {
      type: "object",
      properties: {
        charts: {
          description:
            'Optional example lookup instead of rendering. Use a keyword such as "trend" to search or true for all examples.',
        },
        help: {
          type: "boolean",
          description: "Return the full render_plot skill guide instead of rendering.",
        },
        spec: {
          type: "object",
          description:
            "Declarative Observable Plot spec: {title?, width?, height?, x?, y?, color?, fx?, fy?, marks: [{type, options, transform?, data?}]}.",
        },
        data: {
          type: "array",
          description: "Rows as objects, shared by marks without their own data.",
        },
        data_path: {
          type: "string",
          description:
            "Workspace path of a .csv, .tsv, or .json rows file to load instead of inline data.",
        },
        path: {
          type: "string",
          description: "Output PNG path in this bot's home. Default charts/plot-<n>.png.",
        },
        attach: {
          type: "boolean",
          description: "Attach the rendered PNG to the chat (default true).",
        },
      },
    },
  },
  {
    name: "show_products",
    description:
      "Show product or hotel cards. Only show listings you found. Copy exact links (href), prices and photos (images, best first) from the source. Use [] for missing photos and omit unknown prices. For hotels set isHotel: true, price to the nightly rate and variant to known dates and guests. Set inStock: false for sold-out items. For an item already ordered, add the order's page as orderHref. The cards show only these details, so say why you picked each one in your reply.",
    inputSchema: z.toJSONSchema(ProductsInputSchema, { io: "input" }),
  },
  {
    name: "show_money",
    description: `Show a card with the user's spending, account balances or transactions. Use only figures you read from a connected finance service, never guesses, in one currency (ISO 4217 code) per card. The card adds up totals and changes itself, and in the chat shows spending past the four largest categories as one row, Other. In your reply give the main figure or finding without repeating the rows.
Spending: one period per month. If one read can cover several months, read and show the six up to the last one asked for. Otherwise only those asked for and the month before, to compare with. "to" is the last day the figures cover. Read the service's own totals if it has them. "pending" is charges not in the categories. Add "largest" transactions only if you already read them. Set "subtitle" only when the figures cover some categories: just their names, no dates. Then list the same categories in every month, 0 for none. List every category, also what the service itself calls other or leaves uncategorized, but give that one no "name".
Balances: money owed is negative.
Transactions: one row each, never added together, newest first. "subtitle" is the filter and dates.
Money out is positive, refunds and money in negative. Name an account with its last digits, such as "Gold Card ··1009", or without them when the service gives none. Write subtitles in the user's language.`,
    inputSchema: z.toJSONSchema(MoneyInputSchema, { io: "input" }),
  },
  {
    name: "save_page",
    description:
      'Save a page the user opens from the chat: a Home Screen widget, dashboard, report, tracker or comparison. Pass the page as JSX source written against the Rakazo page kit; call with {"help": true} first for the kit guide. Problems come back with line numbers and nothing is saved. To change a page, pass its pageId with edits (applied together, or not at all), full source, or data to refresh only its page-sources values; pass only pageId to read its current source. A result with sharedByLink is a page the user shared: anyone with its link sees each save at once. A read also returns readerState: what the user set on the page controls that save.',
    inputSchema: {
      type: "object",
      properties: {
        help: { type: "boolean", description: "Return the page kit guide instead of saving." },
        list: {
          type: "boolean",
          description: `List up to ${PAGE_LIST_MAX_LIMIT} matching pages with their pageIds, newest first.`,
        },
        query: {
          type: "string",
          description: "When listing pages, search by part of the title.",
        },
        cursor: {
          type: "object",
          description: "Pass nextCursor from the previous page list with the same query.",
          properties: { pageId: { type: "string" }, updatedAt: { type: "string" } },
          required: ["pageId", "updatedAt"],
        },
        pageId: { type: "string", description: "The page to read or update." },
        title: { type: "string", description: "Page title; required for a new page." },
        source: { type: "string", description: "The whole page as JSX." },
        edits: {
          type: "array",
          description: "Changes to the current source; each find must occur exactly once.",
          items: {
            type: "object",
            properties: { find: { type: "string" }, replace: { type: "string" } },
            required: ["find", "replace"],
          },
        },
        data: {
          type: "object",
          description:
            "New snapshots for sources the page declares, by page-sources id. Updates figures and rows without touching the layout, such as from a routine.",
          additionalProperties: true,
        },
        icon: {
          type: "string",
          description: "The page's app icon: one of the kit's icon names. Set it on a new page.",
        },
        iconColor: { type: "string", enum: [...PAGE_ICON_COLORS] },
        pin: {
          type: "boolean",
          description: "Pin or unpin the page in the user's sidebar.",
        },
        images: {
          type: "object",
          description:
            'Pictures to keep with the page, each shown in the source as "image:<name>". Map each name to an http(s) address, a chat file\'s artifactId or a path on your computer. Later saves keep the ones the source still shows.',
          additionalProperties: { type: "string" },
        },
      },
    },
  },
  {
    name: "add_mcp_server",
    description:
      "Connect a remote MCP tool server to this Space when the user asks you to add one and provides the details (URL, optional token/headers) or find_tool returned a server. The server is created immediately and an approval card appears in the chat; its tools reach you once the user approves it there. Do not invent endpoints; only use details the user provided or find_tool returned. Local (stdio) servers can only be added by an admin in Settings.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: 'Display name, e.g. "Brex".' },
        transport: {
          type: "string",
          enum: ["streamable_http", "sse"],
          description: "streamable_http for modern HTTP servers, sse for legacy HTTP servers.",
        },
        endpoint: {
          type: "string",
          description: "HTTPS URL of the remote MCP server.",
        },
        headers: {
          type: "object",
          description: 'HTTP headers for remote transports, e.g. {"Authorization": "Bearer ..."}.',
        },
        secret: {
          type: "string",
          description: "Static access token, equivalent to an Authorization: Bearer header.",
        },
        assign_to_self: {
          type: "boolean",
          description:
            "Assign the server to you so its tools are usable in this conversation (default true).",
        },
      },
      required: ["name", "transport", "endpoint"],
    },
  },
  {
    name: "remove_mcp_server",
    description:
      "Remove one of the user's remote MCP tool servers from this Space when they ask, along with its saved credentials. Local (stdio) servers are removed in Settings.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The server's display name." },
      },
      required: ["name"],
    },
  },
  {
    name: "remember",
    // Read lazily: the limit comes from process.env, which may be filled after import.
    get description() {
      const { limit, unit } = botMemoryBudget();
      const allowance = unit === "byte" ? `${limit / 1024} KB` : `${limit}-character`;
      return `Save lasting facts before replying, including those given only to complete a task. Write one short fact per entry. To replace, supply old_text and new content. Record a decision as it now stands, not a dated log of who approved what when; when memory holds such a log, replace all of it with the current state; keep long approved text in a file and its path here. Skip pending work, promises and one-time details. Keep lasting results such as where work was saved. Operations apply all or none, and the ${allowance} limit counts only the result, so one call can make room and add: remove what ended or is outdated, merge duplicates, rewrite dated histories as how things now stand, or move detail to a file, rather than abbreviating.`;
    },
    inputSchema: z.toJSONSchema(RememberInputSchema, { io: "input" }),
  },
  {
    name: "delete_shared_memory",
    description:
      "Delete a Space shared memory document when the user asks. MEMORY.md cannot be deleted; edit it with remember instead.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Document name, for example team.md." },
      },
      required: ["path"],
    },
  },
  {
    name: "suggest_team_learning",
    description: SUGGEST_TEAM_LEARNING_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: SUGGEST_TEAM_LEARNING_CONTENT_DESCRIPTION },
      },
      required: ["content"],
    },
  },
];
