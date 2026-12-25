import { useLingui } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { artifactPreviewKind, isAttachmentModelMimeType } from "@rakazo/contracts";
import { formatFileSize } from "@rakazo/core";
import type { ComponentProps } from "react";
import { lazy, Suspense } from "react";
import { Alert, Pressable, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import { openMobileArtifact } from "../../lib/artifacts/artifact-open";
import { NativeSymbol } from "../native/native-symbol";

const VideoAttachment = lazy(() => import("./video-attachment"));

type FileBlock = Extract<MessageBlock, { kind: "file" }>;

export function AttachmentFile({
  attachment,
  target,
  color,
  secondaryColor,
  pressableProps,
  onPreviewFile,
}: {
  attachment: FileBlock;
  target: MobileArtifactTarget;
  color: string;
  secondaryColor: string;
  pressableProps?: Omit<ComponentProps<typeof Pressable>, "onPress" | "children">;
  onPreviewFile: (artifactId: string) => void;
}) {
  const { i18n, t } = useLingui();
  const { artifactId, mimeType, name = t`File` } = attachment;
  const size = formatFileSize(attachment.size, i18n.locale);
  const open = () => {
    if (!artifactId) return;
    if (artifactPreviewKind(mimeType ?? "") !== "none") {
      onPreviewFile(artifactId);
      return;
    }
    void openMobileArtifact(target, artifactId, name, mimeType ?? "text/plain").catch((error) =>
      Alert.alert(t`Could not open file`, errorText(error, t`Try again.`)),
    );
  };
  const file = (
    <Pressable {...pressableProps} onPress={open}>
      {isAttachmentModelMimeType(mimeType ?? "") ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <NativeSymbol ios="cube" android="cube-outline" color={color} />
          <Text style={{ color, fontSize: 15, flexShrink: 1 }}>{name}</Text>
        </View>
      ) : (
        <Text style={{ color, fontSize: 15 }}>📎 {name}</Text>
      )}
      {size ? (
        <Text style={{ color: secondaryColor, marginTop: 4, fontSize: 13 }}>{size}</Text>
      ) : null}
    </Pressable>
  );
  if (!artifactId || !mimeType || artifactPreviewKind(mimeType) !== "video") return file;
  return (
    <Suspense fallback={file}>
      <VideoAttachment
        key={JSON.stringify([target, artifactId, mimeType])}
        target={target}
        artifactId={artifactId}
        mimeType={mimeType}
        name={name}
        pressableProps={pressableProps}
        fallback={file}
      />
    </Suspense>
  );
}
