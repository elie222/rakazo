import { useLocalSearchParams, useRouter } from "expo-router";
import { initialWindowMetrics, SafeAreaProvider } from "react-native-safe-area-context";
import { ImageArtifactViewer } from "../components/media/image-artifact-viewer";
import { parseImageArtifactGallery } from "../lib/artifacts/artifact-gallery";
import type { MobileArtifactTarget } from "../lib/artifacts/artifact-open";

function first(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

export default function ImageScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{
    artifactId?: string | string[];
    name?: string | string[];
    mimeType?: string | string[];
    botId?: string | string[];
    groupId?: string | string[];
    threadId?: string | string[];
    messageId?: string | string[];
    gallery?: string | string[];
  }>();
  const groupId = first(params.groupId);

  const threadTarget: MobileArtifactTarget = groupId ? { groupId } : { botId: first(params.botId) };
  // The app root mounts no SafeAreaProvider; this screen hides the native header, so it
  // provides its own, seeded with the window metrics so the first frame already has the
  // right insets (a measured SafeAreaView starts at zero inside a modal presentation).
  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <ImageArtifactViewer
        threadTarget={threadTarget}
        target={{
          artifactId: first(params.artifactId),
          name: first(params.name),
          mimeType: first(params.mimeType) || "image/png",
        }}
        gallery={parseImageArtifactGallery(params.gallery)}
        threadId={first(params.threadId) || undefined}
        messageId={first(params.messageId) || undefined}
        onClose={() => router.back()}
      />
    </SafeAreaProvider>
  );
}
