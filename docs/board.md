# Ticket board

> [!NOTE]
> The ticket board is a Labs feature. Each account turns it on in **Settings → Labs**, or a
> self-hosted server turns it on for everyone with `TICKET_BOARD_ENABLED=true` on the API and
> worker. See [Configuration](./self-host-configuration.md).

The board is a shared list of tickets that you and your bots both work from. In a wide web or
desktop window, choose **Board** next to **Chats** in the navigation rail. On a narrow web screen,
choose **Board** from the account menu instead. In the iOS and Android apps, choose **Board** in
Settings.

On web and desktop, select **New ticket**, enter a **Title**, choose a bot under **Owner**, and
select **Create**. On mobile, you can view tickets and change their status, but can't create
tickets from the board.

Tickets move through **To do**, **In progress**, **In review**, **Blocked**, **Done** and
**Won't do**. Each has a title, description, owner, priority and comments.

Assign a ticket to a bot and it starts working on it. Bots can also create, update and comment on
tickets themselves. Ticket work stays out of your chats, but a bot that needs you still posts a
card in its chat.

## Fields

Select the fields icon in the board header to add, rename or delete fields. A field is text,
number or date, and is optional or required. A text field can offer a list of choices, one per
line, so people pick a value instead of typing it. Making a field required asks for a value to give
the tickets that have none. Tickets show their field values in the ticket dialog, on cards and as
table columns.

## Swimlanes

On the Kanban view, choose **Group by** and pick one or more fields to stack the board into lanes,
one per combination of values, for example **Apollo / Acme**. Lanes follow the order of the fields
you picked: choices keep their order, text sorts alphabetically, numbers by size and dates by day,
and tickets without a value come last. Select a lane's name to collapse it. Dragging a card into a
lane's column sets that status and the lane's field values. The choice lives in the address as
`?lanes=`, so a link keeps it.
