# Autobots CLI

Chat with your [Autobots](https://github.com/sahilsaini432/autobots) bots and delegate tasks from a terminal or script.

## Install

Requires Node.js 24 or later.

```sh
npm install --global @rakazo/cli
```

## Connect to Autobots

In Autobots, open **Settings → API keys** and create a key. Run `autobots login`
and enter your Autobots server URL and API key when prompted.

```sh
autobots login
autobots bots
```

## Chat and delegate tasks

Use a bot's exact name or the ID shown by `autobots bots`. The examples use a bot
named `Research`.

```sh
autobots chat Research "Summarize this week's release notes"
autobots task create Research "Compare these three vendors and report back"
autobots task get TASK_ID
autobots task wait TASK_ID
autobots task send TASK_ID "Include pricing in the comparison"
```

Replace `TASK_ID` with the ID printed by `autobots task create`. Add `--wait` to
`task create` or `task send` to wait in the same command. Add `--json` to bot,
chat, or task commands for machine-readable output. For scripts, set
`AUTOBOTS_URL` and `AUTOBOTS_API_KEY` to override the saved login.

Run `autobots --help` for command options. See the
[Autobots API documentation](https://github.com/elie222/rakazo/blob/main/docs/bot-api.md)
for more on authentication, tasks, and callbacks.
