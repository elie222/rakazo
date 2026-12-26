/**
 * Pure Python check for `browser_run` scripts.
 *
 * Normalizes NFKC to defeat fullwidth Unicode identifier tricks, inspects every Python statement
 * (including inline `if True: import os` and semicolon-separated statements), allows only
 * standalone `import json|re|math|time`, and rejects Python escapes plus Playwright methods that
 * execute arbitrary JS, write/upload local files, or intercept/issue network requests.
 */

function stripPythonCommentsAndPlainStrings(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "#") {
      while (i < code.length && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let prefixStart = i;
      while (prefixStart > 0 && /[a-zA-Z]/.test(code[prefixStart - 1]!)) prefixStart--;
      const prefix = code.slice(prefixStart, i).toLowerCase();
      const isFString =
        prefix.length > 0 &&
        prefix.length <= 2 &&
        prefix.includes("f") &&
        (prefixStart === 0 || !/[A-Za-z0-9_]/.test(code[prefixStart - 1]!));
      if (isFString) {
        out += ch;
        i++;
        continue;
      }
      const triple = code.slice(i, i + 3) === ch.repeat(3);
      const delim = triple ? ch.repeat(3) : ch;
      i += delim.length;
      out += " ";
      while (i < code.length) {
        if (code[i] === "\\" && !prefix.includes("r")) {
          i += 2;
          continue;
        }
        if (code.startsWith(delim, i)) {
          i += delim.length;
          break;
        }
        if (code[i] === "\n") out += "\n";
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const SAFE_BROWSER_IMPORT_STATEMENT = /^\s*import\s+(?:json|re|math|time)\s*$/;
const ANY_IMPORT_TOKEN = /\b(?:import|from)\b/;
const BROWSER_RUN_ESCAPE_PATTERN =
  /\b(?:open|exec|eval|compile|getattr|setattr|delattr|globals|locals|vars|breakpoint|input|__[a-zA-Z0-9_]+__|f_builtins|f_globals)\b|\.(?:_p|evaluate|evaluate_all|evaluate_handle|eval_on_selector|eval_on_selector_all|wait_for_function|screenshot|pdf|set_input_files|save_as|add_script_tag|add_init_script|expose_function|expose_binding|route|request|context)\b/;

export function browserRunRequiresApproval(code: string): boolean {
  const normalized = code.normalize("NFKC").replace(/\\\r?\n/g, " ");
  const stripped = stripPythonCommentsAndPlainStrings(normalized);
  if (BROWSER_RUN_ESCAPE_PATTERN.test(stripped)) return true;
  for (const statement of stripped.split(/[\r\n;:]/)) {
    if (ANY_IMPORT_TOKEN.test(statement) && !SAFE_BROWSER_IMPORT_STATEMENT.test(statement)) {
      return true;
    }
  }
  return false;
}
