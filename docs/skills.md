# Skills

A skill is written know-how a bot follows for a specific task, such as how you want expenses filed
or how to publish a blog post.

## Use a skill

Bots pick up the right skill on their own when a task matches it. To use one explicitly, type **/**
at the start of a message and choose it.

## Your skills library

Open the account menu (your avatar at the bottom of the sidebar) and choose **Skills**.

- **Your skills** lists skills you or your bots have saved.
- **Plugins** lists skill sets you've added from plugins.
- **Browse** finds ready-made skills. Open one and choose **Add skills**.

Skills you add are available to all your bots. Choose **New skill** to write one yourself: a name,
a short description of when to use it, and the steps.

## Import skills

Choose **Add** → **Import skills** on web or desktop, or **Import skills** on mobile.
Choose **Upload ZIP** for a local archive, or enter an HTTPS source and choose **Preview**.

- GitHub and GitLab.com accept a project URL or a folder link such as
  `https://gitlab.com/group/team/project/-/tree/main/skills`. For self-managed GitLab,
  use the HTTPS clone URL ending in `.git` or a `/-/tree/` link when the instance is
  at the host root. Folder links use single-segment branches or tags. For GitLab
  mounted under a URL prefix, use a direct ZIP archive URL or upload the ZIP.
  A prefix and a nested group look identical in a clone URL.
- For private sources, enter a read-only access token in **Access token**. Use GitHub
  Contents read permission, GitLab `read_api`, or a bearer token for a trusted store.
  Check the destination before sending a token. Rakazo clears it after the request.
- **Save store** remembers a URL in your account. Choose the saved URL to load its latest
  catalog, or **Forget store** to remove it. URLs must be free of credentials, query
  parameters and fragments. The server must be publicly reachable over HTTPS on port 443.
  For an internal server, download the ZIP locally and upload it instead.

A store can serve a ZIP with one or more `SKILL.md` files or a JSON catalog like this one.

```json
{
  "skills": [
    {
      "content": "---\nname: Daily brief\ndescription: Summarize today's work\n---\nList decisions and open questions."
    }
  ]
}
```

Review each skill's full text and choose **Add skill**. This saves an editable copy.
The source can contain up to 100 skills and 2 MiB of instructions, with up to 100,000
characters per skill. The download or upload limit is 8 MiB for the whole archive,
including when selecting a folder. Imports read only `SKILL.md`. Scripts, companion
files and plugin integrations are excluded. Use **GitHub plugin** for the existing
public GitHub plugin and bulk catalog installer.

## Share skills across a server

In **Admin** → **Shared skills**, preview a source as above. Review the instructions for
private information before choosing **Publish for everyone**. All current and future
accounts can read and use the published copy. They cannot see the admin's saved stores
or access token. Personal, organization and plugin skills with the same name take
precedence. Built-in names are reserved. To limit chat context, the server accepts up to
100 shared skills with 8,000 characters across all their names and descriptions. Shared skills stay on this server when a
Space is transferred. Channels and team chats classified as non-owner runs keep
their built-in-only catalog because participants can include people outside the
instance. Routines using the owner's computer keep their approved instructions.

Open a published skill and choose **Unpublish** to withdraw it for everyone. Publish
a new copy to change its instructions. Saved copies and prior chat messages are independent.

## Bots save skills too

After a multi-step task, ask the bot to "save that as a skill". It writes the skill so it, and your
other bots, can repeat the task next time. A skill a bot saves stays in the [space](./spaces.md) it
was made in.

## Teach a task by showing it

Some tasks are easier to show than describe.

1. In the bot's chat, select its name in the header to open the bot panel. Under **Computer**,
   choose **Open** on the preview (shown on hover or keyboard focus), or **Wake** if it is asleep.
2. Choose **Teach a task** and describe the result you will demonstrate, such as "Export this week's
   list from the CRM and drop it in the shared folder".
3. Choose **Start recording** and do the task on the bot's screen. The bot watches but does not act.
   Type passwords with **Protected input** so they are not recorded.
4. Choose **Stop teaching**.

The bot posts a **Draft skill** card with the steps it learned, when to use them, what to check, and
when to ask you first. Edit anything that's off, then choose **Save**. **Test** runs it once, and
**Add to routine** puts it on a schedule.

Teach a task is available on the web and desktop apps, not on mobile.
