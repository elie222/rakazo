export const messageMenuSymbols = [
  "reply",
  "copy",
  "react",
  "quote",
  "speak",
  "select",
  "selectMessages",
  "unread",
  "pin",
  "unpin",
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
}: {
  labels: Record<Exclude<MessageMenuSymbol, "pin" | "unpin">, string>;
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
  };
}): MessageMenuEntry[] {
  const secondary: MessageMenuEntry[] = [
    ...(include.quote ? [entry("quote", labels.quote)] : []),
    ...(include.speak ? [entry("speak", labels.speak)] : []),
    ...(include.selectMessages ? [entry("selectMessages", labels.selectMessages)] : []),
  ];
  // Order: React, Reply, Mark as unread, then Copy and Select text, then the rest, each group set off by a separator.
  const copying: MessageMenuEntry[] = [
    entry("copy", labels.copy),
    ...(include.select ? [entry("select", labels.select)] : []),
  ];
  return [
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
    ...(include.reply !== false ? [entry("reply", labels.reply)] : []),
    ...(include.unread ? [entry("unread", labels.unread)] : []),
    ...(pin ? [entry(pin.name, pin.text)] : []),
    { id: "copying", title: "", displayInline: true, subactions: copying },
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
