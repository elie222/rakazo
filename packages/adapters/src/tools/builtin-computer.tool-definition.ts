import type { ConnectorTool } from "@rakazo/adapter-kit";
import { PURCHASE_CARD_FIELDS } from "@rakazo/contracts";
import { BROWSER_ACT_KINDS } from "../browser/browser-tools.js";

export const connectRemoteApp: ConnectorTool = {
  name: "connect_app",
  description:
    "Show a connection card, then wait. Use an app name or ID for sign-in, retry or another account, or a remote MCP URL supplied by the user or find_tool. A saved connection does not prove access.",
  inputSchema: {
    type: "object",
    properties: {
      app: { type: "string", minLength: 1, maxLength: 2048 },
      name: { type: "string", description: "Optional server label." },
      transport: { type: "string", enum: ["streamable_http", "sse"] },
    },
    required: ["app"],
    additionalProperties: false,
  },
};

const attachFileTool = {
  name: "attach_file",
  description:
    "Attach a workspace file from this bot's home to the chat for the user to see. Read a file you did not make before attaching it, and say plainly if it does not hold what the user expects. Give anything meant to be viewed on its own, such as an HTML page or document, a name (title) and a one-line description; skip them for a log or export. Attaching again with the exact same name makes a new version of that artifact; a different name starts a new one.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      name: { type: "string" },
      description: { type: "string" },
    },
    required: ["path"],
  },
} satisfies ConnectorTool;

export const attachFileWithScreenshot: ConnectorTool = {
  ...attachFileTool,
  description: `${attachFileTool.description} screenshot true with no path attaches a fresh screenshot of this bot's display, only when the user asks or needs to see the screen; everyone with access sees all of it, so check it is safe to share.`,
  inputSchema: {
    ...attachFileTool.inputSchema,
    properties: {
      ...attachFileTool.inputSchema.properties,
      screenshot: { type: "boolean", const: true, description: "Only without path." },
    },
    required: [],
    oneOf: [{ required: ["path"] }, { required: ["screenshot"] }],
  },
};

const SHELL_DESCRIPTION =
  "Run a command on this bot's computer. cwd defaults to the bot's folder on a Team Computer and the workspace root on a Private Computer. Tell the user any one-time code or sign-in URL in the output. Commands stop after a few minutes, so on Linux or macOS start longer work, such as a coding agent CLI, as its own statement `nohup <command> < /dev/null > <log> 2>&1 &`, never after `&&`, and read the log.";

/** The shell description, naming the offered tool that opens this bot's screen, if any. */
export function shellDescription(screenTool: "computer_observe" | "browser_snapshot" | undefined) {
  if (screenTool === "computer_observe")
    return `${SHELL_DESCRIPTION} Graphical programs use this bot's own screen: if one can't open a display, call computer_observe to open it, then run the command again without setting DISPLAY.`;
  if (screenTool === "browser_snapshot")
    return `${SHELL_DESCRIPTION} Graphical programs use this bot's own screen, which opens with its browser: if one can't open a display, call browser_snapshot, then run the command again without setting DISPLAY.`;
  return SHELL_DESCRIPTION;
}

/** Media, computer, browser, file and desktop app tools. */
export const computerTools: ConnectorTool[] = [
  {
    name: "generate_image",
    description:
      "Generate one image from a prompt and attach it to chat. Uses the deployment media model and may incur charges. Do not retry failed submissions automatically.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 4000 },
        use_attached_images: {
          type: "boolean",
          description: "Edit the attached pictures; the first is the one to change.",
        },
        images: {
          type: "array",
          description:
            "Pictures to edit instead, each a chat file's artifactId or a path on your computer; the first is the one to change.",
          items: { type: "string", minLength: 1 },
          maxItems: 4,
        },
      },
      required: ["prompt"],
    },
    readOnly: false,
  },
  {
    name: "generate_video",
    description:
      "Submit a video from a prompt (may incur charges). Set durationSeconds for a requested length. Do not claim an exact runtime without verifying the output. It is attached to the chat when ready, without polling; pass jobId only to check progress. Do not resubmit failed or uncertain jobs automatically.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 4000 },
        durationSeconds: { type: "integer", minimum: 1 },
        referenceImage: {
          type: "string",
          minLength: 1,
          description:
            "Only when asked to animate a picture, give its exact filename from the current attachments. Requires a compatible video model.",
        },
        jobId: { type: "string", minLength: 1, maxLength: 200 },
      },
    },
    readOnly: false,
  },
  {
    name: "computer_observe",
    description:
      "Capture the current screen of this bot's computer. Returns frame metadata and an image. Observe before coordinate-based actions and whenever another actor may have changed the desktop.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "computer_act",
    description:
      "Perform up to 24 ordered desktop actions on this bot's computer and return the resulting screen. Batch only predictable actions; stop before an outcome you need to inspect. focus raises an application's window, launching it if absent. scroll turns the wheel at x,y (else at the pointer); amount 1-20 notches, default 3.",
    inputSchema: {
      type: "object",
      properties: {
        actions: {
          type: "array",
          items: {
            oneOf: [
              {
                type: "object",
                properties: {
                  kind: { type: "string", enum: ["focus"] },
                  application: { type: "string", minLength: 1, pattern: "\\S" },
                  uri: { type: "string" },
                },
                required: ["kind", "application"],
              },
              {
                type: "object",
                properties: {
                  kind: {
                    type: "string",
                    enum: ["click", "move", "down", "up", "type", "key", "scroll", "wait"],
                  },
                  x: { type: "number" },
                  y: { type: "number" },
                  button: { type: "string", enum: ["left", "right"] },
                  double: { type: "boolean" },
                  text: { type: "string" },
                  key: { type: "string" },
                  modifiers: { type: "array", items: { type: "string" } },
                  direction: { type: "string", enum: ["up", "down", "left", "right"] },
                  amount: { type: "number" },
                  ms: { type: "number" },
                  application: { type: "string" },
                  uri: { type: "string" },
                },
                required: ["kind"],
              },
            ],
          },
        },
        observe: { type: "boolean" },
        settle_ms: { type: "number" },
      },
      required: ["actions"],
    },
  },

  {
    name: "browser_navigate",
    description:
      'Open a URL in the page browser on this bot\'s computer and return the page like browser_snapshot, or for a file download its saved path in downloads. Prefer this over pixel clicks for web pages. If the result includes fallback:"computer_act", use computer_act on the desktop browser instead.',
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "http(s) URL to open." },
      },
      required: ["url"],
    },
  },
  {
    name: "browser_snapshot",
    description:
      "Capture the current page as text with element refs (e1, e2, …) for browser_act. A line says when text or controls were cut off; query lists only controls whose name, label or nearby text match, from the whole page. Prefer this over computer_observe for web pages. If loading is true, snapshot again before deciding what the page shows. If fallback is computer_act, use the desktop tools instead.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 200 },
      },
    },
    readOnly: true,
  },
  {
    name: "browser_act",
    description: `Interact with the current page by ref from browser_snapshot and return the updated page. Actions: click (real mouse click), fill (text or dropdown option label/value), type (keystrokes; omit ref to type into the focused field), scroll (direction up/down/left/right and pixel amount, or ref to scroll an element into view), press (keyboard key such as Enter, Escape, Tab, ArrowDown), wait (ms up to 5000), upload (attach files to a file input), fill_secret (type one field of a saved login by label, only on its sites), fill_card (type an approved purchase's or saved card; leave out ref to find payment-frame fields), fill_code (oneTimeCode or authenticatorCode), fill_pay_token (approved pay token; no ref). Downloads and PDFs are listed in downloads. If the result includes fallback:"computer_act", use computer_act instead.`,
    inputSchema: {
      type: "object",
      properties: {
        actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: [...BROWSER_ACT_KINDS],
              },
              ref: {
                type: "string",
                description:
                  "Element ref from browser_snapshot. Required for click, fill, upload, fill_secret, fill_code; optional for type, scroll, fill_card.",
              },
              text: {
                type: "string",
                description: "Text for fill or type.",
              },
              direction: {
                type: "string",
                enum: ["up", "down", "left", "right"],
                description: "Scroll direction for scroll (default down).",
              },
              amount: {
                type: "number",
                description: "Scroll distance in pixels for scroll (default 600, max 5000).",
              },
              key: {
                type: "string",
                description: "Key name for press (e.g. Enter, Escape, Tab, ArrowDown).",
              },
              ms: {
                type: "number",
                description: "Milliseconds to wait for wait (default 500, max 5000).",
              },
              paths: {
                type: "array",
                items: { type: "string" },
                description: "Files to attach, for upload.",
              },
              secret: {
                type: "string",
                description:
                  "Saved login name for fill_secret, or for fill_code to type that login's authenticator code.",
              },
              purchase: {
                type: "string",
                description: "Approved purchase id for fill_card or fill_pay_token.",
              },
              card: {
                type: "string",
                description: "Saved card for fill_card, with site; each call asks the user.",
              },
              site: {
                type: "string",
                description: "Checkout's HTTPS origin.",
              },
              field: {
                type: "string",
                description: `The login field's label for fill_secret (username and password also name a login's first visible and first hidden field); ${PURCHASE_CARD_FIELDS.join(", ")} for fill_card.`,
              },
            },
            required: ["kind"],
          },
        },
      },
      required: ["actions"],
    },
  },
  {
    name: "browser_run",
    description:
      "Run a Python Playwright script in this bot's live logged-in Chrome (`page` and `json` are pre-bound; default action timeout is 10s, navigation timeout 15s). Open new sites with browser_navigate first (page.goto stays on the current site). `page` covers this tab only: page.context, frames, on, route and request are not available; reach iframes with page.frame_locator, read a same-site API URL with page.goto, and open other pages with browser_navigate. Use this for multi-page, infinite-scroll or structured extraction in one call instead of many browser_act turns. Print results to stdout. Do not use for checkout/payments, saved logins, payment cards, or bypassing CAPTCHAs (use browser_act or request_takeover).",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "Python Playwright sync script using `page` and `json`.",
        },
        timeoutMs: {
          type: "integer",
          minimum: 1000,
          maximum: 60000,
          description: "Optional script timeout in ms (default 35000, max 60000).",
        },
      },
      required: ["code"],
    },
  },
  {
    name: "list_files",
    description:
      "List files and directories in this bot's home. On a Team Computer, relative paths use the bot folder; use shared/... for shared work or bots/... to inspect the Team root.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
    },
  },
  {
    name: "read_file",
    description:
      "Read a UTF-8 text file or an image from this bot's home. On a Team Computer, relative paths use the bot folder and shared/... accesses shared work. Open other binary files with open_path. Long text comes in line ranges; follow nextOffset.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "integer", description: "First line to read, 1-based." },
        limit: { type: "integer", description: "Maximum number of lines." },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description:
      "Write a UTF-8 file into this bot's home. On a Team Computer, relative paths use the bot folder; use shared/... only for work other bots should share.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  attachFileTool,
  {
    name: "shell",
    description: shellDescription("computer_observe"),
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
      },
      required: ["command"],
    },
  },
  {
    name: "user_computer_list",
    description:
      "List the user's connected, allowed computers with computerId, name, platform and bound (the computer used when computerId is omitted). Pass computerId to user_computer_shell, user_computer_observe or user_computer_act to target one explicitly.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "user_computer_shell",
    description:
      "Run a command on the user's own computer. Use only when the task needs their local files, credentials, or network. cwd defaults to their home folder and must stay inside it.",
    inputSchema: {
      type: "object",
      properties: {
        computerId: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "Id from user_computer_list. Omit to use the bound computer.",
        },
        command: { type: "string" },
        cwd: { type: "string" },
      },
      required: ["command"],
    },
  },
  {
    name: "user_computer_observe",
    description:
      "Prefer an authorized MCP tool, API or CLI. Otherwise look at one app on the user's own computer without disturbing them: opens it in the background if needed and returns its window as numbered accessibility rows ([N]) and a screenshot. query narrows the rows. Use only when the task needs an app on their computer.",
    inputSchema: {
      type: "object",
      properties: {
        computerId: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "Id from user_computer_list. Omit to use the bound computer.",
        },
        app: { type: "string", minLength: 1, maxLength: 200 },
        query: { type: "string", maxLength: 200 },
      },
      required: ["app"],
    },
  },
  {
    name: "user_computer_act",
    description:
      'Act in one app on the user\'s own computer, in the background, and return its window afterwards. Observe it first. On Mac send one action per observation, preferably a numbered control. Foreground actions need one-time consent. Stop on takeover or denial. Verify uncertain results without replaying. Other platforms accept up to 24 ordered actions. Actions: click (element, or x,y in screenshot pixels; button, double), type (text, into element or the focused field), set (value of element: a pop-up\'s choice, a field\'s whole text), key (key such as return, tab, escape, up, a; modifiers cmd, shift, option, ctrl), scroll (direction, amount, at element or x,y), menu (path from the menu bar, like ["File","New"]; use it instead of shortcuts), wait (ms). Element numbers come from the latest observation of that app.',
    inputSchema: {
      type: "object",
      properties: {
        computerId: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "Id from user_computer_list. Omit to use the bound computer.",
        },
        app: { type: "string", minLength: 1, maxLength: 200 },
        actions: {
          type: "array",
          minItems: 1,
          maxItems: 24,
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["click", "type", "set", "key", "scroll", "menu", "wait"],
              },
              element: { type: "integer", minimum: 0 },
              x: { type: "number" },
              y: { type: "number" },
              button: { type: "string", enum: ["left", "right"] },
              double: { type: "boolean" },
              text: { type: "string" },
              value: { type: "string" },
              key: { type: "string" },
              modifiers: {
                type: "array",
                items: { type: "string", enum: ["cmd", "shift", "option", "ctrl"] },
              },
              direction: { type: "string", enum: ["up", "down", "left", "right"] },
              amount: { type: "integer", minimum: 1, maximum: 20 },
              path: { type: "array", items: { type: "string" } },
              ms: { type: "integer", minimum: 0, maximum: 5000 },
            },
            required: ["kind"],
          },
        },
      },
      required: ["app", "actions"],
    },
  },
  {
    name: "open_path",
    description:
      "Open a workspace file or an http(s) URL in its default graphical application on this bot's computer and return the resulting screen.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "launch_app",
    description:
      "Launch an installed graphical application on this bot's computer, or raise its window if already open; optionally with a URI. Returns the resulting screen.",
    inputSchema: {
      type: "object",
      properties: {
        application: { type: "string" },
        uri: { type: "string" },
      },
      required: ["application"],
    },
  },
  {
    name: "request_takeover",
    description:
      "Ask the user to take over the computer screen for CAPTCHA, payment, passkeys, or other protected input request_secret cannot take. Never ask the user to paste protected values in chat.",
    inputSchema: {
      type: "object",
      properties: { reason: { type: "string" } },
      required: ["reason"],
    },
  },
  {
    name: "connect_app",
    description:
      "Show a card here to connect an app, retry sign-in or add another account, then wait for the user. A saved connection does not prove access.",
    inputSchema: {
      type: "object",
      properties: { app: { type: "string", minLength: 1, maxLength: 100 } },
      required: ["app"],
      additionalProperties: false,
    },
  },
];
