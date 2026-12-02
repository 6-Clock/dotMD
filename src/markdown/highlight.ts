import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightCode, tagHighlighter, tags as t } from "@lezer/highlight";

/* Syntax colours outside the editor (README code blocks, the file preview,
   diffs), from the same Lezer parsers CodeMirror uses and the same --syn-*
   tokens (see editor/markdownStyle.ts), so every theme colours code alike. */

const classes = tagHighlighter([
  { tag: t.keyword, class: "sx-k" },
  { tag: [t.string, t.special(t.string), t.regexp], class: "sx-s" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], class: "sx-f" },
  { tag: [t.number, t.bool, t.null, t.atom], class: "sx-n" },
  { tag: [t.comment, t.lineComment, t.blockComment], class: "sx-c" },
  { tag: [t.typeName, t.className, t.namespace], class: "sx-t" },
  { tag: [t.propertyName, t.attributeName], class: "sx-p" },
  { tag: [t.operator, t.punctuation, t.meta], class: "sx-o" },
  { tag: [t.tagName, t.heading], class: "sx-k" },
]);

/** File extension or fence name → a CodeMirror language, if one is known. */
export function languageFor(nameOrFile: string): LanguageDescription | null {
  const s = nameOrFile.trim();
  if (!s) return null;
  if (s.includes(".")) return LanguageDescription.matchFilename(languages, s.split(/[\\/]/).pop()!);
  return LanguageDescription.matchLanguageName(languages, s, true);
}

/** Highlighted HTML for `code` (escaped; spans with sx-* classes), or null
 *  when the language is unknown. */
export async function highlightHtml(code: string, lang: LanguageDescription | null): Promise<string | null> {
  if (!lang) return null;
  const support = await lang.load().catch(() => null);
  if (!support) return null;
  const tree = support.language.parser.parse(code);
  let html = "";
  highlightCode(
    code,
    tree,
    classes,
    (text, cls) => {
      const esc = escapeHtml(text);
      html += cls ? `<span class="${cls}">${esc}</span>` : esc;
    },
    () => (html += "\n"),
  );
  return html;
}

/** Highlight each line separately (diff lines keep their own rows). Parses
 *  the whole text once so multi-line strings and comments stay right. */
export async function highlightLines(code: string, lang: LanguageDescription | null): Promise<string[] | null> {
  const html = await highlightHtml(code, lang);
  if (html === null) return null;
  // Spans never cross a break (putBreak runs between them), so a split is safe.
  return html.split("\n");
}

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
