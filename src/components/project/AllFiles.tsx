import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject } from "react";
import { listen } from "@tauri-apps/api/event";
import { ChevronRight, File, FileCode, FileImage, FileText, Folder, MoreHorizontal } from "lucide-react";
import * as api from "../../api";
import type { Project } from "../../api";
import { IMAGE_EXTS } from "../../editor/images";
import { useStore } from "../../store";
import { ContextMenu, type MenuItem } from "../ContextMenu";
import { sizeLabel } from "./FilePreview";

/* Overview → Files → "All files": every file in the project's folder, the
   way GitHub lists a repo: the top level first, folders closed until opened
   (each loads when it opens), .gitignore respected. A note opens in the
   editor; an image in the image preview; anything else in the text preview.
   Right-click: Open / Open with… / Show in folder / Copy path. */

type Row = { entry: api.FileEntry; depth: number };

const CODE = new Set(
  "js jsx ts tsx mjs cjs rs py go rb java kt c h cpp hpp cs swift php sh ps1 bat lua sql css scss html vue svelte json toml yaml yml xml ini cfg lock gradle".split(
    " ",
  ),
);
const ext = (name: string) => (name.includes(".") ? name.split(".").pop()!.toLowerCase() : "");
export const isImageFile = (name: string) => IMAGE_EXTS.includes(ext(name));

function FileIcon({ name }: { name: string }) {
  const e = ext(name);
  const Icon = e === "md" || e === "markdown" || e === "txt" ? FileText : isImageFile(name) ? FileImage : CODE.has(e) ? FileCode : File;
  return <Icon className="pj-note-icon" size={15} strokeWidth={2} />;
}

function when(secs: number): string {
  if (!secs) return "";
  const d = new Date(secs * 1000);
  const now = new Date();
  const days = Math.floor((now.getTime() - d.getTime()) / 86_400_000);
  if (days < 1 && d.getDate() === now.getDate()) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: "short" });
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: d.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}

type Props = {
  project: Project;
  focused: boolean;
  /** Note ids that exist (a .md under assets/ or TASKS.md isn't a note). */
  noteIds: Set<string>;
  onOpenNote: (id: string) => void;
  onPreview: (rel: string) => void;
  onImage: (rel: string, siblings: string[]) => void;
  /** The page's key handler calls this while Files has the focus. */
  keys: MutableRefObject<((k: string) => boolean) | null>;
  onFocus: () => void;
};

export function AllFiles({ project, focused, noteIds, onOpenNote, onPreview, onImage, keys, onFocus }: Props) {
  const [dirs, setDirs] = useState<Map<string, api.FileEntry[]>>(new Map());
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [sel, setSel] = useState(0);
  const [menu, setMenu] = useState<{ x: number; y: number; entry: api.FileEntry } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const load = useCallback(
    (rel: string) =>
      api
        .listProjectDir(project.name, rel)
        .then((list) => setDirs((m) => new Map(m).set(rel, list)))
        .catch(() => setDirs((m) => new Map(m).set(rel, []))),
    [project.name],
  );

  // The top level now; open folders again whenever something may have changed.
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    setDirs(new Map());
    load("");
    const again = () => {
      load("");
      for (const d of openRef.current) load(d);
    };
    let timer = 0;
    const soon = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(again, 250);
    };
    const uns = ["notes-changed", "gallery-changed", "todo-changed"].map((ev) => listen(ev, soon));
    window.addEventListener("focus", soon);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", soon);
      uns.forEach((u) => u.then((f) => f()));
    };
  }, [load, project.dir]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (rel: string, depth: number) => {
      for (const entry of dirs.get(rel) ?? []) {
        out.push({ entry, depth });
        if (entry.dir && open.has(entry.rel)) walk(entry.rel, depth + 1);
      }
    };
    walk("", 0);
    return out;
  }, [dirs, open]);

  useEffect(() => setSel((s) => Math.min(s, Math.max(0, rows.length - 1))), [rows.length]);
  useEffect(() => {
    if (focused) listRef.current?.querySelector(".pj-sel")?.scrollIntoView({ block: "nearest" });
  }, [sel, focused]);

  const toggle = (rel: string) => {
    setOpen((o) => {
      const next = new Set(o);
      if (next.has(rel)) next.delete(rel);
      else {
        next.add(rel);
        load(rel);
      }
      return next;
    });
  };

  const noteId = (rel: string) => `@${project.stem}/${rel.replace(/\.md$/i, "")}`;
  const activate = (entry: api.FileEntry) => {
    if (entry.dir) return toggle(entry.rel);
    if (/\.md$/i.test(entry.name) && noteIds.has(noteId(entry.rel))) return onOpenNote(noteId(entry.rel));
    if (isImageFile(entry.name)) {
      const folder = entry.rel.includes("/") ? entry.rel.slice(0, entry.rel.lastIndexOf("/")) : "";
      const siblings = (dirs.get(folder) ?? []).filter((e) => !e.dir && isImageFile(e.name)).map((e) => e.rel);
      return onImage(entry.rel, siblings);
    }
    onPreview(entry.rel);
  };

  const notice = (e: unknown) => useStore.getState().showNotice(String(e));
  const menuItems = (entry: api.FileEntry): MenuItem[] => [
    { label: entry.dir ? (open.has(entry.rel) ? "Close folder" : "Open folder") : "Open", onClick: () => activate(entry) },
    ...(entry.dir
      ? []
      : [
          { label: "Open in default app", onClick: () => api.openProjectFile(project.name, entry.rel).catch(notice) },
          { label: "Open with…", onClick: () => api.openProjectFileWith(project.name, entry.rel).catch(notice) },
        ]),
    { label: "-" },
    { label: "Show in folder", onClick: () => api.revealProjectFile(project.name, entry.rel).catch(notice) },
    {
      label: "Copy path",
      onClick: () =>
        api
          .projectFilePath(project.name, entry.rel)
          .then((p) => navigator.clipboard.writeText(p))
          .catch(notice),
    },
  ];

  keys.current = (k: string) => {
    const cur = rows[sel]?.entry;
    if (k === "ArrowDown") setSel((s) => Math.min(rows.length - 1, s + 1));
    else if (k === "ArrowUp") setSel((s) => Math.max(0, s - 1));
    else if (k === "Home") setSel(0);
    else if (k === "End") setSel(Math.max(0, rows.length - 1));
    else if (k === "Enter" && cur) activate(cur);
    else if (k === "ArrowRight" && cur?.dir && !open.has(cur.rel)) toggle(cur.rel);
    else if (k === "ArrowLeft" && cur?.dir && open.has(cur.rel)) toggle(cur.rel);
    else if (k === "ArrowLeft" && cur && rows[sel].depth > 0) {
      // Jump to the parent folder.
      const parent = cur.rel.slice(0, cur.rel.lastIndexOf("/"));
      const i = rows.findIndex((r) => r.entry.rel === parent);
      if (i >= 0) setSel(i);
    } else return false;
    return true;
  };

  const top = dirs.get("");
  if (top === undefined) return <div className="pj-notes pj-files-loading" />;
  if (top.length === 0) return <span className="pj-none">This folder is empty.</span>;

  return (
    <div className="pj-notes pj-files" ref={listRef} onMouseDown={onFocus}>
      {rows.map(({ entry, depth }, i) => {
        const isSel = focused && i === sel;
        const pad = { "--indent": `${depth * 18}px` } as CSSProperties;
        const isOpen = entry.dir && open.has(entry.rel);
        const loading = isOpen && !dirs.has(entry.rel);
        const isNote = !entry.dir && /\.md$/i.test(entry.name) && noteIds.has(noteId(entry.rel));
        return (
          <Fragment key={entry.rel}>
            <div
              className={`pj-note ${entry.dir ? "pj-folder" : isNote ? "" : "pj-file"} ${isOpen ? "open" : ""} ${isSel ? "pj-sel" : ""}`}
              style={pad}
              // Folders fold on a click; files open on a double-click (or Enter).
              onClick={() => {
                setSel(i);
                if (entry.dir) activate(entry);
              }}
              onDoubleClick={() => {
                if (!entry.dir) activate(entry);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setSel(i);
                setMenu({ x: e.clientX, y: e.clientY, entry });
              }}
            >
              {entry.dir ? (
                <>
                  <ChevronRight className="pj-folder-chev" size={14} strokeWidth={2.4} />
                  <Folder className="pj-note-icon" size={15} strokeWidth={2} />
                </>
              ) : (
                <FileIcon name={entry.name} />
              )}
              <span className="pj-note-name">{entry.name}</span>
              <span className="pj-note-preview">{loading ? "Loading…" : entry.dir ? "" : sizeLabel(entry.bytes)}</span>
              <span className="pj-note-end">
                <span className="pj-note-when">{when(entry.modified)}</span>
                <button
                  className="row-more"
                  aria-label={`Actions for ${entry.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    setSel(i);
                    setMenu({ x: r.right - 200, y: r.bottom + 4, entry });
                  }}
                >
                  <MoreHorizontal size={15} />
                </button>
              </span>
            </div>
            {isOpen && dirs.get(entry.rel)?.length === 0 && (
              <div className="pj-note pj-file pj-empty-dir" style={{ "--indent": `${(depth + 1) * 18}px` } as CSSProperties}>
                <span className="pj-note-preview">Empty</span>
              </div>
            )}
          </Fragment>
        );
      })}
      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={menuItems(menu.entry)} />}
    </div>
  );
}
