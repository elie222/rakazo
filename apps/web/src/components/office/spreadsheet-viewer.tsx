import { useLingui } from "@lingui/react/macro";
import {
  Button,
  CopyTextFallback,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  useCopyText,
} from "@rakazo/ui-web";
import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { IconTooltip } from "../IconTooltip";
import { Notice } from "../Notice";
import { SheetGrid } from "./sheet-grid";
import type { SheetModel } from "./sheet-model";
import { readWorkbook, sheetCsv } from "./sheet-model";

/** A workbook with one tab per sheet along the bottom, the way spreadsheets show them. */
export function SpreadsheetViewer({
  bytes,
  mimeType,
  name,
}: {
  bytes: Uint8Array;
  mimeType: string;
  name: string;
}) {
  const { t, i18n } = useLingui();
  const [state, setState] = useState<
    { status: "loading" } | { status: "ready"; sheets: SheetModel[] } | { status: "error" }
  >({ status: "loading" });
  const [active, setActive] = useState(0);
  const [copied, copy, copyFailed, resetCopy, copyFailedText] = useCopyText();

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    setActive(0);
    readWorkbook(bytes, mimeType).then(
      (sheets) => {
        if (!cancelled) setState({ status: "ready", sheets });
      },
      () => {
        if (!cancelled) setState({ status: "error" });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [bytes, mimeType]);

  if (state.status === "loading") {
    return (
      <div className="grid h-full place-items-center text-muted-foreground">
        <Spinner aria-label={t`Loading preview…`} />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <Notice tone="error" className="m-5">
        {t`Could not read this spreadsheet. You can still download it.`}
      </Notice>
    );
  }
  const sheet = state.sheets[active];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        {!sheet ? null : sheet.status === "too-large" ? (
          <Notice tone="error" className="m-5">
            {t`This sheet has ${sheet.cells.toLocaleString(i18n.locale)} cells, too many to show here. Download the file to open it.`}
          </Notice>
        ) : (
          <SheetGrid
            key={active}
            rows={sheet.rows}
            columnWidths={sheet.columnWidths}
            merges={sheet.merges}
            label={sheet.name}
          />
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1 border-t border-border px-2 py-1">
        <Tabs
          value={active}
          onValueChange={(value) => setActive(Number(value))}
          className="min-w-0 flex-1 overflow-x-auto"
        >
          <TabsList aria-label={t`Sheets in ${name}`}>
            {state.sheets.map((entry, index) => (
              <TabsTrigger key={`${index}:${entry.name}`} value={index} className="px-3">
                {entry.name}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {sheet?.status === "ready" && sheet.rows.length > 0 ? (
          <IconTooltip label={copied ? t`Copied` : t`Copy sheet as CSV`}>
            <Button
              variant="ghost"
              size="icon"
              className="text-muted-foreground"
              aria-label={copied ? t`Copied` : t`Copy sheet as CSV`}
              onClick={() => void copy(sheetCsv(sheet.rows, sheet.formulas))}
            >
              {copied ? <Check /> : <Copy />}
            </Button>
          </IconTooltip>
        ) : null}
        <CopyTextFallback
          open={copyFailed}
          onOpenChange={resetCopy}
          text={copyFailedText}
          label={t`Copy sheet as CSV`}
        />
      </div>
    </div>
  );
}
