import markdownit, { type MarkdownIt } from "markdown-it";
import footnote from "markdown-it-footnote";
import taskLists from "markdown-it-task-lists";
import { full as emoji } from "markdown-it-emoji";
import anchor from "markdown-it-anchor";
import alerts from "markdown-it-github-alerts";
import DOMPurify from "dompurify";

/* GitHub-flavoured Markdown → sanitised HTML, for the project README (and
   anything else that should read like github.com). A cloned repo's README is
   someone else's file, so the HTML always goes through DOMPurify. Math pulls
   in KaTeX only when the text has `$`; Mermaid is drawn later by the viewer. */

/** GitHub's heading ids: lower case, punctuation dropped, spaces → "-". */
export const githubSlug = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/<[^>]*>/g, "")
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");

const LINK_ICON =
  '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="m7.775 3.275 1.25-1.25a3.5 3.5 0 1 1 4.95 4.95l-2.5 2.5a3.5 3.5 0 0 1-4.95 0 .751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018 1.998 1.998 0 0 0 2.83 0l2.5-2.5a2.002 2.002 0 0 0-2.83-2.83l-1.25 1.25a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042Zm-4.69 9.64a1.998 1.998 0 0 0 2.83 0l1.25-1.25a.751.751 0 0 1 1.042.018.751.751 0 0 1 .018 1.042l-1.25 1.25a3.5 3.5 0 1 1-4.95-4.95l2.5-2.5a3.5 3.5 0 0 1 4.95 0 .751.751 0 0 1-.018 1.042.751.751 0 0 1-1.042.018 1.998 1.998 0 0 0-2.83 0l-2.5 2.5a1.998 1.998 0 0 0 0 2.83Z"/></svg>';

function base(): MarkdownIt {
  const md = markdownit({ html: true, linkify: true, typographer: false, breaks: false });
  md.use(footnote)
    .use(taskLists, { enabled: false, label: false })
    .use(emoji)
    .use(alerts)
    .use(anchor, {
      slugify: githubSlug,
      tabIndex: false,
      permalink: anchor.permalink.linkInsideHeader({
        symbol: LINK_ICON,
        placement: "before",
        class: "md-anchor",
        ariaHidden: true,
      }),
    });
  // Every list item carries its source line (`data-line`), so a rendered
  // task checkbox maps back to the exact line it came from.
  md.core.ruler.push("source_lines", (state) => {
    for (const t of state.tokens) {
      if (t.type === "list_item_open" && t.map) t.attrSet("data-line", String(t.map[0]));
    }
  });
  return md;
}

let plain: MarkdownIt | null = null;
let withMath: Promise<MarkdownIt> | null = null;

/** `$x$`, `$$…$$`, or a ```math fence: worth loading KaTeX for. */
const hasMath = (src: string) => /\$\$[\s\S]+?\$\$|(^|[^\\$\w])\$[^\s$](?:[^$\n]*[^\s$])?\$(?!\w)|```math/m.test(src);

async function parser(src: string): Promise<MarkdownIt> {
  if (!hasMath(src)) return (plain ??= base());
  withMath ??= Promise.all([import("@vscode/markdown-it-katex"), import("katex/dist/katex.min.css")]).then(([k]) => {
    const md = base();
    const plugin = (k as unknown as { default: (md: MarkdownIt, opts?: Record<string, unknown>) => void }).default;
    md.use(plugin, { throwOnError: false, enableMathBlockInHtml: true });
    // ```math fences render as display math, like GitHub.
    const fence = md.renderer.rules.fence!;
    md.renderer.rules.fence = (tokens, idx, opts, env, self) => {
      const tok = tokens[idx];
      if (tok.info.trim() === "math") {
        return md.render(`$$\n${tok.content}\n$$`);
      }
      return fence(tokens, idx, opts, env, self);
    };
    return md;
  });
  return withMath;
}

/** Markdown → sanitised HTML string. */
export async function renderMarkdown(src: string): Promise<string> {
  const md = await parser(src);
  const html = md.render(src);
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, svg: true, mathMl: true },
    ADD_ATTR: ["aria-hidden", "align"],
    ADD_TAGS: ["details", "summary"],
    // No forms or frames from a stranger's README.
    FORBID_TAGS: ["form", "button", "textarea", "select", "iframe", "object", "embed", "style"],
  });
}
