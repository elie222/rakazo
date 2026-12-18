/** The `content` of a rich-text post. Rich text accepts a whole Markdown body as one md block. */
export function larkPostContent(markdown: string): string {
  return JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: markdown }]] } });
}
