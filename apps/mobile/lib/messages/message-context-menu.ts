export const messageMenuSymbols = [
  "reply",
  "copy",
  "copyId",
  "react",
  "quote",
  "speak",
  "select",
  "selectMessages",
  "unread",
  "pin",
  "unpin",
  "placeReminder",
] as const;

export type MessageMenuSymbol = (typeof messageMenuSymbols)[number];

export type MessageMenuEntry = {
  id: string;
  title: string;
  symbol?: MessageMenuSymbol;
  displayInline?: boolean;
  subactions?: MessageMenuEntry[];
};

const reactionPrefix = "reaction:";

export function messageMenuReactionId(reaction: string): string {
  return `${reactionPrefix}${reaction}`;
}

export function messageMenuReaction(id: string): string | null {
  return id.startsWith(reactionPrefix) ? id.slice(reactionPrefix.length) : null;
}

export function buildMessageContextMenu({
  labels,
  reactions,
  include,
  pin,
  placeReminder,
}: {
  labels: Record<Exclude<MessageMenuSymbol, "pin" | "unpin" | "placeReminder">, string>;
  placeReminder?: string;
  pin?: { name: "pin" | "unpin"; text: string };
  reactions: readonly string[];
  include: {
    reply?: boolean;
    quote: boolean;
    react: boolean;
    speak: boolean;
    select: boolean;
    selectMessages?: boolean;
    unread?: boolean;
    copyId?: boolean;
  };
}): MessageMenuEntry[] {
  const secondary: MessageMenuEntry[] = [
    ...(include.quote ? [entry("quote", labels.quote)] : []),
    ...(placeReminder ? [entry("placeReminder", placeReminder)] : []),
    ...(include.speak ? [entry("speak", labels.speak)] : []),
    ...(include.select ? [entry("select", labels.select)] : []),
    ...(include.selectMessages ? [entry("selectMessages", labels.selectMessages)] : []),
    ...(include.copyId ? [entry("copyId", labels.copyId)] : []),
  ];
  return [
    ...(include.reply !== false ? [entry("reply", labels.reply)] : []),
    ...(include.unread ? [entry("unread", labels.unread)] : []),
    ...(pin ? [entry(pin.name, pin.text)] : []),
    entry("copy", labels.copy),
    ...(include.react
      ? [
          {
            ...entry("react", labels.react),
            subactions: reactions.map((reaction) => ({
              id: messageMenuReactionId(reaction),
              title: reaction,
            })),
          },
        ]
      : []),
    ...(secondary.length > 0
      ? [
          {
            id: "secondary",
            title: "",
            displayInline: true,
            subactions: secondary,
          },
        ]
      : []),
  ];
}

function entry(symbol: MessageMenuSymbol, title: string): MessageMenuEntry {
  return { id: symbol, title, symbol };
}
