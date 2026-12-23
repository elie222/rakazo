import { useEffect, useState } from "react";

export function useObjectUrl(bytes: Uint8Array, mimeType: string): string | null {
  const [source, setSource] = useState<{
    bytes: Uint8Array;
    mimeType: string;
    url: string;
  } | null>(null);

  useEffect(() => {
    const objectUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mimeType }));
    setSource({ bytes, mimeType, url: objectUrl });
    return () => URL.revokeObjectURL(objectUrl);
  }, [bytes, mimeType]);

  return source?.bytes === bytes && source.mimeType === mimeType ? source.url : null;
}
