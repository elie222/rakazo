# Pages

A bot can build a page for anything that reads better as a page than as a chat message, such as a
dashboard, a status board or a report. Ask for one in chat:

- "Make me a page that tracks our open deals."
- "Turn this research into a page I can share with the team."

The page appears as a card in the chat. Open it to see it full screen, with the chat below so you
can ask for changes. The bot edits the same page rather than making a new one, so a
[routine](./routines.md) can keep it up to date.

Pages can show pictures: images the bot generated, files from the chat or its computer, and
images from the web. The bot fetches a web image only from a site it could already fetch from in
that chat, so ask it to open a new site first. Each picture is redrawn as a still WebP up to 1600
pixels wide or tall and kept with the page's files, like a chat file: under `DATA_DIR`, or in
[object storage](./self-host-storage.md) when one is configured. It is shown wherever the page
is, including shared links, review and PDF, and is removed with the page. A page holds up to 24
pictures.

Ticks and notes you add on a page stay there for you, on every device. Each person a page is
shared with keeps their own, and the bot can read yours when you ask about them. On a page opened
from a link, they last until it reloads.

## Maps

A page can show places as numbered pins on a street map, coloured by category, with routes between
them. Select a pin for its name, drag to move the map, and zoom with **+** and **−** or two fingers.
Every place is also listed below the map with its details, and the list says which places have no
usable position. Streets and towns are named in the page's language where the map data has the name.

Maps need a map service [set up by the operator](./self-host-integrations.md#maps-in-pages); without
one the places are only listed. Previews, installed page apps and Rakazo Exact also show the list.

## Live data

A table, chart or card can show data from your connected apps and refresh it. The bot saves the
page with the figures it read as a snapshot, and says which read-only tool each source uses and
how often it refreshes. The snapshot shows first and stays on screen if a refresh fails.

Live data is read for whoever is looking at the page, with their own connected apps and
permissions, never the page owner's or someone else's. A person who has not connected the app, or
who cannot open the page, sees the snapshot and a prompt to connect. Each reader can refresh by
hand. On web, desktop and mobile the page also refreshes at the interval it declares: while the
page is open, the server sends that reader, and only that reader, a signal with no data in it, and
the app then reads the source again as that reader. The app ignores signals while it is hidden and after errors, so
a source is never read more often than it declares, and a page you return to catches up at once.
The page itself runs no timer. A failed refresh keeps the last value. Each app uses the signal
stream of the person using it: desktop through the installed app's own sign-in, mobile through the
signed-in session, and mobile also pauses it while the app is in the background.

- Only read-only tools run, and the tool and its arguments are fixed when the page is saved. A
  page cannot choose them while it is open. A page declares at most 8 live sources, refreshing
  every 15 seconds to 24 hours.
- Readings are not saved on the page, its revisions, share links, reviews, PDFs or exports. Each
  reading is limited to 256 KB and a reader's refreshes are rate limited.
- Pages opened from a shared link, previews, reviews and PDFs show the snapshot.
- Live data is read, and refreshed automatically, on web, desktop and mobile. Rakazo Exact shows
  the snapshot.

## Apps built on your lists

Ask a bot for something you will keep using and it can build a small app: an expense tracker, a CRM
or a trip planner. Turn on **Lists** in **Settings → Labs** first.

- "Make me an app to log what I spend each day."
- "Build a board for our deals, with contacts linked to each one."

The records are kept in a list, not in the page, so your bots and your other pages work with the
same ones. On web, desktop and mobile you can add, edit and delete records on the page, move cards
between the columns of a board, and undo a delete. A change shows up on every open copy of the page.

- The bot declares which lists and fields a page uses, and whether people may add, change or delete
  records there. The server checks this on every read and change.
- A page shows up to 8 lists, and up to 5,000 records of each.
- A page changes nothing until someone taps or clicks in it.
- Rakazo Exact does not show the records.

## Find your pages

On web and desktop, select the bot or group name at the top of the chat to open its panel.

- In a bot chat, **Pages** appears once the bot has built a page. If the preview doesn't show all
  the pages, select its **Pages** heading to see the full list.
- In a group chat, look for **Pages** in **Group settings**.

On mobile, tap the bot or group name at the top of the chat. Select **Pages** in **Profile**
for a bot chat or in **Group settings** for a group chat.

Use the menu beside a page to rename, pin or delete it.

## Share a page

Pages are private at first. To share one, choose **Share**, set it to **Anyone with the link** and
**Copy link**. Anyone with the link can view the page without signing in. Set it back to
**Only you** to turn the link off.

On web and desktop, **Download PDF** saves a copy through your browser's print dialog.

### Share with specific people

Choose **Specific people** and enter each person's verified Rakazo account email. Send the
review link, or have them open **Pages shared with you** from their account menu. They can
read the page from the revision you shared onward and join its review. Remove a person from
**Share** to revoke their access. Switching away from **Specific people** removes those grants. If someone verifies their
account after you add their address, add it again to give them access. If their account was deleted,
adding their new verified account starts access at the current revision.

### Share with everyone in your Space

Choose **Everyone in this Space** to share a page with all its members, including people who join
later. It appears in **Pages shared with you**, and stops being available to anyone who leaves.

### Let people change a page's lists

People you share with see the lists on the page, whoever owns them. **Share** names those lists.
Each person, or everyone in the Space, starts with **Can view**; pick **Can edit** to let them
change records too. Their changes are made to your list.

A page that shows lists can't be opened to anyone with the link. Sharing a list that belongs to the
whole Space with someone outside it takes a Space owner.

### Review a page

Open **Comments**, choose a section and post your comment. Each comment stays attached to the
revision you read. Open its revision to see the original section. The page owner or the person
who posted the comment can resolve or reopen it.

Use **Ask bot to revise** on an open comment on the latest revision to request a draft. The
bot receives the page and that comment. The page owner can preview and publish the draft as
a new revision. Posting a comment alone leaves the bot idle.
