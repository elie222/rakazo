import type { UserPart } from "@rakazo/chat-ui/user-markdown";
import { LinkifiedText } from "@rakazo/chat-ui/web";
import type { ComposerMention, UserMentionTarget } from "@rakazo/core";
import { splitMentionText } from "@rakazo/core";
import type { ReactNode } from "react";
import { Fragment } from "react";
import { MentionChip, mentionChipSpacing, SkillChip } from "../composer/composer-mentions";

/**
 * A sent prompt's text. Bots and everyone are drawn by the chat; the skills and other @mentions
 * the composer offered keep the chips it showed.
 */
export function SentPromptText({
  text,
  parts,
  botTargets,
  renderBot,
  composerTargets,
  agentSkills,
  onOpenPage,
}: {
  text: string;
  /** The message's Markdown formatting, when it has any. */
  parts?: (text: string) => UserPart[] | undefined;
  botTargets?: readonly UserMentionTarget[];
  renderBot: (target: UserMentionTarget, text: string, key: number) => ReactNode;
  composerTargets?: readonly ComposerMention[];
  /** Only the message's first text block starts with skill lines. */
  agentSkills?: readonly { name: string }[];
  onOpenPage?: (pageId: string) => void;
}) {
  // serializeComposerPrompt writes one leading line per selected skill.
  const chips: ReactNode[] = [];
  let offset = 0;
  while (agentSkills?.length && text[offset] === "/") {
    const newline = text.indexOf("\n", offset);
    const end = newline === -1 ? text.length : newline;
    const name = text.slice(offset + 1, end);
    if (!agentSkills.some((skill) => skill.name === name)) break;
    chips.push(<SkillChip key={offset} name={name} />);
    if (newline !== -1) chips.push("\n");
    offset = end + 1;
  }
  const body = text.slice(offset);
  const others = composerTargets?.filter((target) => target.kind !== "bot");

  function composerChips(value: string) {
    if (!others?.length || !value.includes("@")) return value;
    let end = 0;
    return splitMentionText(value, others).map((part, index) => {
      const start = end;
      end += part.text.length;
      return part.target ? (
        <MentionChip
          key={index}
          sent
          mention={part.target}
          text={part.text}
          spacing={mentionChipSpacing(value, start, end)}
        />
      ) : (
        part.text
      );
    });
  }

  return (
    <>
      {chips}
      <LinkifiedText
        parts={parts?.(body)}
        onOpenPage={onOpenPage}
        renderText={
          botTargets?.length || others?.length
            ? (run) =>
                botTargets?.length
                  ? splitMentionText(run, botTargets).map((part, index) =>
                      part.target ? (
                        renderBot(part.target, part.text, index)
                      ) : (
                        <Fragment key={index}>{composerChips(part.text)}</Fragment>
                      ),
                    )
                  : composerChips(run)
            : undefined
        }
      >
        {body}
      </LinkifiedText>
    </>
  );
}
