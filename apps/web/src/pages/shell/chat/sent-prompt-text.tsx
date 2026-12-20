import { LinkifiedText } from "@rakazo/chat-ui/web";
import type { ComposerMention } from "@rakazo/core";
import { splitMentionText } from "@rakazo/core";
import type { ReactNode } from "react";
import { MentionChip, mentionChipSpacing, SkillChip } from "../composer/composer-mentions";

/** A sent prompt's text, with its skills and @mentions drawn as the chips the composer showed. */
export function SentPromptText({
  text,
  mentionTargets,
  agentSkills,
  onOpenPage,
}: {
  text: string;
  mentionTargets?: readonly ComposerMention[];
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
  return (
    <>
      {chips}
      <LinkifiedText
        onOpenPage={onOpenPage}
        renderText={
          mentionTargets && text.includes("@")
            ? (value) => {
                let end = 0;
                return splitMentionText(value, mentionTargets).map((part, index) => {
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
            : undefined
        }
      >
        {text.slice(offset)}
      </LinkifiedText>
    </>
  );
}
