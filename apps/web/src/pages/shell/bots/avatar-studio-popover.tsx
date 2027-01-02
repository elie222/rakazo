import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import type { BotAvatarSet } from "@rakazo/contracts";
import { BOT_COLOR_LIST, parseWardrobe } from "@rakazo/contracts";
import {
  botLookState,
  botLookWithColor,
  botLookWithShape,
  SHIPPED_BOT_AVATAR_SHAPE_KEYS,
} from "@rakazo/core";
import { wardrobeChoices } from "@rakazo/core/illustrated-avatar";
import { avatarLabel, wardrobeSummaryLabel } from "@rakazo/i18n/avatar-label";
import {
  BotAvatar,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Disclosure,
  defaultBotAvatarValue,
  FieldError,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@rakazo/ui-web";
import { BotShapePreview } from "@rakazo/ui-web/components/ui/bot-shape-preview";
import { Button } from "@rakazo/ui-web/components/ui/button";
import { Check, Pencil, Sparkles, Upload, X } from "lucide-react";
import type { ClipboardEvent, DragEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { AvatarDownloadMenu } from "./avatar-download-menu";
import { AvatarPackPicker, CustomAvatarAction } from "./avatar-pack-picker";
import { createAvatarUpload } from "./avatar-upload";

/**
 * The shape grid and color row for a bot's look. With `organicIdentities`, the grid also offers
 * the organic body each identity draws (for a bot that has no id yet); without them, the first
 * cell restores the bot's own organic body.
 */
export function BotLookPicker({
  value,
  identity,
  organicIdentities,
  avatarSet = "organic",
  onAvatarSetChange,
  onGenerate,
  onChange,
}: {
  value: string;
  identity?: string;
  organicIdentities?: readonly string[];
  avatarSet?: BotAvatarSet;
  onGenerate?: () => void;
  onAvatarSetChange?: (set: BotAvatarSet, value: string) => void;
  onChange: (value: string, identity?: string) => void;
}) {
  const {
    photo,
    shapeIndex,
    color: currentColor,
    defaultLook: isDefaultLook,
  } = botLookState(value);
  const wardrobe = wardrobeChoices(avatarSet, value, identity ?? "");
  const wardrobeSummary = wardrobeSummaryLabel(avatarSet);

  return (
    <div className="space-y-4">
      {/* Only one bot's own editor overrides the account's set; a new bot takes the default. */}
      {onAvatarSetChange ? (
        <div className="flex items-center justify-between text-label">
          <Trans>Icon set</Trans>
          <AvatarPackPicker
            label={t`Icon set`}
            value={avatarSet}
            onChange={(next) =>
              onAvatarSetChange(next, parseWardrobe(value) ? value : defaultBotAvatarValue(value))
            }
          >
            {onGenerate ? (
              <CustomAvatarAction onClick={onGenerate}>
                <Trans>Generate a portrait</Trans>
              </CustomAvatarAction>
            ) : null}
          </AvatarPackPicker>
        </div>
      ) : null}
      {avatarSet === "organic" ? (
        <div>
          {organicIdentities ? null : (
            <div className="mb-2 text-caption text-muted-foreground">
              <Trans>Shape</Trans>
            </div>
          )}
          <div
            className={`grid place-items-center gap-2 ${organicIdentities ? "grid-cols-4 sm:grid-cols-8 sm:gap-1" : "grid-cols-3"}`}
          >
            {organicIdentities ? (
              organicIdentities.map((organicIdentity, index) => (
                <BotShapePreview
                  key={organicIdentity}
                  identity={organicIdentity}
                  label={t`Shape ${index + 1}`}
                  color={currentColor}
                  selected={isDefaultLook && identity === organicIdentity}
                  onClick={() => onChange(isDefaultLook ? value : currentColor, organicIdentity)}
                />
              ))
            ) : (
              <BotShapePreview
                identity={identity}
                label={t`Own shape`}
                color={currentColor}
                selected={isDefaultLook}
                onClick={() => {
                  if (isDefaultLook) return;
                  const next = defaultBotAvatarValue(value);
                  if (next !== value) onChange(next);
                }}
              />
            )}
            {SHIPPED_BOT_AVATAR_SHAPE_KEYS.map((key, index) => (
              <BotShapePreview
                key={key}
                shapeIndex={index}
                label={
                  organicIdentities ? t`Shape ${index + 1 + organicIdentities.length}` : undefined
                }
                color={currentColor}
                selected={shapeIndex === index}
                onClick={() => onChange(botLookWithShape(currentColor, index))}
              />
            ))}
          </div>
        </div>
      ) : null}

      <div>
        {organicIdentities ? null : (
          <div className="mb-2 text-caption text-muted-foreground">
            <Trans>Color</Trans>
          </div>
        )}
        <div className="grid grid-cols-6 place-items-center gap-2">
          {BOT_COLOR_LIST.map((color) => {
            const selected = currentColor.toLowerCase() === color.hex.toLowerCase() && !photo;
            return (
              <button
                key={color.hex}
                type="button"
                onClick={() => onChange(botLookWithColor(value, color.hex))}
                aria-label={color.name}
                aria-pressed={selected}
                className={`size-6 rounded-full border transition-transform hover:scale-110 active:scale-95 focus-visible:ring-2 focus-visible:ring-ring ${
                  selected
                    ? "scale-105 border-transparent ring-2 ring-foreground ring-offset-2 ring-offset-popover"
                    : "border-border"
                }`}
                style={{ backgroundColor: color.hex }}
              />
            );
          })}
        </div>
      </div>
      {wardrobe.length > 0 ? (
        <Disclosure
          defaultOpen={!organicIdentities}
          summary={wardrobeSummary}
          summaryClassName="text-caption text-muted-foreground"
          contentClassName="mt-3 space-y-4"
        >
          {wardrobe.map(({ key, items }) => (
            <div key={key}>
              {wardrobe.length > 1 ? (
                <div className="mb-1 text-caption text-muted-foreground">{avatarLabel(key)}</div>
              ) : null}
              <div className="grid grid-cols-7 gap-1">
                {items.map((option) => (
                  <button
                    key={option.item}
                    type="button"
                    title={avatarLabel(option.item, key)}
                    aria-label={avatarLabel(option.item, key)}
                    aria-pressed={option.selected}
                    className="grid aspect-square place-items-center rounded-lg bg-secondary/50 hover:bg-accent aria-pressed:bg-secondary aria-pressed:ring-1 aria-pressed:ring-foreground"
                    onClick={option.selected ? undefined : () => onChange(option.value)}
                  >
                    <img
                      width={33}
                      height={33}
                      alt=""
                      src={`data:image/svg+xml,${encodeURIComponent(option.art)}`}
                    />
                  </button>
                ))}
              </div>
            </div>
          ))}
        </Disclosure>
      ) : null}
    </div>
  );
}

export interface AvatarStudioPopoverProps {
  isPrimary?: boolean;
  value: string;
  name?: string;
  identity?: string;
  status?: string;
  avatarSet?: BotAvatarSet;
  size?: number;
  onChange: (value: string, avatarSet?: BotAvatarSet) => void;
  disabled?: boolean;
  /** Asks the bot for pictures of itself in its chat; offered when its bots can make images. */
  onGenerate?: () => void;
}

export function AvatarStudioPopover({
  isPrimary,
  value,
  name,
  identity,
  status,
  avatarSet = "organic",
  size = 72,
  onChange,
  disabled = false,
  onGenerate,
}: AvatarStudioPopoverProps) {
  const [open, setDialogOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"bot" | "upload">("bot");
  const [dragOver, setDragOver] = useState(false);
  const [draft, setDraft] = useState({ value, avatarSet });
  const [uploadFailed, setUploadFailed] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [upload] = useState(createAvatarUpload);
  useEffect(() => upload.cancel, [upload]);

  function setOpen(next: boolean) {
    if (!next) upload.cancel();
    setDialogOpen(next);
  }

  function openStudio() {
    setDraft({ value, avatarSet });
    setUploadFailed(false);
    setOpen(true);
  }

  function save() {
    upload.cancel();
    const valueChanged = draft.value !== value;
    const setChanged = draft.avatarSet !== avatarSet;
    if (valueChanged || setChanged) {
      onChange(draft.value, setChanged ? draft.avatarSet : undefined);
    }
    setOpen(false);
  }

  function generatePortrait() {
    setOpen(false);
    onGenerate?.();
  }

  function cancelUpload() {
    upload.cancel();
    setUploadFailed(false);
  }

  function restoreDefaultAvatar() {
    cancelUpload();
    setDraft((current) => {
      const next = defaultBotAvatarValue(current.value);
      return next === current.value ? current : { ...current, value: next };
    });
  }

  function processImageFile(file: File) {
    setUploadFailed(false);
    upload.processImageFile(
      file,
      (image) => setDraft((current) => ({ ...current, value: image })),
      () => setUploadFailed(true),
    );
  }

  function handleDrop(event: DragEvent<HTMLButtonElement>) {
    event.preventDefault();
    setDragOver(false);
    const file = event.dataTransfer.files?.[0];
    if (file) processImageFile(file);
  }

  function handlePaste(event: ClipboardEvent<HTMLButtonElement>) {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item?.type.startsWith("image/")) continue;
      const file = item.getAsFile();
      if (file) {
        processImageFile(file);
        break;
      }
    }
  }

  return (
    <>
      <AvatarDownloadMenu name={name}>
        <button
          type="button"
          disabled={disabled}
          onClick={openStudio}
          className="group relative cursor-pointer rounded-2xl outline-none transition-transform hover:scale-[1.03] focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={t`Customize bot avatar`}
          data-testid="avatar-studio-trigger"
        >
          <BotAvatar
            isPrimary={isPrimary}
            color={value}
            identity={identity}
            size={size}
            status={status}
            avatarSet={avatarSet}
          />
          <div
            className={`absolute ${isPrimary ? "-left-1" : "-right-1"} -bottom-1 flex size-6 items-center justify-center rounded-full border-2 border-background bg-secondary text-foreground shadow-md opacity-0 transition group-hover:scale-110 group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none)]:opacity-100`}
          >
            <Pencil size={12} strokeWidth={2.2} />
          </div>
        </button>
      </AvatarDownloadMenu>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          showCloseButton={false}
          className="max-h-[90dvh] overflow-y-auto w-[380px] max-w-full gap-4 rounded-3xl p-5 sm:max-w-[380px]"
          data-testid="avatar-studio"
        >
          <DialogHeader className="flex-row items-center justify-between space-y-0">
            <DialogTitle className="text-body font-semibold tracking-tight">
              <Trans>Avatar Studio</Trans>
            </DialogTitle>
            <DialogDescription className="sr-only">
              <Trans>Choose a bot shape, color, or upload an image</Trans>
            </DialogDescription>
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-full text-muted-foreground"
              aria-label={t`Close`}
            >
              <X size={16} />
            </Button>
          </DialogHeader>

          <div className="flex flex-col items-center justify-center py-2">
            <AvatarDownloadMenu name={name}>
              <BotAvatar
                isPrimary={isPrimary}
                color={draft.value}
                identity={identity}
                size={92}
                status={status}
                avatarSet={draft.avatarSet}
              />
            </AvatarDownloadMenu>
          </div>

          <Tabs
            value={activeTab}
            onValueChange={(next) => {
              cancelUpload();
              setActiveTab(next as "bot" | "upload");
            }}
            className="gap-4"
          >
            <div className="flex items-center justify-between border-b border-border pb-1">
              <TabsList className="rounded-full">
                <TabsTrigger value="bot" className="rounded-full px-3 text-label">
                  <Trans>Bot</Trans>
                </TabsTrigger>
                <TabsTrigger value="upload" className="rounded-full px-3 text-label">
                  <Trans>Upload</Trans>
                </TabsTrigger>
              </TabsList>

              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={restoreDefaultAvatar}
                className="text-label text-muted-foreground"
              >
                <Trans>Use default</Trans>
              </Button>
            </div>

            <TabsContent value="bot" className="pt-1" data-testid="avatar-studio-bot-tab">
              <BotLookPicker
                value={draft.value}
                identity={identity}
                avatarSet={draft.avatarSet}
                onChange={(next) => setDraft((current) => ({ ...current, value: next }))}
                onGenerate={onGenerate && generatePortrait}
                onAvatarSetChange={(set, next) => setDraft({ value: next, avatarSet: set })}
              />
            </TabsContent>
            <TabsContent value="upload">
              <button
                type="button"
                aria-label={t`Image upload area`}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
                onPaste={handlePaste}
                onClick={() => fileInputRef.current?.click()}
                className={`flex w-full flex-col items-center justify-center rounded-xl border border-dashed p-6 text-center transition-colors ${
                  dragOver
                    ? "border-primary bg-primary/10"
                    : "border-border bg-muted hover:border-foreground/30"
                }`}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    // Choosing the same file again tries it again.
                    event.target.value = "";
                    if (file) processImageFile(file);
                  }}
                />
                <div className="mb-2 grid size-10 place-items-center rounded-full bg-secondary text-muted-foreground">
                  <Upload size={18} strokeWidth={1.8} />
                </div>
                <p className="text-body-sm font-medium text-muted-foreground">
                  <Trans>Drag, drop, or paste an image</Trans>
                </p>
                <span className="mt-3 rounded-lg bg-secondary px-3 py-1.5 text-label font-medium text-foreground">
                  <Trans>Choose file</Trans>
                </span>
              </button>
              <FieldError className="mt-2">
                {uploadFailed ? <Trans>Could not open image</Trans> : null}
              </FieldError>
            </TabsContent>
          </Tabs>

          <DialogFooter className="border-border sm:justify-end">
            {activeTab === "upload" && onGenerate ? (
              <Button variant="ghost" size="sm" type="button" onClick={generatePortrait}>
                <Sparkles size={14} />
                <Trans>Generate</Trans>
              </Button>
            ) : null}
            <Button variant="secondary" size="sm" type="button" onClick={save}>
              <Check size={14} />
              <Trans>Save</Trans>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
