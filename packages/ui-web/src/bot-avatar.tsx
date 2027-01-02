import type { BotAvatarSet, BotColorDef } from "@rakazo/contracts";
import {
  BOT_COLOR_LIST,
  BOT_COLORS,
  isIllustratedSet,
  parseBotAvatarValue,
} from "@rakazo/contracts";
import type { AvatarEyes, LogoAvatarActivity } from "@rakazo/core";
import {
  avatarEyeRects,
  avatarIdentitySeed,
  avatarPhaseMs,
  avatarSharedTimeMs,
  botEyeTone,
  DEFAULT_BOT_AVATAR_COLOR,
  isRunWorking,
  ORGANIC_AVATAR_EYES,
  ORGANIC_AVATAR_VIEWBOX,
  organicAvatarEyeTilt,
  organicAvatarPath,
  resolvePersonaColorDef,
  SHIPPED_BOT_AVATAR_EYES,
  SHIPPED_BOT_AVATAR_SHAPE_KEYS,
  SHIPPED_BOT_AVATAR_SHAPES,
  SHIPPED_BOT_AVATAR_VIEWBOX,
  shippedBotAvatarShapePath,
} from "@rakazo/core";
import { proactiveStar } from "@rakazo/ui-tokens";
import type { ComponentProps, CSSProperties } from "react";
import { lazy, memo, Suspense, useLayoutEffect, useMemo, useState } from "react";
import { useBotAvatarActivity } from "./bot-avatar-activity.js";
import { useAvatarGaze } from "./hooks/use-avatar-gaze.js";
import { useAvatarMotionVisibility } from "./hooks/use-avatar-motion-visibility.js";
import { syncAvatarAnimations } from "./lib/sync-avatar-animations.js";
import { cn } from "./lib/utils.js";
import { drawWorkingAvatar } from "./lib/working-avatar-clock.js";
import { LogoAvatar } from "./logo-avatar.js";
import "./styles.css";

const IllustratedAvatar = lazy(() =>
  import("./illustrated-avatar.js").catch(() => ({
    default: ({ color, identity, size }: BotAvatarProps) => (
      <BotAvatar color={color} identity={identity} size={size} activity="idle" />
    ),
  })),
);

export type { BotColorDef };
export { BOT_COLOR_LIST, BOT_COLORS, DEFAULT_BOT_AVATAR_COLOR, resolvePersonaColorDef };

export const BOT_SHAPES = SHIPPED_BOT_AVATAR_SHAPES;
export const SHIPPED_SHAPE_KEYS = SHIPPED_BOT_AVATAR_SHAPE_KEYS;
const VIEWBOX = SHIPPED_BOT_AVATAR_VIEWBOX;

export const BOT_MASCOT_SHAPES = SHIPPED_SHAPE_KEYS.map(
  (k) => BOT_SHAPES[k] ?? FALLBACK_SHAPE_PATH,
);

const FALLBACK_SHAPE_PATH = BOT_SHAPES.hex ?? "";

export function parseBotAvatar(
  rawColor: string,
  _identity?: string,
): {
  color: string;
  shapeIndex?: number;
  isImage: boolean;
  imageUrl?: string;
} {
  const parsed = parseBotAvatarValue(rawColor);
  if (parsed.kind === "image") {
    return { color: "#F97316", isImage: true, imageUrl: parsed.imageUrl };
  }
  if (parsed.kind === "shape") {
    return { color: parsed.color, shapeIndex: parsed.shapeIndex, isImage: false };
  }
  return { color: parsed.kind === "color" ? parsed.color : rawColor || "#F97316", isImage: false };
}

const AVATAR_HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export function defaultBotAvatarValue(rawColor: string): string {
  const parsed = parseBotAvatar(rawColor);
  if (rawColor && !parsed.isImage && AVATAR_HEX.test(parsed.color)) return parsed.color;
  return DEFAULT_BOT_AVATAR_COLOR;
}

export interface BotAvatarProps {
  isPrimary?: boolean;
  color: string;
  avatarSet?: BotAvatarSet;
  activity?: LogoAvatarActivity;
  size?: number;
  status?: string;
  identity?: string;
  className?: string;
}

export const BotAvatar = memo(function BotAvatar(props: BotAvatarProps) {
  if (!props.isPrimary) return <AvatarFace {...props} />;
  const size = proactiveStar.size(props.size ?? 36);
  return (
    <div className="relative shrink-0 w-fit">
      <AvatarFace {...props} />
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute -right-px -bottom-px"
        width={size}
        height={size}
        viewBox={proactiveStar.viewBox}
      >
        <path
          d={proactiveStar.path}
          fill={proactiveStar.fill}
          stroke={proactiveStar.stroke}
          strokeWidth={1.5}
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
});

function AvatarFace({
  color = "#F97316",
  avatarSet,
  activity,
  size = 36,
  status,
  identity = "",
  className,
}: BotAvatarProps) {
  const isWorking = isRunWorking(status);
  const [failedImage, setFailedImage] = useState<string>();

  const parsed = useMemo(() => parseBotAvatar(color, identity), [color, identity]);
  const { imageUrl, shapeIndex } = parsed;
  const avatarColor = parsed.isImage ? DEFAULT_BOT_AVATAR_COLOR : parsed.color;
  const effectiveId = identity || avatarColor || "agent";

  const colorDef = useMemo(
    () => resolvePersonaColorDef(effectiveId, avatarColor),
    [effectiveId, avatarColor],
  );

  const portrait = isIllustratedSet(avatarSet) && parseBotAvatarValue(color).kind === "color";
  if (portrait) {
    return (
      <IllustratedPortraitAvatar
        avatarSet={avatarSet}
        color={color}
        glowColor={colorDef.hex}
        identity={effectiveId}
        size={size}
        isWorking={isWorking}
        className={className}
      />
    );
  }
  if (imageUrl && imageUrl !== failedImage) {
    return (
      <div
        className={cn("rakazo-bot-avatar relative shrink-0 select-none", className)}
        data-working={isWorking}
        style={{ width: size, height: size }}
      >
        <div className="rakazo-bot-avatar-picture relative flex h-full w-full items-center justify-center overflow-hidden rounded-full border border-border bg-secondary">
          <img
            src={imageUrl}
            alt=""
            className="h-full w-full object-cover"
            onError={() => setFailedImage(imageUrl)}
          />
        </div>
        {isWorking ? (
          <svg
            className="rakazo-bot-avatar-ring rakazo-bot-avatar-ring-working absolute pointer-events-none"
            style={{
              inset: -4,
              width: size + 8,
              height: size + 8,
            }}
            viewBox="0 0 48 48"
            fill="none"
            aria-hidden="true"
          >
            <circle
              cx="24"
              cy="24"
              r="22"
              className="stroke-status-working"
              strokeWidth="3.2"
              strokeLinecap="round"
              strokeDasharray="45 80"
            />
          </svg>
        ) : null}
      </div>
    );
  }

  if (shapeIndex === undefined && avatarSet === "rakazo") {
    const Avatar = activity === undefined ? LiveLogoAvatar : LogoAvatar;
    return (
      <Avatar
        // Another bot brings new CSS loops; a fresh avatar joins them to the shared clock.
        key={effectiveId}
        avatarValue={color ? colorDef.hex : undefined}
        identity={effectiveId}
        size={size}
        activity={activity}
        status={status}
        className={className}
      />
    );
  }
  if (shapeIndex === undefined) {
    return (
      <OrganicAvatar
        color={colorDef.hex}
        identity={effectiveId}
        size={size}
        isWorking={isWorking}
        className={className}
      />
    );
  }

  return (
    <MascotAvatar
      color={colorDef.hex}
      seed={avatarIdentitySeed(effectiveId)}
      body={shippedBotAvatarShapePath(shapeIndex)}
      viewBox={VIEWBOX}
      eyes={SHIPPED_BOT_AVATAR_EYES}
      size={size}
      isWorking={isWorking}
      className={cn("rakazo-shape-avatar", className)}
    />
  );
}

/** Illustrated sets (matte, graphic, birds) move like the original mascot while working. */
const IllustratedPortraitAvatar = memo(function IllustratedPortraitAvatar({
  avatarSet,
  color,
  glowColor,
  identity,
  size,
  isWorking,
  className,
}: {
  avatarSet?: BotAvatarSet;
  color: string;
  glowColor: string;
  identity: string;
  size: number;
  isWorking: boolean;
  className?: string;
}) {
  const moving = isWorking || size >= 32;
  const { ref, visible, reducedMotion } = useAvatarMotionVisibility<HTMLDivElement>(moving);
  const seed = avatarIdentitySeed(identity);
  const phaseMs = avatarPhaseMs(seed);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !isWorking || !visible || reducedMotion) return;
    syncAvatarAnimations(node, phaseMs);
  }, [ref, isWorking, visible, reducedMotion, phaseMs]);

  return (
    <div
      ref={ref}
      className={cn(
        "rakazo-bot-avatar rakazo-illustrated-avatar relative shrink-0 select-none",
        className,
      )}
      data-working={isWorking}
      data-paused={!visible}
      data-shape-family={seed % 10}
      style={
        {
          width: size,
          height: size,
          "--rakazo-mascot-unit": `${size / 120}px`,
        } as CSSProperties
      }
    >
      <div
        className="rakazo-illustrated-avatar-body h-full w-full"
        style={{
          filter: isWorking
            ? `drop-shadow(0 0 ${Math.max(2, Math.round(size * 0.08))}px ${glowColor})`
            : undefined,
        }}
      >
        <Suspense fallback={null}>
          <IllustratedAvatar
            animate={size >= 32 && visible && !reducedMotion}
            avatarSet={avatarSet}
            color={color}
            identity={identity}
            size={size}
          />
        </Suspense>
      </div>
    </div>
  );
});

/** Only live Rakazo consumers subscribe to public activity updates. */
function LiveLogoAvatar({
  status,
  ...props
}: ComponentProps<typeof LogoAvatar> & { status?: string }) {
  const activity = useBotAvatarActivity(props.identity ?? "", status);
  return <LogoAvatar {...props} activity={activity} />;
}

function OrganicAvatar({
  color,
  identity,
  className,
  isWorking,
  ...props
}: {
  color: string;
  identity?: string;
  size: number;
  isWorking: boolean;
  className?: string;
}) {
  const seed = avatarIdentitySeed(identity || color || DEFAULT_BOT_AVATAR_COLOR);
  return (
    <MascotAvatar
      {...props}
      isWorking={isWorking}
      color={color}
      seed={seed}
      body={organicAvatarPath(seed)}
      morph={isWorking ? organicAvatarPath(seed, 0.42) : undefined}
      viewBox={ORGANIC_AVATAR_VIEWBOX}
      eyes={ORGANIC_AVATAR_EYES}
      eyeTilt={organicAvatarEyeTilt(seed)}
      className={cn("rakazo-organic-avatar", className)}
    />
  );
}

/** A body with bar eyes that moves while its bot works; the seed picks the motion. */
const MascotAvatar = memo(function MascotAvatar({
  color,
  seed,
  body,
  morph,
  viewBox,
  eyes,
  eyeTilt = 0,
  size,
  isWorking,
  className,
}: {
  color: string;
  seed: number;
  body: string;
  morph?: string;
  viewBox: string;
  eyes: AvatarEyes;
  eyeTilt?: number;
  size: number;
  isWorking: boolean;
  className?: string;
}) {
  const { ref, visible, reducedMotion } = useAvatarMotionVisibility(true);
  // Like the logo set: an avatar too small to read as a face stays still.
  useAvatarGaze(ref, size >= 24 && !isWorking && visible && !reducedMotion, viewBoxWidth(viewBox));
  const morphMs = 4800 + (seed % 24) * 100;
  // The CSS loops take their timing from the shape family alone; this offset keeps two
  // different bots of one family from moving in unison while copies of one bot still match.
  const phaseMs = avatarPhaseMs(seed);
  useLayoutEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    // Every copy of a bot's avatar moves together, however long each has been on screen.
    const animations = syncAvatarAnimations(svg, phaseMs);
    const syncMorph = () => {
      const seconds = ((avatarSharedTimeMs() + phaseMs) % morphMs) / 1000;
      if (Number.isFinite(seconds)) svg.setCurrentTime?.(seconds);
    };
    // jsdom has no SMIL clock, so these are optional.
    if (!visible) {
      svg.pauseAnimations?.();
      return;
    }
    if (!isWorking || reducedMotion) {
      svg.unpauseAnimations?.();
      syncMorph();
      return;
    }
    // The browser would redraw these on every display frame, so hold them and step them here.
    svg.pauseAnimations?.();
    const loops = animations.filter(
      (animation) => animation.effect?.getTiming().iterations === Number.POSITIVE_INFINITY,
    );
    for (const loop of loops) loop.pause();
    return drawWorkingAvatar(() => {
      const time = avatarSharedTimeMs() + phaseMs;
      for (const loop of loops) loop.currentTime = time;
      syncMorph();
    });
  }, [ref, visible, isWorking, reducedMotion, morphMs, phaseMs]);
  const eyeOrigin = `${(eyes.leftCx + eyes.rightCx) / 2}px ${eyes.cy}px`;
  const unit = viewBoxWidth(viewBox) / viewBoxWidth(ORGANIC_AVATAR_VIEWBOX);

  return (
    <svg
      ref={ref}
      viewBox={viewBox}
      aria-hidden="true"
      className={cn("rakazo-mascot-avatar overflow-visible select-none", className)}
      data-working={isWorking}
      data-paused={!visible}
      data-shape-family={seed % 10}
      data-eye-pattern={seed % 4}
      // Inline size so a parent's icon sizing (Button sizes bare SVGs) cannot shrink it.
      style={
        {
          width: size,
          height: size,
          flex: "none",
          "--rakazo-mascot-unit": `${unit}px`,
        } as CSSProperties
      }
    >
      {(["idle", "working"] as const).map((mode) => (
        <path
          key={mode}
          className={`rakazo-mascot-avatar-body rakazo-mascot-avatar-body-${mode}`}
          data-avatar-gaze={mode === "idle" ? "head" : undefined}
          d={body}
          fill={color}
          style={
            {
              "--rakazo-mascot-path": `path("${body}")`,
              filter:
                mode === "working"
                  ? isWorking
                    ? `drop-shadow(0 0 ${Math.round(size * 0.16 * unit)}px ${color})`
                    : undefined
                  : "drop-shadow(0 calc(2 * var(--rakazo-mascot-unit)) calc(3 * var(--rakazo-mascot-unit)) rgba(0,0,0,.34))",
            } as CSSProperties
          }
        >
          {/* Only a working body morphs, on the svg clock the effect above sets. */}
          {morph && !reducedMotion && mode === "working" && isWorking ? (
            <animate
              attributeName="d"
              values={`${body};${morph};${body}`}
              dur={`${morphMs}ms`}
              repeatCount="indefinite"
            />
          ) : null}
        </path>
      ))}
      <g
        className="rakazo-mascot-avatar-gaze"
        data-avatar-gaze="eyes"
        style={{ transformOrigin: eyeOrigin }}
      >
        <g transform={`rotate(${eyeTilt})`}>
          {(["idle", "working"] as const).map((mode) => (
            <g
              key={mode}
              className={`rakazo-mascot-avatar-eyes rakazo-mascot-avatar-eyes-${mode} ${eyeFill(color)}`}
              style={{ transformOrigin: eyeOrigin }}
            >
              <BarEyes eyes={eyes} />
            </g>
          ))}
        </g>
      </g>
    </svg>
  );
});

function viewBoxWidth(viewBox: string): number {
  return Number(viewBox.split(" ")[2]);
}

export function BarEyes({ eyes }: { eyes: AvatarEyes }) {
  return avatarEyeRects(eyes).map((rect) => <rect key={rect.x} {...rect} />);
}

/** Eyes are cut-outs in the page color unless the body is nearly white or black. */
export function eyeFill(bodyHex: string): string {
  const tone = botEyeTone(bodyHex);
  if (tone === "dark") return "fill-foreground dark:fill-background";
  if (tone === "light") return "fill-background dark:fill-foreground";
  return "fill-background";
}

export function Wordmark({ className }: { className?: string }) {
  return (
    <div className={cn("flex items-center gap-3", className)}>
      <div className="flex h-11 w-11 items-center justify-center gap-1.5 rounded-full bg-card">
        <span className="h-4 w-[7px] rounded-full bg-primary" />
        <span className="h-4 w-[7px] rounded-full bg-primary" />
      </div>
      {/* off-scale: wordmark sized to the 44px logo mark */}
      <span className="font-[Aeonik,ui-sans-serif] text-[28px] tracking-tight text-foreground">
        Rakazo
      </span>
    </div>
  );
}
