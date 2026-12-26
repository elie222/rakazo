import { dsvFormat } from "d3-dsv";
import { withSandboxedArtifactCsp } from "./artifact-sandbox.js";

/** Rows are laid out all at once, so far more than this holds the page up for seconds. */
const TABLE_MAX_ROWS = 2_000;
/** Caps wide rows and total cells so a pathological file cannot freeze the WebView. */
const TABLE_MAX_COLUMNS = 200;
const TABLE_MAX_CELLS = 40_000;

/**
 * A CSV or TSV as a table whose titles and row numbers stay in place while it scrolls. Tapping a
 * cell posts its whole value. `cut` says `text` is only the start of the file.
 */
export function tableDocument({
  text,
  mimeType,
  cut,
  rtl,
  colors,
}: {
  text: string;
  mimeType: string;
  cut: boolean;
  rtl: boolean;
  colors: { background: string; foreground: string; mutedForeground: string; border: string };
}): string {
  const source = text.replace(/^\uFEFF/, "");
  // Excel saves CSV with semicolons where the comma is the decimal mark.
  const titles = source.replace(/(^|[,;])"(?:[^"]|"")*"/g, "$1").split(/[\r\n]/, 1)[0]!;
  const separator = titles.includes(";") && !titles.includes(",") ? ";" : ",";
  const normalizedMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const all = dsvFormat(normalizedMime === "text/csv" ? separator : "\t").parseRows(source);
  // The last row of a cut text is most likely only half there.
  if (cut && all.length > 1) all.pop();
  const rows: string[][] = [];
  let truncated = cut;
  let cellCount = 0;
  for (const rawRow of all) {
    if (rows.length >= TABLE_MAX_ROWS + 1) {
      truncated = true;
      break;
    }
    const row = rawRow.length > TABLE_MAX_COLUMNS ? rawRow.slice(0, TABLE_MAX_COLUMNS) : rawRow;
    if (rawRow.length > TABLE_MAX_COLUMNS) truncated = true;
    if (rows.length > 1 && cellCount + row.length > TABLE_MAX_CELLS) {
      truncated = true;
      break;
    }
    rows.push(row);
    cellCount += row.length;
  }
  // Every column needs a title cell, or its rows show through the title row.
  const width = Math.max(0, ...rows.map((row) => row.length));
  while (rows[0] && rows[0].length < width) rows[0].push("");
  const data = JSON.stringify({ rows, cut: truncated });
  return withSandboxedArtifactCsp(
    [
      `<!DOCTYPE html><html dir="${rtl ? "rtl" : "ltr"}"><meta charset="utf-8">`,
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<style>
        html{overflow:hidden}
        body{margin:0;height:100dvh;overflow:auto;color:${colors.foreground};background:${colors.background};font:14px system-ui}
        table{border-spacing:0}
        th,td{height:20px;max-width:240px;padding:10px 12px;overflow:hidden;text-align:${rtl ? "right" : "left"};text-overflow:ellipsis;white-space:nowrap;unicode-bidi:plaintext;border-bottom:1px solid ${colors.border}}
        th{position:sticky;background:${colors.background}}
        thead th{top:0;z-index:1}
        tr>:first-child{inset-inline-start:0;color:${colors.mutedForeground};font-weight:400}
        thead>tr>:first-child{z-index:2}
      </style>`,
      "<table><thead></thead><tbody></tbody></table>",
      `<script>
        const {rows,cut}=${data.replace(/</g, "\\u003c")};
        const [head,body]=document.querySelector("table").children;
        const add=(section,label,values)=>{
          const row=section.insertRow();
          const cell=(tag,value)=>{
            const node=document.createElement(tag);
            node.textContent=value;
            row.append(node);
            return node;
          };
          cell("th",label);
          for(const value of values){
            const node=cell(section===head?"th":"td",value);
            if(value)node.onclick=()=>window.postMessage(value,"*");
          }
        };
        rows.forEach((row,index)=>add(index?body:head,index||"",row));
        if(cut)add(body,"…",[]);
      </script>`,
    ].join(""),
  );
}
