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

## Fields

Select the fields icon in the board header to add, rename or delete fields. A field is text,
number or date, and is optional or required. A text field can offer a list of choices, one per
line, so people pick a value instead of typing it. Making a field required asks for a value to give
the tasks that have none. Tasks show their field values in the task dialog, on cards and as
table columns.

## Swimlanes

On the Kanban view, choose **Group by** and pick one or more fields to stack the board into lanes,
one per combination of values, for example **Apollo / Acme**. Lanes follow the order of the fields
you picked: choices keep their order, text sorts alphabetically, numbers by size and dates by day,
and tasks without a value come last. Select a lane's name to collapse it. Dragging a card into a
lane's column sets that status and the lane's field values. The choice lives in the address as
`?lanes=`, so a link keeps it.
