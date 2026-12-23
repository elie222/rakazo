# Tasks

> [!NOTE]
> Tasks is a Labs feature. Each account turns it on in **Settings → Labs**, or a
> self-hosted server turns it on for everyone with `TICKET_BOARD_ENABLED=true` on the API and
> worker. See [Configuration](./self-host-configuration.md).

Tasks is a shared task list and kanban board that you and your bots both work from. In a wide web
or desktop window, choose **Tasks** next to **Chats** in the navigation rail. On a narrow web
screen, choose **Tasks** from the account menu instead. In the iOS and Android apps, choose
**Tasks** in the **Apps** menu or Settings.

Select **New task**, enter a **Title**, choose a bot under **Owner**, and select **Create**.

Tasks move through **To do**, **In progress**, **In review**, **Blocked**, **Done** and
**Won't do**. Each has a title, description, owner, priority and comments. You (and your bots) can
archive and restore tasks, and filter by **All tasks**, **Open tasks**, or **Archived**. On web
and desktop, you can also switch between **Kanban** and **Table** views outside **Archived**.

Assign a task to a bot and it starts working on it. Bots can also create, update and comment on
tasks themselves. Task work stays out of your chats, but a bot that needs you still posts a card in
its chat.

## Suggestions

Choose **Suggestions** on the Tasks screen (in the task filter on mobile).
Select one of your own bots with **Private per member** conversations, choose the connected
accounts it may read, and choose **Enable suggestions**. The bot reviews unfinished work and
the selected read-only connected apps once a day. It uses your model allowance, only saves up
to five suggestions per 24 hours, and keeps at most 30 pending suggestions. A source that cannot
be read does not justify an invented suggestion. This first version supports personal
managed app connections, not shared organization credentials or arbitrary computer access.

The suggestions are yours alone; they do not create or start work on the shared board.
Each shows a proposed task, its reason, the source and a deadline if evidenced.

- **Accept** creates an unassigned task in your Space, so other members can see its contents.
- **Edit & accept** lets you change the title and description and optionally assign one of your
  shared bots. Choosing an owner starts work through the ordinary task workflow.
- **Snooze 1 day** hides the suggestion until tomorrow.
- **Dismiss** discards it. Repeated source suggestions and matching open tasks are ignored.

Choose **Pause** to stop new checks. Past suggestions remain private until accepted, dismissed
or expired. Suggestions expire after 30 days or their earlier stated deadline.

The Suggestions view currently works on web, Electron, iOS and Android. Exact does not yet
include the view.

Self-hosted operators: after **all** API and worker processes run a release supporting
Board suggestions, set `BOARD_SUGGESTIONS_ENABLED=true` on both. It is off by default to avoid
a rolling upgrade exposing a suggestion run to an older worker. Before rolling back, turn the
flag off and drain or stop any existing Board suggestion checks. The Tasks lab must also be on.
