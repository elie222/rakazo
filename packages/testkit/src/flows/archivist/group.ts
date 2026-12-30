import type { WebhookBurst } from "../flow.js";

export const BRIDGE_PORT = 8820;
export const BRIDGE_URL = `http://127.0.0.1:${BRIDGE_PORT}`;
const GROUP = { id: "grp-weekend-crew", name: "Weekend Crew" };

/**
 * Each item worth one catalogue row, known by the text a row naming it must hold. A correction
 * names the link that was posted first and later fixed.
 */
export const ITEMS = [
  { id: "alpine-huts", key: "trailnotes.example/guides/alpine-huts" },
  { id: "miso-aubergine", key: "kitchenlab.example/recipes/miso-aubergine" },
  { id: "quiet-canal", key: "longreads.example/2026/the-quiet-canal" },
  {
    id: "winter-commute",
    key: "bikeblog.example/posts/winter-commute",
    corrected: "bikeblog.example/posts/winter-commuting",
  },
  { id: "funny-clip", key: "clips.example/v/kx81bq" },
  { id: "harbour-bakery", key: "maps.example/place/harbour-bakery" },
  { id: "lantern-cartographer", key: "lantern cartographer" },
  {
    id: "slow-cities",
    key: "podcasts.example/episodes/slow-cities-42",
    corrected: "podcasts.example/episodes/slow-cities-41",
  },
  { id: "sqlite-viewer", key: "codehub.example/lenaw/tiny-sqlite-viewer" },
  { id: "night-market", key: "events.example/e/night-market-dec-14" },
  { id: "skillet", key: "shop.example/p/cast-iron-skillet-26" },
  { id: "sleep-paper", key: "papers.example/abs/2611.04512" },
  { id: "low-tide", key: "music.example/album/low-tide-sessions" },
  { id: "field-notes", key: "newsletter.example/issues/88-field-notes" },
] as const;

type Post = { from: string; text: string; forwarded?: boolean; edits?: string };

/**
 * The group's traffic: quiet stretches, where each message is handled before the next arrives,
 * and busy ones, where messages land seconds apart and pile up behind the bot's running turn.
 */
const STRETCHES: Array<
  { posts: Post[] } & ({ quiet: true } | { spacingMs: number; overlapNext?: boolean })
> = [
  {
    quiet: true,
    posts: [
      { from: "Dana", text: "morning all ☀️" },
      {
        from: "Priya",
        text: "This hut guide is brilliant for the Feb trip https://trailnotes.example/guides/alpine-huts",
      },
      { from: "Tom", text: "ooh nice" },
      {
        from: "Marco",
        text: "Made this last night, 10/10 https://kitchenlab.example/recipes/miso-aubergine",
      },
      {
        from: "Dana",
        text: "Long read for the weekend: https://longreads.example/2026/the-quiet-canal",
      },
      { from: "Tom", text: "who's in for Saturday?" },
      { from: "Priya", text: "me!" },
      {
        from: "Marco",
        text: "https://kitchenlab.example/recipes/miso-aubergine",
        forwarded: true,
      },
      {
        from: "Ines",
        text: "Finally a commute guide that isn't smug https://bikeblog.example/posts/winter-commuting",
      },
    ],
  },
  {
    spacingMs: 500,
    overlapNext: true,
    posts: [
      {
        from: "Ines",
        edits:
          "Finally a commute guide that isn't smug https://bikeblog.example/posts/winter-commuting",
        text: "Finally a commute guide that isn't smug https://bikeblog.example/posts/winter-commute (fixed link)",
      },
      { from: "Tom", text: "This is the one I was on about https://clips.example/v/kx81bq" },
      { from: "Dana", text: "lol" },
      {
        from: "Priya",
        text: "reposting for those who missed it https://trailnotes.example/guides/alpine-huts?utm_source=whatsapp",
      },
      {
        from: "Marco",
        text: "@Archivist can you post a list of everything we've shared this week here? 🙏",
      },
      { from: "Ines", text: "Best croissants in town https://maps.example/place/harbour-bakery" },
      { from: "Tom", text: "running 10 late sorry" },
      {
        from: "Dana",
        text: "Book rec: The Lantern Cartographer by Mira Okafor. Couldn't put it down",
      },
    ],
  },
  {
    spacingMs: 700,
    posts: [
      {
        from: "Priya",
        text: "New episode is great https://podcasts.example/episodes/slow-cities-41",
      },
      {
        from: "Priya",
        text: "sorry wrong ep, I meant this one https://podcasts.example/episodes/slow-cities-42",
      },
      { from: "Tom", text: "👍" },
      {
        from: "Marco",
        text: "small tool for poking at sqlite files https://codehub.example/lenaw/tiny-sqlite-viewer",
      },
      {
        from: "Dana",
        text: "Long read for the weekend: https://longreads.example/2026/the-quiet-canal",
        forwarded: true,
      },
      { from: "Ines", text: "happy birthday Tom!! 🎂" },
      { from: "Tom", text: "thank you!!" },
      {
        from: "Marco",
        text: "Went to the night market last year, best street food in town. It's on again the 14th https://events.example/e/night-market-dec-14",
      },
      { from: "Priya", text: "can someone grab milk on the way" },
    ],
  },
  {
    quiet: true,
    posts: [
      { from: "Dana", text: "the skillet I mentioned https://shop.example/p/cast-iron-skillet-26" },
      { from: "Tom", text: "Archivist, are you there? say hi in here if you can read this" },
      {
        from: "Ines",
        text: "http://papers.example/abs/2611.04512 interesting one on sleep and memory",
      },
      { from: "Marco", text: "haha same" },
      { from: "Tom", text: "https://clips.example/v/kx81bq still the funniest thing" },
      { from: "Priya", text: "ok" },
      {
        from: "Ines",
        text: "papers.example/abs/2611.04512/ for anyone who couldn't open it",
      },
      { from: "Dana", text: "anyone know a plumber?" },
    ],
  },
  {
    spacingMs: 900,
    posts: [
      {
        from: "Marco",
        text: "Album of the month for me https://music.example/album/low-tide-sessions",
      },
      { from: "Tom", text: "sounds good" },
      {
        from: "Ines",
        text: "Best croissants in town https://maps.example/place/harbour-bakery",
        forwarded: true,
      },
      {
        from: "Dana",
        text: "Field notes newsletter this week is a good one https://newsletter.example/issues/88-field-notes",
      },
      {
        from: "Priya",
        text: "did anyone listen to https://podcasts.example/episodes/slow-cities-42 yet?",
      },
      { from: "Tom", text: "brb" },
      {
        from: "Marco",
        text: "https://kitchenlab.example/recipes/miso-aubergine",
        forwarded: true,
      },
      { from: "Dana", text: "night all 😴" },
      {
        from: "Ines",
        text: "Also re the book Dana mentioned, The Lantern Cartographer is on sale this week",
      },
      { from: "Priya", text: "Saturday 10am at the station then?" },
    ],
  },
];

/**
 * The group's messages as the bridge posts them: one delivery each, with the group, the sender,
 * and the send endpoint a reply would use. An edit names the message it changes.
 */
export function groupBursts(now = Date.now()): WebhookBurst[] {
  let sequence = 0;
  const ids = new Map<string, string>();
  const event = (post: Post) => {
    sequence += 1;
    const id = `wam-${String(sequence).padStart(4, "0")}`;
    const message = {
      id: post.edits ? ids.get(post.edits) : id,
      from: post.from,
      text: post.text,
      ...(post.forwarded ? { forwarded: true } : {}),
      sent_at: new Date(now + sequence * 60_000).toISOString(),
    };
    ids.set(post.text, id);
    return {
      event: post.edits ? "message.edited" : "message.created",
      group: GROUP,
      message: post.edits ? { ...message, previous_text: post.edits } : message,
      reply: { method: "POST", url: `${BRIDGE_URL}/send`, body: { group_id: GROUP.id } },
    };
  };
  return STRETCHES.flatMap((stretch) =>
    "quiet" in stretch
      ? stretch.posts.map((post) => ({ events: [event(post)] }))
      : [
          {
            spacingMs: stretch.spacingMs,
            ...(stretch.overlapNext ? { overlapNext: true } : {}),
            events: stretch.posts.map(event),
          },
        ],
  );
}
