import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { BookOpen, List, Pencil } from "lucide-react";
import * as api from "../../api";
import type { Project } from "../../api";
import { renderMarkdown } from "../../markdown/render";
import { highlightHtml, languageFor } from "../../markdown/highlight";
import { currentScheme } from "../../themes";
import { ContextMenu } from "../ContextMenu";

/* The project's README, drawn the way github.com draws a repo's README: a
   card with a sticky "README.md" bar (outline, edit) over GitHub-flavoured
   Markdown in dotMD's own tokens. Relative images load from the project
   folder, relative .md links open the note, other files open the preview,
   web links open the browser, #anchors scroll. */

type Props = {
  project: Project;
  onOpenNote: (id: string) => void;
  onOpenFile: (rel: string) => void;
};

/** "docs/../img/a.png" → "img/a.png"; null if it climbs out of the project. */
function normalize(rel: string): string | null {
  const out: string[] = [];
  for (const seg of rel.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
}

const isExternal = (href: string) => /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//");

let copyId = 0;

export function ReadmeCard({ project, onOpenNote, onOpenFile }: Props) {
  const [readme, setReadme] = useState<api.Readme | null | undefined>(undefined);
  const [html, setHtml] = useState("");
  const [outline, setOutline] = useState<{ x: number; y: number } | null>(null);
  const [heads, setHeads] = useState<{ id: string; text: string; level: number }[]>([]);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Load, and reload whenever a note (README.md is one) changes on disk.
  useEffect(() => {
    let live = true;
    const load = () =>
      api
        .projectReadme(project.name)
        .then((r) => live && setReadme(r))
        .catch(() => live && setReadme(null));
    load();
    let timer = 0;
    const un = listen("notes-changed", () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(load, 250);
    });
    return () => {
      live = false;
      window.clearTimeout(timer);
      un.then((f) => f());
    };
  }, [project.name, project.dir]);

  useEffect(() => {
    if (!readme) return setHtml("");
    let live = true;
    const isMd = /\.(md|markdown)$/i.test(readme.name);
    (isMd ? renderMarkdown(readme.text) : Promise.resolve(`<pre><code>${escape(readme.text)}</code></pre>`)).then(
      (h) => live && setHtml(h),
    );
    return () => {
      live = false;
    };
  }, [readme]);

  // After each render: local images, code colours + copy buttons, diagrams.
  useLayoutEffect(() => {
    const root = bodyRef.current;
    if (!root || !readme) return;
    const sep = readme.dir.includes("\\") ? "\\" : "/";
    for (const img of Array.from(root.querySelectorAll<HTMLImageElement>("img[src]"))) {
      const src = img.getAttribute("src") ?? "";
      img.loading = "lazy";
      if (!src || isExternal(src) || src.startsWith("#")) continue;
      const rel = normalize(decodeURIComponent(src.split(/[?#]/)[0]));
      if (rel === null) continue;
      img.src = convertFileSrc(`${readme.dir}${sep}${rel.split("/").join(sep)}`);
    }
    const scheme = currentScheme();
    let live = true;
    for (const pre of Array.from(root.querySelectorAll<HTMLPreElement>("pre"))) {
      const code = pre.querySelector("code");
      const lang = /language-([\w+#.-]+)/.exec(code?.className ?? "")?.[1] ?? "";
      if (lang === "mermaid" && code) {
        const text = code.textContent ?? "";
        const box = document.createElement("div");
        box.className = "md-mermaid";
        pre.replaceWith(box);
        import("mermaid")
          .then(async ({ default: mermaid }) => {
            mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: scheme === "dark" ? "dark" : "neutral" });
            const { svg } = await mermaid.render(`md-mermaid-${++copyId}`, text);
            if (live) box.innerHTML = svg;
          })
          .catch(() => {
            if (!live) return;
            box.className = "md-mermaid failed";
            box.textContent = text;
          });
        continue;
      }
      // Wrap so the copy button stays put while the block scrolls sideways.
      const wrap = document.createElement("div");
      wrap.className = "md-pre";
      pre.replaceWith(wrap);
      wrap.appendChild(pre);
      const btn = document.createElement("button");
      btn.className = "md-copy";
      btn.type = "button";
      btn.title = "Copy";
      btn.setAttribute("aria-label", "Copy code");
      btn.innerHTML = COPY_ICON;
      btn.onclick = () => {
        navigator.clipboard.writeText(code?.textContent ?? pre.textContent ?? "").then(() => {
          btn.classList.add("done");
          btn.innerHTML = CHECK_ICON;
          window.setTimeout(() => {
            btn.classList.remove("done");
            btn.innerHTML = COPY_ICON;
          }, 1400);
        });
      };
      wrap.appendChild(btn);
      if (code && lang) {
        const text = code.textContent ?? "";
        highlightHtml(text, languageFor(lang)).then((h) => {
          if (live && h !== null) code.innerHTML = h;
        });
      }
    }
    setHeads(
      Array.from(root.querySelectorAll<HTMLHeadingElement>("h1[id], h2[id], h3[id]")).map((h) => ({
        id: h.id,
        text: h.textContent?.trim() ?? "",
        level: Number(h.tagName[1]),
      })),
    );
    return () => {
      live = false;
    };
  }, [html, readme]);

  const scrollTo = (id: string) => {
    const el = bodyRef.current?.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
    el?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  const onClick = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a || !readme) return;
    const href = a.getAttribute("href") ?? "";
    e.preventDefault();
    if (!href) return;
    if (href.startsWith("#")) return scrollTo(decodeURIComponent(href.slice(1)));
    if (isExternal(href)) {
      if (/^(https?:|mailto:)/i.test(href)) api.openUrl(href).catch(() => {});
      return;
    }
    const rel = normalize(decodeURIComponent(href.split(/[?#]/)[0]));
    if (rel === null) return;
    onOpenFile(rel);
  };

  const isNote = !!readme && /\.md$/i.test(readme.name);
  const edit = () => {
    if (!readme) return;
    if (isNote) onOpenNote(`@${project.stem}/${readme.name.replace(/\.md$/i, "")}`);
    else api.openProjectFile(project.name, readme.name).catch(() => {});
  };
  const create = async () => {
    try {
      onOpenNote(await api.createReadme(project.name));
    } catch (e) {
      console.error(e);
    }
  };

  if (readme === undefined) return null;
  if (readme === null)
    return (
      <section className="pj-sec">
        <button className="pj-shot-empty md-empty" onClick={create}>
          <BookOpen size={20} strokeWidth={2} />
          <span>
            <b>Add a README</b> · what this project is, for you and anyone who opens the folder
          </span>
        </button>
      </section>
    );

  return (
    <section className="pj-sec md-card" aria-label="README">
      <div className="md-bar">
        <span className="md-bar-name">
          <BookOpen size={15} strokeWidth={2.2} /> {readme.name}
        </span>
        <span className="pj-sec-gap" />
        {heads.length > 1 && (
          <button
            className={`md-bar-btn ${outline ? "on" : ""}`}
            aria-label="Outline"
            title="Outline"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setOutline({ x: r.right - 260, y: r.bottom + 6 });
            }}
          >
            <List size={16} strokeWidth={2.2} />
          </button>
        )}
        <button className="md-bar-btn" aria-label="Edit README" title={isNote ? "Edit in dotMD" : "Open"} onClick={edit}>
          <Pencil size={15} strokeWidth={2.2} />
        </button>
      </div>
      <div className="md-body" ref={bodyRef} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
      {outline && (
        <ContextMenu
          x={outline.x}
          y={outline.y}
          onClose={() => setOutline(null)}
          items={heads.map((h) => ({
            label: `${h.level > 1 ? " ".repeat(h.level - 1) : ""}${h.text}`,
            onClick: () => scrollTo(h.id),
          }))}
        />
      )}
    </section>
  );
}

/** A file with no README extension still reads, as plain text. */
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const COPY_ICON =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_ICON =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
