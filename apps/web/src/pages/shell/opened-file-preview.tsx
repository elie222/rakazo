import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { FilePreview } from "../../components/messages/ArtifactFileCard";
import type { OpenedFile } from "../../lib/pages/file-preview-panel";
import { useSpaceQueries } from "../../lib/query/query";

/**
 * The file beside the chat. Like a dialog, it takes focus when a file opens and hands it back to
 * the card that opened the last one when the panel closes; opening another file in its place
 * moves focus to the panel again without going back to the first card.
 */
export function OpenedFilePreview({ file, onClose }: { file: OpenedFile; onClose: () => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);

  useEffect(() => {
    const focused = document.activeElement;
    if (!frame.current?.contains(focused)) opener.current = focused;
    frame.current
      ?.querySelector<HTMLButtonElement>("[data-panel-close]")
      ?.focus({ preventScroll: true });
  }, [file.artifactId]);

  useEffect(
    () => () => {
      const target = opener.current;
      if (target instanceof HTMLElement && target.isConnected)
        target.focus({ preventScroll: true });
    },
    [],
  );

  return (
    <div ref={frame} className="contents">
      <FollowedFile key={file.artifactId} file={file} onClose={onClose} />
    </div>
  );
}

/**
 * The file as it is now. A bot saving the same file again while it is open adds a version, and
 * the server's artifacts signal re-reads this list, so that newer version, with its own name and
 * type, replaces the one shown without a reload. A card for an older version opens that version.
 */
function FollowedFile({ file, onClose }: { file: OpenedFile; onClose: () => void }) {
  const queries = useSpaceQueries();
  const versions = useQuery(
    queries.artifacts.listVersions.queryOptions({ input: { familyId: file.artifactId } }),
  );
  const newest = versions.data?.[0];
  // The newest version when the file opened; only a version saved after that is followed.
  const [opened, setOpened] = useState<number | null>(null);
  if (opened === null && newest) setOpened(newest.version);
  const shown =
    newest && opened !== null && newest.version > opened
      ? { ...file, artifactId: newest.id, name: newest.name, mimeType: newest.mimeType }
      : file;

  return <FilePreview key={shown.artifactId} {...shown} variant="panel" onClose={onClose} />;
}
