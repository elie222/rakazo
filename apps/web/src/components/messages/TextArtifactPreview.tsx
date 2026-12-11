import {
  Badge,
  CodeBlock,
  CodeBlockContent,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@rakazo/ui-web";
import { parseUnifiedDiff } from "../../lib/pages/unified-diff";

/**
 * Renders a plain-text artifact. Unified diffs (`.patch`, `.diff`, `.patch.txt`, or `git diff`
 * output) render as per-file diff blocks; everything else renders as clean monospace text.
 */
export function TextArtifactPreview({ text, name }: { text: string; name: string }) {
  const diffFiles = parseUnifiedDiff(text, name);
  if (diffFiles) {
    return (
      <div
        data-file-preview-body
        data-testid="diff-artifact-preview"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: Focus the file body for keyboard selection.
        tabIndex={0}
        className="flex flex-col gap-4 p-5 outline-none sm:p-6"
      >
        {diffFiles.map((file, fileIndex) => (
          <CodeBlock key={`${file.path}-${fileIndex}`}>
            <CodeBlockHeader>
              <CodeBlockTitle>{file.path}</CodeBlockTitle>
              <span className="ms-auto flex shrink-0 items-center gap-1.5 font-mono text-caption">
                {file.additions > 0 ? (
                  <Badge variant="secondary" className="bg-success/10 font-mono text-success">
                    +{file.additions}
                  </Badge>
                ) : null}
                {file.deletions > 0 ? (
                  <Badge
                    variant="secondary"
                    className="bg-destructive/10 font-mono text-destructive"
                  >
                    −{file.deletions}
                  </Badge>
                ) : null}
              </span>
            </CodeBlockHeader>
            <CodeBlockContent>
              {file.lines.map((line, lineIndex) => (
                <CodeBlockLine
                  key={lineIndex}
                  variant={
                    line.kind === "added"
                      ? "added"
                      : line.kind === "removed"
                        ? "removed"
                        : line.kind === "hunk"
                          ? "highlighted"
                          : "default"
                  }
                >
                  {line.text}
                </CodeBlockLine>
              ))}
            </CodeBlockContent>
          </CodeBlock>
        ))}
      </div>
    );
  }

  return (
    <pre
      data-file-preview-body
      // biome-ignore lint/a11y/noNoninteractiveTabindex: Focus the file body for keyboard selection.
      tabIndex={0}
      className="px-8 py-10 font-mono text-body-sm leading-6 whitespace-pre-wrap break-words text-foreground sm:px-12 sm:py-12"
    >
      {text}
    </pre>
  );
}
