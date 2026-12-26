import { Trans } from "@lingui/react/macro";
import { majorityDirection } from "@rakazo/chat-ui/text-direction";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { AskQuestion, AskQuestionAnswer } from "@rakazo/contracts";
import { askDetailIsMarkdown, questionAnswerLabels } from "@rakazo/core";
import { cn } from "@rakazo/ui-web";
import type { AskBlock } from "./AskCard";
import { ChatCard } from "./ChatCard";

/** A card with several questions once they are answered: each one with its answer. */
export function AnsweredQuestions({
  block,
  questions,
  answers,
}: {
  block: AskBlock;
  questions: AskQuestion[];
  answers: AskQuestionAnswer[];
}) {
  const markdown = askDetailIsMarkdown(block);
  return (
    <ChatCard data-testid="question-card">
      <dl className="space-y-3">
        {questions.map((asked, index) => {
          const labels = questionAnswerLabels(asked, answers[index]!).join(", ");
          return (
            <div key={index}>
              <dt className="text-body text-muted-foreground">
                <ChatMarkdown>{asked.text}</ChatMarkdown>
              </dt>
              <dd
                dir={majorityDirection(labels)}
                className={cn(
                  "mt-0.5 whitespace-pre-wrap break-words text-body-lg",
                  !labels && "text-muted-foreground",
                )}
              >
                {labels || <Trans>Skipped</Trans>}
              </dd>
            </div>
          );
        })}
      </dl>
      {block.detail ? (
        <div
          dir={majorityDirection(block.detail)}
          className={cn(
            "mt-3 max-h-72 overflow-auto break-words text-body-lg leading-[1.5] text-foreground",
            !markdown && "whitespace-pre-wrap",
          )}
        >
          {markdown ? <ChatMarkdown>{block.detail}</ChatMarkdown> : block.detail}
        </div>
      ) : null}
    </ChatCard>
  );
}
