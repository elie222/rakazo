import { useContext, useState } from "react";
import type { ImageProps } from "react-native";
import { Image, Pressable, Text, View } from "react-native";
import { markRemoteImageLoaded, RemoteImagesContext, remoteImageRenders } from "../markdown";
import type { FenceStyles } from "./styles";

/** Aspect-ratio-preserving image without pulling in `@ronradtke/react-native-markdown-display`. */
export function FitImage({
  style,
  source,
  indicator: _indicator,
  onLoad,
  ...rest
}: ImageProps & { indicator?: boolean }) {
  const [aspectRatio, setAspectRatio] = useState<number | undefined>(undefined);
  return (
    <Image
      {...rest}
      source={source}
      resizeMode="contain"
      onLoad={(event) => {
        const size = event?.nativeEvent?.source;
        if (size && size.width > 0 && size.height > 0) {
          setAspectRatio(size.width / size.height);
        }
        onLoad?.(event);
      }}
      style={[
        style,
        aspectRatio ? { width: "100%", aspectRatio } : { width: "100%", minHeight: 120 },
      ]}
    />
  );
}

export function RemoteMarkdownImage({
  image,
  alt,
  title,
  styles,
}: {
  image: { href: string; host: string };
  alt?: string;
  title?: string;
  styles: FenceStyles;
}) {
  const loadRemote = useContext(RemoteImagesContext);
  // Bumping this redraws after a tap. Whether the image shows is read from the current URL.
  const [, setRevision] = useState(0);
  if (remoteImageRenders(image.href, loadRemote, false)) {
    return (
      <FitImage
        indicator
        style={styles.image}
        source={{ uri: image.href }}
        accessible={Boolean(alt)}
        accessibilityLabel={alt}
      />
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={alt ? `${alt}, ${image.host}` : image.host}
      accessibilityHint={title}
      // A 32pt chip with 6pt slop on each side keeps the 44pt touch target.
      hitSlop={6}
      onPress={(event) => {
        event.preventDefault();
        event.stopPropagation();
        markRemoteImageLoaded(image.href);
        setRevision((revision) => revision + 1);
      }}
      style={styles.image_placeholder}
    >
      <View style={styles.image_placeholder_icon} />
      {alt ? (
        <Text numberOfLines={1} style={styles.image_placeholder_alt}>
          {alt}
        </Text>
      ) : null}
      <Text numberOfLines={1} style={styles.image_placeholder_host}>
        {image.host}
      </Text>
    </Pressable>
  );
}
