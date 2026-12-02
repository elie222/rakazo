import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { FilePreview } from "../../components/messages/ArtifactFileCard";
import type { OpenedFile } from "../../lib/pages/file-preview-panel";
import { useSpaceQueries } from "../../lib/query/query";

/**
 * The file beside the chat, as it is now. A bot saving the same file again adds a version, and
 * the server's artifacts signal re-reads this list, so the newest version replaces the old one
 * without a reload. Like a dialog, it takes focus when it opens and hands it back when it closes.
 */
export function OpenedFilePreview({ file, onClose }: { file: OpenedFile; onClose: () => void }) {
  const queries = useSpaceQueries();
  const versions = useQuery(
    queries.artifacts.listVersions.queryOptions({ input: { familyId: file.artifactId } }),
  );
  const artifactId = versions.data?.[0]?.id ?? file.artifactId;
  const frame = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement;
    frame.current?.querySelector<HTMLButtonElement>("[data-panel-close]")?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  return (
    <div ref={frame} className="contents">
      <FilePreview
        key={artifactId}
        {...file}
        artifactId={artifactId}
        variant="panel"
        onClose={onClose}
      />
    </div>
  );
}
