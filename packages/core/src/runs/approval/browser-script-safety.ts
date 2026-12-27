/**
 * Pure Python check for `browser_run` scripts.
 *
 * Normalizes NFKC to defeat fullwidth Unicode identifier tricks, inspects every Python statement
 * (including inline `if True: import os` and semicolon-separated statements), allows only
 * standalone `import json|re|math|time`, and rejects Python escapes plus Playwright methods that
 * execute arbitrary JS, write/upload local files, or intercept/issue network requests.
 *
 * Attribute access is an allowlist: a denylist cannot hold because modules and Playwright objects
 * reach everything else through their attributes (`json.decoder.re...sys.modules`, `locator.page`).
 * Anything unrecognised only costs an approval.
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
        (prefix.includes("f") || prefix.includes("t")) &&
        (prefixStart === 0 || !/[A-Za-z0-9_]/.test(code[prefixStart - 1]!));
      // An f-string (or template string) holds code and, since Python 3.12, nested quotes of the
      // same kind, so where it ends cannot be told without parsing it. Check such a script whole.
      if (isFString) return code;
      const triple = code.slice(i, i + 3) === ch.repeat(3);
      const delim = triple ? ch.repeat(3) : ch;
      i += delim.length;
      out += " ";
      while (i < code.length) {
        // In Python, a backslash escapes the following quote even inside raw strings (`r"\""`).
        if (code[i] === "\\") {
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
// `case` is here because a class pattern (`case object(page=p)`) reads an attribute without a dot.
const BROWSER_RUN_ESCAPE_PATTERN =
  /\b(?:open|exec|eval|compile|getattr|setattr|delattr|globals|locals|vars|breakpoint|input|case|__[a-zA-Z0-9_]+__|f_builtins|f_globals)\b|\.(?:_p|evaluate|evaluate_all|evaluate_handle|eval_on_selector|eval_on_selector_all|wait_for_function|screenshot|pdf|set_input_files|save_as|add_script_tag|add_init_script|expose_function|expose_binding|route|request|context)\b/;

/**
 * Attributes a fast-path script may read or call. Left out on purpose: anything that returns a
 * raw Page, Frame, context, request or response (`page`, `owner_frame`, `content_frame`,
 * `expect_*`), and `format`/`format_map`, whose templates read attributes from inside a string.
 */
const SAFE_BROWSER_ATTRIBUTES = new Set(
  `url title content inner_text inner_html text_content get_attribute input_value
  is_visible is_hidden is_enabled is_disabled is_checked is_editable
  goto go_back go_forward reload bring_to_front
  locator get_by_role get_by_text get_by_label get_by_placeholder get_by_test_id get_by_alt_text
  get_by_title frame_locator query_selector query_selector_all
  first last nth count all all_inner_texts all_text_contents filter and_ or_ bounding_box
  click dblclick tap fill type press press_sequentially clear check uncheck set_checked
  select_option select_text hover focus blur drag_and_drop drag_to dispatch_event
  scroll_into_view_if_needed wait_for wait_for_selector wait_for_load_state wait_for_timeout
  wait_for_url mouse keyboard move down up wheel insert_text viewport_size set_viewport_size
  set_default_timeout set_default_navigation_timeout
  dumps loads search match fullmatch findall finditer sub split group groups start end
  sleep time floor ceil sqrt
  strip lstrip rstrip splitlines join lower upper replace startswith endswith find index
  isdigit encode decode append extend insert pop remove sort reverse items keys values get
  update add copy`.split(/\s+/),
);
const ATTRIBUTE_ACCESS = /\.\s*([A-Za-z_][A-Za-z0-9_]*)/g;
// NFKC has already folded lookalikes; any other non-ASCII identifier is not worth reasoning about.
const NON_ASCII = /[^\t\n\r -~]/;

export function browserRunRequiresApproval(code: string): boolean {
  const normalized = code.normalize("NFKC").replace(/\\\r?\n/g, " ");
  const stripped = stripPythonCommentsAndPlainStrings(normalized);
  if (BROWSER_RUN_ESCAPE_PATTERN.test(stripped) || NON_ASCII.test(stripped)) return true;
  for (const [, attribute] of stripped.matchAll(ATTRIBUTE_ACCESS)) {
    if (!SAFE_BROWSER_ATTRIBUTES.has(attribute!)) return true;
  }
  for (const statement of stripped.split(/[\r\n;:]/)) {
    if (ANY_IMPORT_TOKEN.test(statement) && !SAFE_BROWSER_IMPORT_STATEMENT.test(statement)) {
      return true;
    }
  }
  return false;
}
