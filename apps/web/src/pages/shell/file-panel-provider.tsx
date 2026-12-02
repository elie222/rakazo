import type { ReactNode } from "react";
import { useCallback, useState } from "react";
import type { OpenedFile } from "../../lib/pages/file-preview-panel";
import { FilePreviewPanelContext, OpenedFileContext } from "../../lib/pages/file-preview-panel";
import type { Panel } from "./right-panel-state";

/** Lets file cards in the chat open their preview in the panel beside it. */
export function FilePanelProvider({
  setPanel,
  children,
}: {
  setPanel: (panel: Panel) => void;
  children: ReactNode;
}) {
  const [openedFile, setOpenedFile] = useState<OpenedFile | null>(null);
  const open = useCallback(
    (file: OpenedFile) => {
      setOpenedFile(file);
      setPanel("file");
    },
    [setPanel],
  );
  return (
    <FilePreviewPanelContext.Provider value={open}>
      <OpenedFileContext.Provider value={openedFile}>{children}</OpenedFileContext.Provider>
    </FilePreviewPanelContext.Provider>
  );
}
