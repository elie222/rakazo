import * as d3 from "d3";

export * from "d3";

type Row = Record<string, string>;
type Convert = (row: Row, index: number, columns: string[]) => unknown;

/** D3 builds its row objects with `new Function`, which the viewer's policy refuses. */
export function dsvFormat(delimiter: string) {
  const format = d3.dsvFormat(delimiter);
  const parse = (text: string, convert?: Convert | null) => {
    const [columns = [], ...lines] = format.parseRows(text);
    const rows = lines
      .map((line, index) => {
        const row = Object.fromEntries(columns.map((name, at) => [name, line[at] || ""]));
        return convert ? convert(row, index, columns) : row;
      })
      .filter((row) => row != null);
    return Object.assign(rows, { columns });
  };
  return { ...format, parse };
}

export const { parse: csvParse } = dsvFormat(",");
export const { parse: tsvParse } = dsvFormat("\t");
