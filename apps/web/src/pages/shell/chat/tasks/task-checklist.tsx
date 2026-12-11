import { Trans, useLingui } from "@lingui/react/macro";
import type { TaskStep } from "@rakazo/core";
import { cn } from "@rakazo/ui-web/lib/utils";
import { Check, ChevronDown } from "lucide-react";
import { useState } from "react";

/** Spinning arcs and dots, still when the reader asks for less motion. */
function StepIcon({ state }: { state: "done" | "current" | "next" }) {
  if (state === "done")
    return (
      <Check
        aria-hidden
        size={15}
        strokeWidth={2}
        className="mt-[2.5px] shrink-0 text-faint-foreground"
      />
    );
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 18 18"
      className={cn(
        "mt-[2.5px] size-[15px] shrink-0 text-faint-foreground",
        state === "current" && "motion-safe:animate-spin text-muted-foreground",
      )}
    >
      <circle
        cx="9"
        cy="9"
        r="7.25"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeDasharray={state === "current" ? "34 46" : "1.6 3.2"}
      />
    </svg>
  );
}

function StepRow({ step, className }: { step: TaskStep; className?: string }) {
  return (
    <li className={cn("flex items-start gap-2", className)} dir="auto">
      <StepIcon state={step.state} />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span
          className={cn(
            "text-body",
            step.state === "current" ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {step.text}
        </span>
        {step.note ? <span className="text-body-sm text-faint-foreground">{step.note}</span> : null}
      </span>
    </li>
  );
}

/**
 * The thread's steps: how many are done, and each one with its mark. Folded, only the step under
 * way shows; the rest slide open below the count, still for readers who ask for less motion.
 */
export function Checklist({ steps, defaultOpen }: { steps: TaskStep[]; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const done = steps.filter((step) => step.state === "done").length;
  const current = steps.find((step) => step.state === "current");
  const rest = steps.filter((step) => step !== current);
  return (
    <div data-testid="task-thread-steps">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-fit cursor-pointer items-center gap-1.5 rounded-md text-start text-body text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
      >
        <Trans>
          {done} of {steps.length} steps done
        </Trans>
        <ChevronDown
          aria-hidden
          size={14}
          strokeWidth={1.8}
          className={cn(
            "shrink-0 transition-transform duration-200 motion-reduce:transition-none",
            !open && "-rotate-90 rtl:rotate-90",
          )}
        />
      </button>
      <div
        inert={!open}
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <ol className="flex min-h-0 flex-col gap-1.5 overflow-hidden">
          {rest.map((step, index) => (
            <StepRow
              key={`${index}:${step.text}`}
              step={step}
              className={index === 0 ? "pt-2" : undefined}
            />
          ))}
        </ol>
      </div>
      {current ? (
        <ol className="pt-1.5">
          <StepRow step={current} />
        </ol>
      ) : null}
    </div>
  );
}

export function TypingDots() {
  const { t } = useLingui();
  return (
    <div
      role="status"
      aria-label={t`Working`}
      className="flex w-fit items-center gap-1.5 rounded-full bg-muted px-4 py-3.5"
    >
      {[0, 160, 320].map((delay) => (
        <span
          key={delay}
          aria-hidden="true"
          style={{ animationDelay: `${delay}ms` }}
          className="size-2 rounded-full bg-muted-foreground motion-safe:animate-[rkPulse_1.2s_ease-in-out_infinite]"
        />
      ))}
    </div>
  );
}
