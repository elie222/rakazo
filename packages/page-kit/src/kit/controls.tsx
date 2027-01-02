import { pageKitPalette } from "@rakazo/ui-tokens";
import type { ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { hostConfirmsActions, hostMessage } from "./host-messages.js";
import { openViaHost } from "./inline.js";
import { useWords } from "./labels.js";

/** The page asks the host to put text in the chat's composer; the reader still presses Send. */
const REPLY_MESSAGE = "rakazo-page:reply";
const REPLY_MAX_LENGTH = 300;

/** Only hosts with a composer beside the page mark the document; public pages have none. */
function replyAvailable(): boolean {
  return typeof document !== "undefined" && document.documentElement.hasAttribute("data-reply");
}

/** Whitespace collapsed; undefined when nothing is left or it is longer than a chat line. */
export function replyText(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length > 0 && text.length <= REPLY_MAX_LENGTH ? text : undefined;
}

function sendReply(text: string) {
  window.parent?.postMessage({ type: REPLY_MESSAGE, text }, "*");
}

const COPY_MESSAGE = "rakazo-page:copy";
const COPIED_MESSAGE = "rakazo-page:copied";
/** The app copies no more than this for a page. */
const COPY_MAX_LENGTH = 20_000;
let copies = 0;

/**
 * Copies text for the reader and resolves whether it worked. Pages have no clipboard of their
 * own: the app copies, one copy per click in the page, and says whether it could.
 */
export function copyText(value: unknown): Promise<boolean> {
  const content = text(value);
  if (!content || content.length > COPY_MAX_LENGTH) return Promise.resolve(false);
  copies += 1;
  const id = `copy-${copies}`;
  return new Promise((resolve) => {
    function answer(event: MessageEvent) {
      const data = hostMessage(event);
      if (data?.type === COPIED_MESSAGE && data.id === id) finish(data.ok === true);
    }
    function finish(ok: boolean) {
      window.removeEventListener("message", answer);
      if (timer !== undefined) clearTimeout(timer);
      resolve(ok);
    }
    // Hosts without copy support never answer. Exact answers once the reader decides.
    const timer = hostConfirmsActions() ? undefined : setTimeout(() => finish(false), 2000);
    window.addEventListener("message", answer);
    window.parent?.postMessage({ type: COPY_MESSAGE, id, text: content }, "*");
  });
}

/** A link the host may open: web and mail addresses only. */
export function linkUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return ["https:", "http:", "mailto:"].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const text = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";

function ArrowIcon() {
  return (
    <svg className="rk-arrow" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M3.5 8.5 8.5 3.5M4.5 3.5h4v4" />
    </svg>
  );
}

export function Button({
  label,
  onClick,
  variant = "quiet",
  disabled = false,
}: {
  label?: string;
  onClick?: () => void;
  variant?: "quiet" | "primary";
  disabled?: boolean;
}) {
  const name = text(label);
  if (!name) return null;
  return (
    <button
      type="button"
      className="rk-button"
      data-variant={variant === "primary" ? "primary" : undefined}
      disabled={disabled === true}
      onClick={() => onClick?.()}
    >
      {name}
    </button>
  );
}

/** Puts its text in the chat's composer for the reader to send; inert where there is no chat. */
export function ReplyButton({
  label,
  reply,
  variant = "quiet",
}: {
  label?: string;
  reply?: string;
  variant?: "quiet" | "primary";
}) {
  const name = text(label);
  if (!name) return null;
  const message = replyText(reply ?? name);
  return (
    <button
      type="button"
      className="rk-button"
      data-variant={variant === "primary" ? "primary" : undefined}
      disabled={!message || !replyAvailable()}
      onClick={() => message && sendReply(message)}
    >
      {name}
    </button>
  );
}

/** Asks the signed-in app to offer the owner a confirmation. */
export function RunRoutineButton({ label, routineId }: { label: string; routineId: string }) {
  const available =
    typeof document !== "undefined" && document.documentElement.hasAttribute("data-run-routine");
  const id = text(routineId);
  return (
    <Button
      label={label}
      disabled={!available || !id}
      onClick={() => window.parent?.postMessage({ type: "rakazo-page:run-routine", id }, "*")}
    />
  );
}

/** Copies its text, says so for a moment, and shows the text to select when copying is blocked. */
export function CopyButton({
  label,
  text: value,
  copiedLabel,
  variant = "quiet",
}: {
  label?: string;
  text?: string;
  copiedLabel?: string;
  variant?: "quiet" | "primary";
}) {
  const words = useWords();
  const name = text(label);
  const content = text(value) || name;
  const request = useRef(0);
  const [feedback, setFeedback] = useState<{
    content: string;
    name: string;
    state: "copied" | "blocked";
  } | null>(null);
  const state = feedback?.content === content && feedback.name === name ? feedback.state : "idle";
  useEffect(() => {
    setFeedback(null);
    return () => {
      request.current += 1;
    };
  }, [content, name]);
  useEffect(() => {
    if (state !== "copied") return;
    const timer = setTimeout(() => setFeedback(null), 1600);
    return () => clearTimeout(timer);
  }, [state]);
  if (!name) return null;
  return (
    <>
      <button
        type="button"
        className="rk-button"
        data-variant={variant === "primary" ? "primary" : undefined}
        onClick={() => {
          const id = ++request.current;
          setFeedback(null);
          void copyText(content).then((ok) => {
            if (request.current === id) {
              setFeedback({ content, name, state: ok ? "copied" : "blocked" });
            }
          });
        }}
      >
        {state === "copied" ? text(copiedLabel) || words.t("copied") : name}
      </button>
      {state === "blocked" ? <span className="rk-copy-fallback">{content}</span> : null}
    </>
  );
}

export function LinkButton({
  label,
  href,
  variant = "button",
  description,
}: {
  label?: string;
  href?: string;
  variant?: "button" | "text";
  /** The full name for screen readers when the label is a short verb such as "View". */
  description?: string;
}) {
  const name = text(label);
  const url = linkUrl(href);
  if (!name) return null;
  const className = variant === "text" ? "rk-link-text" : "rk-link-button";
  if (!url) return <span className={className}>{name}</span>;
  return (
    <a
      className={className}
      href={url}
      rel="noopener noreferrer"
      aria-label={text(description) || undefined}
      onClick={openViaHost}
    >
      {name}
      <ArrowIcon />
    </a>
  );
}

export function TextLink({ href, children }: { href?: string; children?: ReactNode }) {
  const url = linkUrl(href);
  if (!url) return <>{children ?? null}</>;
  return (
    <a className="rk-text-link" href={url} rel="noopener noreferrer" onClick={openViaHost}>
      {children ?? href}
      <ArrowIcon />
    </a>
  );
}

export type SelectOption = string | { value: string; label?: ReactNode };

function optionsOf(options: unknown): { value: string; label: ReactNode }[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((option) => {
    if (typeof option === "string" || typeof option === "number") {
      return [{ value: String(option), label: String(option) }];
    }
    if (option && typeof option === "object" && "value" in option) {
      const value = String((option as { value: unknown }).value);
      const label = (option as { label?: ReactNode }).label;
      return [{ value, label: label ?? value }];
    }
    return [];
  });
}

function Chevron() {
  return (
    <svg className="rk-select-chevron" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M3 4.5 6 7.5 9 4.5" />
    </svg>
  );
}

export function Select({
  label,
  options,
  value,
  onChange,
  placeholder,
  disabled = false,
}: {
  label?: string;
  options?: SelectOption[];
  value?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
}) {
  const id = useId();
  const items = optionsOf(options);
  const current = value === undefined || value === null ? undefined : String(value);
  const chosen = items.some((item) => item.value === current);
  // An empty string can be a real choice, so the placeholder needs its own value.
  const placeholderValue = `${id}placeholder`;
  return (
    <div className="rk-field" data-inline="true">
      {label ? (
        <label className="rk-field-label" htmlFor={id}>
          {label}
        </label>
      ) : null}
      <span className="rk-select">
        <select
          id={id}
          value={chosen ? current : placeholderValue}
          disabled={disabled === true}
          data-empty={!chosen || undefined}
          aria-label={label ? undefined : placeholder}
          onChange={(event) => onChange?.(event.target.value)}
        >
          {!chosen ? (
            <option value={placeholderValue} disabled>
              {placeholder ?? ""}
            </option>
          ) : null}
          {items.map((item) => (
            <option key={item.value} value={item.value}>
              {typeof item.label === "string" || typeof item.label === "number"
                ? item.label
                : item.value}
            </option>
          ))}
        </select>
        <Chevron />
      </span>
    </div>
  );
}

export function Input({
  label,
  ariaLabel,
  value,
  onChange,
  placeholder,
  type = "text",
  min,
  onSubmit,
}: {
  label?: string;
  /** Names the field when there is no visible label. A visible label wins when both are given, so the announced name never disagrees with what sighted readers see. */
  ariaLabel?: string;
  value?: string | number;
  onChange?: (value: string) => void;
  placeholder?: string;
  type?: "text" | "number" | "search" | "date" | "email" | "url" | "tel";
  min?: number;
  /** Called when the reader presses Enter. */
  onSubmit?: () => void;
}) {
  const id = useId();
  return (
    <div className="rk-field">
      {label ? (
        <label className="rk-field-label" htmlFor={id}>
          {label}
        </label>
      ) : null}
      <input
        id={id}
        className="rk-input"
        type={type}
        min={type === "number" ? min : undefined}
        step={type === "number" ? "any" : undefined}
        // The phone decimal pad has no minus key, so only a field that can't go negative gets it.
        inputMode={
          type === "number" && min !== undefined && Number(min) >= 0 ? "decimal" : undefined
        }
        value={value === undefined || value === null ? "" : String(value)}
        placeholder={placeholder}
        aria-label={label ? undefined : (ariaLabel ?? placeholder)}
        onChange={(event) => onChange?.(event.target.value)}
        onKeyDown={
          onSubmit &&
          ((event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            onSubmit();
          })
        }
      />
    </div>
  );
}

export function TextArea({
  label,
  value,
  onChange,
  placeholder,
}: {
  label?: string;
  value?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
}) {
  const id = useId();
  return (
    <div className="rk-field">
      {label ? (
        <label className="rk-field-label" htmlFor={id}>
          {label}
        </label>
      ) : null}
      <textarea
        id={id}
        className="rk-textarea"
        rows={3}
        value={value === undefined || value === null ? "" : String(value)}
        placeholder={placeholder}
        aria-label={label ? undefined : placeholder}
        onChange={(event) => onChange?.(event.target.value)}
      />
    </div>
  );
}

export function Toggle({
  label,
  ariaLabel,
  value,
  onChange,
  disabled = false,
}: {
  label?: string;
  /** Names the switch when there is no visible label; see Input for the precedence rule. */
  ariaLabel?: string;
  value?: boolean;
  onChange?: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="rk-toggle" data-disabled={disabled === true || undefined}>
      <input
        type="checkbox"
        role="switch"
        checked={value === true}
        aria-checked={value === true}
        aria-label={label ? undefined : ariaLabel}
        disabled={disabled === true}
        onChange={(event) => onChange?.(event.target.checked)}
      />
      <span className="rk-toggle-track" aria-hidden="true">
        <span className="rk-toggle-thumb" />
      </span>
      {label ? <span className="rk-toggle-label">{label}</span> : null}
    </label>
  );
}

/** Shows a recorded yes or no; the reader cannot change it. */
export function Checkbox({
  label,
  ariaLabel,
  value,
}: {
  label?: string;
  /** Names the box when there is no visible label; see Input for the precedence rule. */
  ariaLabel?: string;
  value?: boolean;
}) {
  const checked = value === true;
  return (
    <label className="rk-checkbox">
      <input
        type="checkbox"
        checked={checked}
        aria-label={label ? undefined : ariaLabel}
        disabled
        aria-readonly="true"
      />
      <span className="rk-checkbox-box" aria-hidden="true" data-checked={checked || undefined}>
        {checked ? (
          <svg viewBox="0 0 12 12">
            <path d="M2.5 6.5 5 9l4.5-6" />
          </svg>
        ) : null}
      </span>
      {label ? <span>{label}</span> : null}
    </label>
  );
}

// Control sizes are in px: they stay the same size on every screen.
export const CONTROLS_CSS = `
:root{--rk-control:${pageKitPalette.dark.controlFill};--rk-control-hover:${pageKitPalette.dark.controlHoverFill};--rk-primary:${pageKitPalette.dark.buttonFill};--rk-primary-hover:${pageKitPalette.dark.buttonHoverFill};--rk-primary-ink:${pageKitPalette.dark.buttonInk};--rk-option:${pageKitPalette.dark.optionFill};--rk-checked:${pageKitPalette.dark.checkedFill}}
[data-theme="light"]{--rk-control:${pageKitPalette.light.controlFill};--rk-control-hover:${pageKitPalette.light.controlHoverFill};--rk-primary:${pageKitPalette.light.buttonFill};--rk-primary-hover:${pageKitPalette.light.buttonHoverFill};--rk-primary-ink:${pageKitPalette.light.buttonInk};--rk-option:${pageKitPalette.light.optionFill};--rk-checked:${pageKitPalette.light.checkedFill}}
.rk-button{appearance:none;transform-origin:center;display:inline-flex;align-items:center;justify-content:center;align-self:flex-start;justify-self:start;flex:none;max-width:100%;height:28px;margin:0;padding:4px 12px;border:0;border-radius:9999px;background:var(--rk-control);color:var(--foreground);font:inherit;font-size:14px;line-height:20px;font-weight:500;letter-spacing:.1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;transition:background-color .14s,color .14s,transform .1s}
.rk-button:hover:not(:disabled){background:var(--rk-control-hover)}
.rk-button[data-variant="primary"]{background:var(--rk-primary);color:var(--rk-primary-ink)}
.rk-button[data-variant="primary"]:hover:not(:disabled){background:var(--rk-primary-hover)}
.rk-button:disabled{cursor:not-allowed;opacity:.5}
:is(.rk-section,.rk-grid,.rk-page)>.rk-button{height:24px;padding:4px 10px;font-size:12px;line-height:16px;letter-spacing:.12px}
.rk-button:focus-visible,.rk-link-button:focus-visible,.rk-link-text:focus-visible,.rk-text-link:focus-visible,.rk-select select:focus-visible,.rk-input:focus-visible,.rk-toggle input:focus-visible+.rk-toggle-track{outline:2px solid var(--ring);outline-offset:2px}
.rk-copy-fallback{display:block;max-height:8em;overflow:auto;padding:6px 8px;border-radius:8px;background:var(--rk-control);font-size:12px;line-height:16px;white-space:pre-wrap;overflow-wrap:anywhere;-webkit-user-select:all;user-select:all}
.rk-arrow{flex:none;width:12px;height:12px;margin-left:3px;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
.rk-link-button{display:flex;align-items:center;justify-content:center;width:100%;min-height:40px;padding:0 16px;border-radius:9999px;background:var(--rk-control);color:var(--foreground);font-size:14px;line-height:20px;font-weight:500;letter-spacing:.1px;text-decoration:none;transition:background-color .14s}
a.rk-link-button:hover{background:var(--rk-control-hover)}
.rk-link-text{display:inline-flex;align-self:flex-start;align-items:center;color:var(--rk-accent);font-size:14px;line-height:20px;font-weight:500;letter-spacing:.1px;text-decoration:none}
.rk-text-link{color:var(--rk-accent);font-weight:500;text-decoration:none;overflow-wrap:anywhere}
.rk-text-link .rk-arrow{display:inline-block;vertical-align:-.05em}
a.rk-link-text:hover,.rk-text-link:hover{text-decoration:underline;text-underline-offset:2px}
.rk-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.rk-field[data-inline]{display:inline-flex;justify-self:start;max-width:100%}
.rk-field-label{font-size:12px;line-height:16px;letter-spacing:.12px;color:var(--rk-secondary)}
.rk-select{position:relative;display:flex;align-items:center;max-width:100%}
.rk-select select{appearance:none;-webkit-appearance:none;width:100%;max-width:100%;height:28px;margin:0;padding:4px 28px 4px 8px;border:0;border-radius:8px;background:var(--rk-control);color:var(--foreground);font:inherit;font-size:14px;line-height:20px;letter-spacing:.1px;text-overflow:ellipsis;cursor:pointer;transition:background-color .14s}
.rk-select select:hover:not(:disabled){background:var(--rk-control-hover)}
.rk-select select[data-empty]{color:var(--rk-secondary)}
.rk-select select:disabled{cursor:not-allowed;opacity:.5}
.rk-select option{background:var(--rk-option);color:var(--foreground)}
.rk-select-chevron{position:absolute;right:8px;width:12px;height:12px;pointer-events:none;fill:none;stroke:var(--rk-secondary);stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
.rk-input{display:block;width:100%;height:28px;margin:0;padding:4px 8px;border:0;border-radius:8px;background:var(--rk-control);color:var(--foreground);font:inherit;font-size:14px;line-height:20px;letter-spacing:.1px}
.rk-input::placeholder{color:var(--rk-secondary);opacity:1}
.rk-input:is([type=date],[type=time],[type=datetime-local]){-webkit-appearance:none;appearance:none;display:flex;align-items:center;min-width:0;text-align:start}
.rk-input::-webkit-date-and-time-value{text-align:start}
.rk-input,.rk-select select{caret-color:var(--rk-accent);accent-color:var(--rk-accent)}
.rk-input::-webkit-search-cancel-button{-webkit-appearance:none}
.rk-toggle,.rk-checkbox{position:relative;display:inline-flex;align-items:center;gap:8px;font-size:14px;line-height:20px;letter-spacing:.1px}
.rk-toggle{cursor:pointer}
:is(.rk-page,.rk-section,.rk-section-body)>:is(.rk-field[data-inline],.rk-toggle,.rk-checkbox){align-self:flex-start}
.rk-toggle[data-disabled]{cursor:not-allowed;opacity:.5}
.rk-toggle input,.rk-checkbox input{position:absolute;width:1px;height:1px;margin:0;opacity:0;pointer-events:none}
.rk-toggle input{inset:0;width:100%;height:100%;pointer-events:auto;cursor:inherit}
.rk-toggle-track{position:relative;flex:none;width:32px;height:18px;border-radius:9999px;background:color-mix(in srgb,var(--foreground) 30%,transparent);transition:background-color .14s}
.rk-toggle-thumb{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:9999px;background:var(--background);transition:transform .14s}
.rk-toggle input:checked+.rk-toggle-track{background:var(--rk-primary)}
.rk-toggle input:checked+.rk-toggle-track .rk-toggle-thumb{transform:translateX(14px)}
.rk-checkbox-box{display:flex;flex:none;align-items:center;justify-content:center;width:18px;height:18px;border:1px solid color-mix(in srgb,var(--foreground) 30%,transparent);border-radius:4.5px}
.rk-checkbox-box[data-checked]{background:var(--rk-checked);border-color:color-mix(in srgb,var(--foreground) 5%,transparent)}
.rk-checkbox-box svg{width:12px;height:12px;fill:none;stroke:var(--foreground);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.rk-button:active:not(:disabled){transform:scale(.97)}
.rk-link-button:active,.rk-segmented button:active{opacity:.75}
@media (pointer:coarse){.rk-button,:is(.rk-section,.rk-grid,.rk-page)>.rk-button,.rk-select select,.rk-input,.rk-link-button{height:44px;min-height:44px}.rk-button,:is(.rk-section,.rk-grid,.rk-page)>.rk-button{padding:10px 16px;font-size:15px;line-height:20px}.rk-select select,.rk-input{font-size:16px}.rk-toggle,.rk-checkbox{min-height:44px}.rk-segmented button{min-height:44px}}
@media (prefers-reduced-motion:reduce){.rk-button,.rk-link-button,.rk-select select,.rk-toggle-track,.rk-toggle-thumb{transition:none}}
@media print{:root,[data-theme]{--rk-control:${pageKitPalette.light.controlFill};--rk-primary:${pageKitPalette.light.buttonFill};--rk-primary-ink:${pageKitPalette.light.buttonInk};--rk-checked:${pageKitPalette.light.checkedFill}}.rk-button{display:none}}
`;
