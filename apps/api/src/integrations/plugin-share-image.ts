import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deadlineSignal } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import * as z from "zod";

const Pixels = z.number().int().nonnegative();
const MAX_RENDERED_CARDS = 200;

/** A deployment's congratulations cards and site badges, from `PLUGIN_SHARE_CARDS_URL`. */
const ShareCardsSchema = z.object({
  /** A font file the plugin's name is drawn in, and its Pango name, such as "Inter Bold 72". */
  font: z.url(),
  fontName: z.string().min(1),
  /** Each card is a background with a box left empty for the plugin's name. */
  cards: z
    .array(
      z.object({
        background: z.url(),
        x: Pixels,
        y: Pixels,
        width: Pixels,
        height: Pixels,
        color: z.string().regex(/^#[0-9a-f]{6}$/i),
      }),
    )
    .min(1),
  badges: z.array(z.object({ image: z.url(), link: z.url(), alt: z.string() })).default([]),
});

type ShareCards = z.infer<typeof ShareCardsSchema>;
type LoadedCards = ShareCards & { fontFile: string; backgrounds: Buffer[] };

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: deadlineSignal(15_000) });
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`${url} answered HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function load(url: string): Promise<LoadedCards> {
  const cards = ShareCardsSchema.parse(JSON.parse((await download(url)).toString("utf8")));
  const [fontBytes, ...backgrounds] = await Promise.all([
    download(cards.font),
    ...cards.cards.map((card) => download(card.background)),
  ]);
  // The text renderer reads its font from a file.
  const dir = await mkdtemp(join(tmpdir(), "plugin-share-"));
  const fontFile = join(dir, "font");
  try {
    await writeFile(fontFile, fontBytes);
  } catch (error) {
    await bestEffort(
      "remove plugin share font temp dir",
      rm(dir, { recursive: true, force: true }),
    );
    throw error;
  }
  return { ...cards, fontFile, backgrounds };
}

const loaded = new Map<string, Promise<LoadedCards>>();
const rendered = new Map<string, Promise<Buffer>>();

/** Reads the cards once per process; a failed read is tried again on the next request. */
function shareCards(url: string): Promise<LoadedCards> {
  let cards = loaded.get(url);
  if (!cards) {
    cards = load(url).catch((error: unknown) => {
      loaded.delete(url);
      throw error;
    });
    loaded.set(url, cards);
  }
  return cards;
}

export async function pluginShareBadges(url: string): Promise<ShareCards["badges"]> {
  return (await shareCards(url)).badges;
}

const escapeMarkup = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function renderCard(url: string, id: string, name: string): Promise<Buffer> {
  const [cards, { default: sharp }] = await Promise.all([shareCards(url), import("sharp")]);
  // A plugin always gets the same card, so an image someone shared never changes.
  const index = createHash("sha256").update(id).digest()[0]! % cards.cards.length;
  const card = cards.cards[index]!;
  // With both a width and a height, the text shrinks and wraps to fit the box.
  const text = await sharp({
    text: {
      text: `<span foreground="${card.color}">${escapeMarkup(name)}</span>`,
      fontfile: cards.fontFile,
      font: cards.fontName,
      width: card.width,
      height: card.height,
      wrap: "word",
      rgba: true,
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
  return sharp(cards.backgrounds[index])
    .composite([
      {
        input: text.data,
        left: card.x,
        top: card.y + Math.round((card.height - text.info.height) / 2),
      },
    ])
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();
}

/** The congratulations card an approved plugin's makers can share, with the plugin's name on it. */
export function renderPluginShareImage(url: string, id: string, name: string): Promise<Buffer> {
  const key = `${url}\0${id}\0${name}`;
  const cached = rendered.get(key);
  if (cached) return cached;
  const image = renderCard(url, id, name).catch((error: unknown) => {
    rendered.delete(key);
    throw error;
  });
  if (rendered.size >= MAX_RENDERED_CARDS) {
    const oldest = rendered.keys().next().value;
    if (oldest !== undefined) rendered.delete(oldest);
  }
  rendered.set(key, image);
  return image;
}
