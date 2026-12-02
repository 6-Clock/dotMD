import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { ArrowRight, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, FileInput, FileText, Flag, Folder, FolderOpen, FolderPlus, GitBranch, ImagePlus, Link2, MoreHorizontal, Plus, SquareTerminal, X } from "lucide-react";
import { useStore } from "../../store";
import * as api from "../../api";
import type { Project, Todo } from "../../api";
import { subjectStyle } from "../../subjects";
import { dueLabel, parseIso, todayIso, ymd } from "../../dates";
import { IMAGE_EXTS, MIME_EXT } from "../../editor/images";
import { ImagePreview } from "./StorageView";
import { TaskComposer } from "../TaskComposer";
import { ContextMenu, type MenuItem } from "../ContextMenu";
import { Eyes } from "../Eyes";
import { ReadmeCard } from "../project/Readme";
import { AllFiles } from "../project/AllFiles";
import { FilePreview } from "../project/FilePreview";
import { GitMain, GitRail, useGitInfo } from "../project/GitTab";
import { TaskCard, toggleCheck } from "../project/TaskCards";

/* Projects: a subject promoted with a page. The index is a grid of square
   tiles; a project page has a hero (title, description, goal, where its
   files live) over two tabs: Overview (the gallery of screenshots and the
   notes tree, with Schedule + Up next beside them) and Tasks (every task by
   when it's due, with the month and Schedule beside them). */

type Item = { todo: Todo; index: number };

// assets/ path, resolved once for logo <img> URLs.
let assetsDir: Promise<string> | null = null;
function useLogoSrc(logo: string) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    const m = /assets\/([^/\\]+)$/.exec(logo);
    if (!m) return setSrc("");
    assetsDir ??= api.assetsPath().catch(() => "");
    let live = true;
    assetsDir.then((dir) => {
      if (!live || !dir) return;
      const sep = dir.includes("\\") ? "\\" : "/";
      setSrc(convertFileSrc(`${dir}${sep}${decodeURIComponent(m[1])}`));
    });
    return () => {
      live = false;
    };
  }, [logo]);
  return src;
}

/** One or two initials: "CMPT 361" → "C3", "Thesis" → "T". */
export const monogram = (name: string) =>
  name
    .split(/[\s:_-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0])
    .join("")
    .toUpperCase();

/** "just now", "12m ago", "3h ago", "Yesterday", "Mon", "Oct 25". */
function edited(ms: number): string {
  if (!ms) return "";
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const d = new Date(ms);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (d >= start) return `${Math.round(mins / 60)}h ago`;
  const days = Math.ceil((start.getTime() - d.getTime()) / 86_400_000);
  if (days <= 1) return "Yesterday";
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: "short" });
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: d.getFullYear() === start.getFullYear() ? undefined : "numeric",
  });
}


/** A tile's cover: the logo image edge to edge, or a big monogram on the
 *  project colour when there's no logo. */
function ProjectCover({ project }: { project: Project }) {
  const src = useLogoSrc(project.logo);
  if (src) return <img className="pj-cover-img" src={src} alt="" draggable={false} />;
  return <span className="pj-cover-mono">{monogram(project.name)}</span>;
}

function useProjectTasks(name: string) {
  const todos = useStore((s) => s.todos);
  return useMemo(
    () => todos.map((todo, index) => ({ todo, index })).filter((i) => i.todo.subject === name),
    [todos, name],
  );
}

const typing = (e: KeyboardEvent) => {
  const el = e.target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
};


/** Open the system terminal (Windows Terminal / cmd; the desktop's terminal
 *  on Linux) in the project's folder, e.g. to run Claude Code there. */
export async function openTerminalHere(name: string) {
  try {
    await api.openProjectTerminal(name);
  } catch (e) {
    console.error("open terminal failed", e);
    useStore.getState().showNotice(String(e));
  }
}

/** Show the project's folder in the file manager (Explorer on Windows). */
export function showProjectFolder(name: string) {
  api.openProjectFolder(name).catch((e) => {
    console.error("open folder failed", e);
    useStore.getState().showNotice(String(e));
  });
}

/** Ask for a folder on disk (e.g. a code repo). null = cancelled. */
async function pickFolder(title: string): Promise<string | null> {
  const path = await open({ directory: true, multiple: false, title }).catch(() => null);
  return typeof path === "string" ? path : null;
}

/** Last segment of a folder path (a project name suggestion). */
const baseName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";

// The project's notes as a tree: folders (collapsible) then notes, by name.
type TreeRow =
  | { kind: "folder"; path: string; name: string; depth: number; count: number }
  | { kind: "note"; meta: api.NoteMeta; depth: number };

function buildTree(notes: api.NoteMeta[], folders: string[], collapsed: Set<string>): TreeRow[] {
  type Dir = { dirs: Map<string, Dir>; notes: api.NoteMeta[]; count: number };
  const root: Dir = { dirs: new Map(), notes: [], count: 0 };
  // Every folder on disk shows, empty ones too.
  for (const f of folders) {
    let d = root;
    for (const s of f.split("/")) {
      if (!d.dirs.has(s)) d.dirs.set(s, { dirs: new Map(), notes: [], count: 0 });
      d = d.dirs.get(s)!;
    }
  }
  for (const n of notes) {
    const segs = n.path.split("/");
    segs.pop();
    let d = root;
    d.count++;
    for (const s of segs) {
      if (!d.dirs.has(s)) d.dirs.set(s, { dirs: new Map(), notes: [], count: 0 });
      d = d.dirs.get(s)!;
      d.count++;
    }
    d.notes.push(n);
  }
  const out: TreeRow[] = [];
  const walk = (d: Dir, prefix: string, depth: number) => {
    const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
    for (const name of [...d.dirs.keys()].sort(byName)) {
      const path = prefix ? `${prefix}/${name}` : name;
      const sub = d.dirs.get(name)!;
      out.push({ kind: "folder", path, name, depth, count: sub.count });
      if (!collapsed.has(path)) walk(sub, path, depth + 1);
    }
    for (const meta of [...d.notes].sort((a, b) => byName(api.noteLabel(a.path), api.noteLabel(b.path))))
      out.push({ kind: "note", meta, depth });
  };
  walk(root, "", 0);
  return out;
}

export function ProjectsView() {
  const active = useStore((s) => s.activeProject);
  const project = useStore((s) => s.projects.find((p) => p.name === active));
  return project ? <ProjectPage key={project.name} project={project} /> : <ProjectIndex />;
}

// Index -------------------------------------------------------------------------

const CLONE_PARENT = "dotmd-clone-parent";
let cloneSeq = 0;

/** New project → Clone a repository…: URL + a folder to clone into. The one
 *  step in dotMD that goes online; git's own progress shows while it runs. */
function CloneForm({ name, onDone, onCancel }: { name: string; onDone: (folder: string, repoName: string) => void; onCancel: () => void }) {
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState(() => {
    try {
      return localStorage.getItem(CLONE_PARENT) ?? "";
    } catch {
      return "";
    }
  });
  const [run, setRun] = useState<{ id: number; line: string } | null>(null);
  const [error, setError] = useState("");
  const repoName = url.trim().replace(/\/+$/, "").replace(/\.git$/, "").split(/[/:\\]/).pop() ?? "";
  const folderName = name.trim() || repoName;

  useEffect(() => {
    if (!run) return;
    const un = listen<{ id: number; line: string }>("git-clone-progress", (e) => {
      if (e.payload.id === run.id) setRun((r) => (r ? { ...r, line: e.payload.line } : r));
    });
    return () => {
      un.then((f) => f());
    };
  }, [run?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = async () => {
    const dir = await pickFolder("Clone into this folder");
    if (!dir) return;
    setParent(dir);
    try {
      localStorage.setItem(CLONE_PARENT, dir);
    } catch {
      /* remembered for next time only */
    }
  };
  const start = async () => {
    if (!url.trim()) return setError("Paste the repository's URL");
    if (!parent) return setError("Pick a folder to clone into");
    setError("");
    const id = ++cloneSeq;
    setRun({ id, line: "Connecting…" });
    try {
      const folder = await api.gitClone(id, url, parent, folderName);
      onDone(folder, repoName);
    } catch (e) {
      setRun(null);
      const msg = String(e);
      if (msg !== "Clone cancelled") setError(msg);
    }
  };
  const pct = run ? Number(/(\d+)%/.exec(run.line)?.[1] ?? 0) : 0;

  return (
    <div className="pj-clone">
      <div className="pj-clone-row">
        <input
          autoFocus
          className="pj-clone-url"
          value={url}
          placeholder="https://github.com/owner/repo.git"
          aria-label="Repository URL"
          spellCheck={false}
          disabled={!!run}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") start();
            if (e.key === "Escape") run ? api.gitCloneCancel(run.id) : onCancel();
          }}
        />
        <button className="st-btn" onClick={choose} disabled={!!run} title={parent || "Pick a folder"}>
          <FolderOpen size={14} strokeWidth={2.2} /> {parent ? baseName(parent) : "Clone into…"}
        </button>
        {run ? (
          <button className="st-btn" onClick={() => api.gitCloneCancel(run.id)}>
            Cancel
          </button>
        ) : (
          <button className="btn-primary" onClick={start}>
            Clone
          </button>
        )}
      </div>
      {run ? (
        <div className="pj-clone-progress" aria-live="polite">
          <span className="pj-clone-meter">
            <i style={{ width: `${pct}%` }} />
          </span>
          <span className="pj-clone-line">{run.line}</span>
        </div>
      ) : (
        <span className={`pj-clone-hint ${error ? "err" : ""}`}>
          {error ||
            (parent && folderName
              ? `Clones to ${parent}${parent.includes("\\") ? "\\" : "/"}${folderName} · needs internet`
              : "Needs internet. Everything after the clone stays on this computer.")}
        </span>
      )}
    </div>
  );
}

function ProjectIndex() {
  const projects = useStore((s) => s.projects);
  const todos = useStore((s) => s.todos);
  const colors = useStore((s) => s.settings?.subject_colors);
  const openProject = useStore((s) => s.openProject);
  const createProject = useStore((s) => s.createProject);
  const [creating, setCreating] = useState(false);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const gridRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // Subjects that could become projects.
  const candidates = useMemo(() => {
    const taken = new Set(projects.map((p) => p.name));
    const count = new Map<string, number>();
    for (const t of todos) if (t.subject && !taken.has(t.subject)) count.set(t.subject, (count.get(t.subject) ?? 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
  }, [projects, todos]);

  const stats = (name: string) => {
    const mine = todos.filter((t) => t.subject === name);
    // Last activity: the project file's edit or the newest task, whichever is later.
    const file = (projects.find((p) => p.name === name)?.modified ?? 0) * 1000;
    const last = mine.reduce((m, t) => Math.max(m, Date.parse(t.created) || 0), file);
    return { steps: mine.length, done: mine.filter((t) => t.done).length, last };
  };
  const summits = projects.filter((p) => {
    const s = stats(p.name);
    return s.steps > 0 && s.done === s.steps;
  }).length;

  const create = (name: string, folder = "") => {
    if (!name.trim()) return;
    setCreating(false);
    setDraft("");
    createProject(name, folder);
  };
  // A project on an existing folder (a repo, a docs folder): named after the
  // folder unless a name was typed.
  const createFromFolder = async () => {
    const folder = await pickFolder("Pick the folder this project lives in");
    if (folder) create(draft.trim() || baseName(folder), folder);
  };

  useEffect(() => rootRef.current?.focus(), []);

  // N = new project; arrows walk the cards; Enter opens (cards are buttons).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e) || e.ctrlKey || e.metaKey || e.altKey || document.querySelector(".context-menu")) return;
      if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        setCreating(true);
        return;
      }
      const cards = Array.from(gridRef.current?.querySelectorAll<HTMLButtonElement>(".pj-card") ?? []);
      if (!cards.length || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
      e.preventDefault();
      const i = cards.indexOf(document.activeElement as HTMLButtonElement);
      const perRow = Math.max(1, Math.round((gridRef.current?.clientWidth ?? 1) / (cards[0].offsetWidth + 16)));
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -perRow, ArrowDown: perRow }[e.key]!;
      cards[i < 0 ? 0 : Math.max(0, Math.min(cards.length - 1, i + step))].focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const composer = creating && (
    <div className="pj-new">
      <input
        autoFocus
        className="pj-new-field"
        value={draft}
        placeholder="Project name"
        aria-label="New project name"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") create(draft);
          if (e.key === "Escape") setCreating(false);
        }}
        onBlur={(e) => {
          // Clicking "Use a folder…" (or into the clone form) keeps the composer open.
          if (!draft.trim() && !cloneOpen && !e.relatedTarget?.closest(".pj-new")) setCreating(false);
        }}
      />
      <div className="pj-new-where">
        <span>
          Notes and tasks go in a new folder in dotMD. Already have one (a code repo, a docs folder)?
        </span>
        <button className="st-btn" onMouseDown={(e) => e.preventDefault()} onClick={createFromFolder}>
          <FolderOpen size={14} strokeWidth={2.2} /> Use a folder…
        </button>
        <button
          className={`st-btn ${cloneOpen ? "on" : ""}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setCloneOpen((v) => !v)}
        >
          <GitBranch size={14} strokeWidth={2.2} /> Clone a repository…
        </button>
      </div>
      {cloneOpen && (
        <CloneForm
          name={draft}
          onDone={(folder, repoName) => {
            setCloneOpen(false);
            create(draft.trim() || repoName, folder);
          }}
          onCancel={() => setCloneOpen(false)}
        />
      )}
      {candidates.length > 0 && (
        <div className="pj-cands">
          <span className="pj-cands-label">From your subjects</span>
          {candidates.map((s) => (
            <button
              key={s}
              className="pj-cand"
              style={subjectStyle(s, colors)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => create(s)}
            >
              <i /> {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <div className="projects" ref={rootRef} tabIndex={-1}>
      <header className="view-head pj-head">
        <h1>Projects</h1>
        <span className="view-sub">
          {projects.length} {projects.length === 1 ? "project" : "projects"}
          {summits > 0 && ` · ${summits} at the summit`}
        </span>
        <span className="pj-head-gap" />
        <button className="btn-primary pj-add" onClick={() => setCreating(true)}>
          <Plus size={14} strokeWidth={2.6} /> New project <kbd>N</kbd>
        </button>
      </header>

      {composer}

      {projects.length === 0 ? (
        <div className="view-empty">
          <Eyes size={40} />
          <strong>No projects yet</strong>
          <span>A project is a folder of notes with its own tasks. Open a terminal there and an AI tool sees exactly that project.</span>
          {!creating && (
            <button className="btn-primary" onClick={() => setCreating(true)}>
              New project
            </button>
          )}
        </div>
      ) : (
        <div className="pj-grid" ref={gridRef}>
          {projects.map((p) => {
            const s = stats(p.name);
            const pct = s.steps ? Math.round((s.done / s.steps) * 100) : 0;
            return (
              <button
                key={p.name}
                className="pj-card"
                style={subjectStyle(p.name, colors)}
                onClick={() => openProject(p.name)}
              >
                <span className="pj-cover" aria-hidden>
                  <ProjectCover project={p} />
                  {pct === 100 ? (
                    <span className="pj-summit">
                      <Flag size={12} strokeWidth={2.6} /> Summit
                    </span>
                  ) : (
                    <span className="pj-card-pct">
                      {pct}
                      <small>%</small>
                    </span>
                  )}
                </span>
                <span className="pj-card-body">
                <span className="pj-card-text">
                  <span className="pj-card-name">{p.name}</span>
                  <span className="pj-card-meta">
                    {s.steps > 0 && (
                      <>
                        <b>
                          {s.done}/{s.steps}
                        </b>{" "}
                        steps
                      </>
                    )}
                    {s.steps === 0 && "No steps yet"}
                    {s.last > 0 && " · "}
                    {s.last > 0 && `Edited ${edited(s.last)}`}
                  </span>
                </span>
                {/* Percentage complete, in the project colour. */}
                <span
                  className="pj-bar"
                  role="progressbar"
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={`${pct}% complete`}
                >
                  <i style={{ width: `${pct}%` }} />
                </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** The project description: a paragraph that keeps its line breaks. Click to
 *  edit in a growing text box; Enter saves, Shift+Enter breaks the line, Esc
 *  cancels, clicking away saves. (Not Ctrl+Enter: that's file-&-clear.) */
function DescriptionField({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const t = ref.current;
    if (!t) return;
    t.style.height = "auto";
    t.style.height = `${t.scrollHeight}px`;
  }, [editing, draft]);
  if (editing) {
    return (
      <textarea
        ref={ref}
        autoFocus
        rows={3}
        className="pj-about-text editing"
        value={draft}
        aria-label="Description"
        placeholder="What is this project, and what's in it?"
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => {
          const n = e.currentTarget.value.length;
          e.currentTarget.setSelectionRange(n, n);
        }}
        onBlur={() => {
          setEditing(false);
          const v = draft.trim();
          if (v !== value) onCommit(v);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            e.currentTarget.blur();
          }
          if (e.key === "Escape") {
            setDraft(value);
            setEditing(false);
          }
        }}
      />
    );
  }
  return (
    <button
      className={`pj-about-text ${value ? "" : "empty"}`}
      title="Edit description"
      onClick={() => {
        setDraft(value);
        setEditing(true);
      }}
    >
      {value || "Add a description"}
    </button>
  );
}

// Planner rail ----------------------------------------------------------------
/* The right side of a project page: when the next deadline is (Schedule), the
   project's deadlines on a mini month (click a day → Tasks shows that day),
   and what's due soon (Up next). Built only from task deadlines. */

const DAY_MS = 86_400_000;
const daysUntil = (from: string, to: string) =>
  Math.round((parseIso(to).getTime() - parseIso(from).getTime()) / DAY_MS);
const addDays = (iso: string, n: number) => {
  const d = parseIso(iso);
  d.setDate(d.getDate() + n);
  return ymd(d);
};
const byDeadline = (a: Item, b: Item) =>
  `${a.todo.deadline}|${a.todo.created}`.localeCompare(`${b.todo.deadline}|${b.todo.created}`);

function ScheduleCard({ items, today, onPick }: { items: Item[]; today: string; onPick: (index: number) => void }) {
  const open = items.filter((i) => !i.todo.done);
  const dated = open.filter((i) => i.todo.deadline).sort(byDeadline);
  const late = dated.filter((i) => i.todo.deadline < today);
  const upcoming = dated.filter((i) => i.todo.deadline >= today);
  const next = upcoming[0];
  const last = dated[dated.length - 1];
  const undated = open.length - dated.length;

  let big: ReactNode;
  if (next) {
    const n = daysUntil(today, next.todo.deadline);
    big =
      n === 0 ? (
        <b>Today</b>
      ) : n === 1 ? (
        <b>Tomorrow</b>
      ) : (
        <>
          <b>{n}</b>
          <span>days</span>
        </>
      );
  } else if (late.length) {
    big = (
      <>
        <b className="late">{late.length}</b>
        <span>overdue</span>
      </>
    );
  }

  const meta: ReactNode[] = [];
  if (next && late.length) meta.push(<span key="l" className="late">{late.length} overdue</span>);
  if (last && last !== next && last.todo.deadline >= today)
    meta.push(<span key="e">last deadline {dueLabel(last.todo.deadline)}</span>);
  if (undated) meta.push(<span key="u">{undated} without a date</span>);

  const lead = next ?? late[0];
  return (
    <section className="pj-rail-card pj-sched" aria-label="Schedule">
      <h2 className="cal-label">{next ? "Next deadline" : "Schedule"}</h2>
      {lead ? (
        <>
          <div className="pj-sched-big">{big}</div>
          <button className="pj-sched-task" onClick={() => onPick(lead.index)} title="Edit task">
            {lead.todo.text}
          </button>
        </>
      ) : (
        <p className="pj-sched-none">
          {items.length && !open.length
            ? `All ${items.length} tasks done.`
            : "No deadlines yet. Give a task a due date and it shows up here and on the month."}
        </p>
      )}
      {meta.length > 0 && (
        <p className="pj-sched-meta">
          {meta.map((m, i) => (
            <span key={i}>
              {i > 0 && " · "}
              {m}
            </span>
          ))}
        </p>
      )}
    </section>
  );
}

const LETTERS = ["S", "M", "T", "W", "T", "F", "S"];

function MiniMonth({
  items,
  today,
  selected,
  onPick,
}: {
  items: Item[];
  today: string;
  selected: string | null;
  onPick: (iso: string) => void;
}) {
  const [cursor, setCursor] = useState(() => {
    const d = parseIso(selected ?? today);
    return { y: d.getFullYear(), m: d.getMonth() };
  });
  const shift = (n: number) =>
    setCursor(({ y, m }) => {
      const d = new Date(y, m + n, 1);
      return { y: d.getFullYear(), m: d.getMonth() };
    });
  const byDay = useMemo(() => {
    const map = new Map<string, Item[]>();
    for (const i of items) if (i.todo.deadline) map.set(i.todo.deadline, [...(map.get(i.todo.deadline) ?? []), i]);
    return map;
  }, [items]);

  const first = new Date(cursor.y, cursor.m, 1);
  const days = new Date(cursor.y, cursor.m + 1, 0).getDate();
  const cells: (Date | null)[] = [
    ...Array.from({ length: first.getDay() }, () => null),
    ...Array.from({ length: days }, (_, i) => new Date(cursor.y, cursor.m, i + 1)),
  ];
  const thisYear = cursor.y === parseIso(today).getFullYear();

  return (
    <section className="pj-rail-card pj-month" aria-label="Deadlines this month">
      <div className="mini-head">
        <span className="mini-title">
          {first.toLocaleDateString(undefined, { month: "long" })}
          {thisYear ? "" : ` ${cursor.y}`}
        </span>
        <button className="icon-btn" aria-label="Previous month" onClick={() => shift(-1)}>
          <ChevronLeft size={15} strokeWidth={2.2} />
        </button>
        <button className="icon-btn" aria-label="Next month" onClick={() => shift(1)}>
          <ChevronRight size={15} strokeWidth={2.2} />
        </button>
      </div>
      <div className="mini-grid">
        {LETTERS.map((l, i) => (
          <span key={i} className="mini-wd">
            {l}
          </span>
        ))}
        {cells.map((d, i) => {
          if (!d) return <span key={`e${i}`} className="mini-day empty" />;
          const iso = ymd(d);
          const due = byDay.get(iso) ?? [];
          const open = due.filter((x) => !x.todo.done);
          const late = open.length > 0 && iso < today;
          return (
            <button
              key={iso}
              className={`mini-day ${iso === today ? "cal-today" : ""} ${iso === selected ? "selected" : ""} ${
                iso < today ? "past" : ""
              }`}
              aria-pressed={iso === selected}
              aria-label={`${d.toLocaleDateString(undefined, { month: "long", day: "numeric" })}${
                due.length ? `, ${due.length} ${due.length === 1 ? "task" : "tasks"}` : ""
              }`}
              onClick={() => onPick(iso)}
            >
              {d.getDate()}
              {due.length > 0 && (
                <span className="mini-dots">
                  {late ? (
                    <i className="late" />
                  ) : (
                    (open.length ? open : due).slice(0, 3).map((x) => (
                      <i key={x.index} className={x.todo.done ? "done" : ""} />
                    ))
                  )}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}

const UP_NEXT_CAP = 6;

function UpNext({
  items,
  today,
  onToggle,
  onPick,
}: {
  items: Item[];
  today: string;
  onToggle: (index: number) => void;
  onPick: (index: number) => void;
}) {
  // Weeks run Sunday → Saturday, like the Calendar.
  const weekEnd = addDays(today, 6 - parseIso(today).getDay());
  const nextEnd = addDays(weekEnd, 7);
  const open = items.filter((i) => !i.todo.done && i.todo.deadline).sort(byDeadline);
  const groups = [
    { label: "Overdue", late: true, rows: open.filter((i) => i.todo.deadline < today) },
    { label: "This week", late: false, rows: open.filter((i) => i.todo.deadline >= today && i.todo.deadline <= weekEnd) },
    { label: "Next week", late: false, rows: open.filter((i) => i.todo.deadline > weekEnd && i.todo.deadline <= nextEnd) },
  ];
  let budget = UP_NEXT_CAP;
  const shown = groups
    .map((g) => {
      const rows = g.rows.slice(0, Math.max(0, budget));
      budget -= rows.length;
      return { ...g, rows, more: g.rows.length - rows.length };
    })
    .filter((g) => g.rows.length || g.more);
  if (!shown.length) return null;

  return (
    <section className="pj-rail-card pj-next" aria-label="Up next">
      {shown.map((g) => (
        <div key={g.label} className="pj-next-group">
          <h3 className={`pj-next-label ${g.late ? "late" : ""}`}>
            {g.label} <span>{g.rows.length + g.more}</span>
          </h3>
          {g.rows.map(({ todo, index }) => (
            <div key={index} className="pj-next-row" onClick={() => onPick(index)}>
              <input
                type="checkbox"
                className="check"
                checked={false}
                aria-label="Mark as done"
                onChange={() => onToggle(index)}
                onClick={(e) => e.stopPropagation()}
              />
              <span className="pj-next-title">{todo.text}</span>
              <span className={`pj-next-due ${g.late ? "late" : ""}`}>{dueLabel(todo.deadline)}</span>
            </div>
          ))}
          {g.more > 0 && <span className="pj-next-more">+{g.more} more</span>}
        </div>
      ))}
    </section>
  );
}

// Project page ----------------------------------------------------------------

/** Click-to-edit text: Enter / blur saves, Esc cancels. */
function InlineField({
  value,
  placeholder,
  className,
  onCommit,
  label,
}: {
  value: string;
  placeholder: string;
  className: string;
  onCommit: (v: string) => void;
  label: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  if (editing) {
    return (
      <input
        autoFocus
        className={`${className} pj-field editing`}
        value={draft}
        aria-label={label}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={() => {
          setEditing(false);
          if (draft.trim() !== value) onCommit(draft.trim());
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") {
            setDraft(value);
            setEditing(false);
          }
        }}
      />
    );
  }
  return (
    <button
      className={`${className} pj-field ${value ? "" : "empty"}`}
      title={`Edit ${label.toLowerCase()}`}
      onClick={() => {
        setDraft(value);
        setEditing(true);
      }}
    >
      {value || placeholder}
    </button>
  );
}


// Project page ------------------------------------------------------------------

type Section = "tasks" | "gallery" | "notes" | "git";

/** Type-ahead picker for linking a note: matches by name or first line, and
 *  offers "New note …" when nothing has that exact name. */
/** One-line input for a new note's name ("docs/spec" makes the folder too). */
function NewNoteRow({ depth, onDone }: { depth: number; onDone: (name: string) => void }) {
  return (
    <NameRow depth={depth} icon={<Plus className="pj-note-icon" size={15} strokeWidth={2.2} />} placeholder="Note name (docs/spec makes a folder)" label="New note name" onDone={onDone} />
  );
}

/** One-line name input in the tree (new note, new folder). Enter / blur
 *  commits, Esc commits "" (= cancel). */
function NameRow({
  depth,
  icon,
  placeholder,
  label,
  onDone,
}: {
  depth: number;
  icon: ReactNode;
  placeholder: string;
  label: string;
  onDone: (name: string) => void;
}) {
  return (
    <div className="pj-note pj-note-new" style={{ "--indent": `${depth * 18}px` } as CSSProperties}>
      {icon}
      <input
        autoFocus
        className="pj-note-input"
        placeholder={placeholder}
        aria-label={label}
        onBlur={(e) => onDone(e.currentTarget.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") e.currentTarget.blur();
          if (e.key === "Escape") {
            e.currentTarget.value = "";
            e.currentTarget.blur();
          }
        }}
      />
    </div>
  );
}

/** Pick a note from outside this project to move into its folder, or name a new one. */
function NotePicker({
  project,
  onLink,
  onCreate,
  onClose,
}: {
  project: string;
  onLink: (name: string) => void;
  onCreate: (name: string) => void;
  onClose: () => void;
}) {
  const notes = useStore((s) => s.notes);
  const label = (n: api.NoteMeta) => api.noteLabel(n.name);
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const ref = useRef<HTMLDivElement>(null);

  const query = q.trim().toLowerCase();
  const matches = notes
    .filter((n) => n.project !== project)
    .filter((n) => !query || label(n).toLowerCase().includes(query) || n.title.toLowerCase().includes(query))
    .sort((a, b) => {
      // Names that start with the query first, then newest.
      const sa = query && label(a).toLowerCase().startsWith(query) ? 0 : 1;
      const sb = query && label(b).toLowerCase().startsWith(query) ? 0 : 1;
      return sa - sb || b.modified - a.modified;
    })
    .slice(0, 8);
  const exact = notes.some((n) => n.project === project && n.path.toLowerCase() === query);
  const rows: { name: string; create?: boolean; meta?: api.NoteMeta }[] = [
    ...matches.map((n) => ({ name: n.name, meta: n })),
    ...(query && !exact ? [{ name: q.trim(), create: true }] : []),
  ];
  const cur = Math.min(hi, Math.max(0, rows.length - 1));

  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("mousedown", away);
    return () => window.removeEventListener("mousedown", away);
  }, [onClose]);

  const pick = (r: (typeof rows)[number]) => (r.create ? onCreate(r.name) : onLink(r.name));

  return (
    <div className="pj-picker" ref={ref}>
      <input
        autoFocus
        className="pj-picker-input"
        placeholder="Find a note, or name a new one"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setHi(0);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "ArrowDown") setHi(Math.min(rows.length - 1, cur + 1));
          else if (e.key === "ArrowUp") setHi(Math.max(0, cur - 1));
          else if (e.key === "Enter" && rows[cur]) pick(rows[cur]);
          else if (e.key === "Escape") onClose();
          else return;
          e.preventDefault();
        }}
      />
      <div className="pj-picker-list" role="listbox">
        {rows.length === 0 && (
          <span className="pj-picker-empty">{notes.length ? "Every note is already in this project" : "No notes yet"}</span>
        )}
        {rows.map((r, i) => (
          <button
            key={`${r.create ? "+" : ""}${r.name}`}
            role="option"
            aria-selected={i === cur}
            className={`pj-picker-row ${i === cur ? "hi" : ""} ${r.create ? "create" : ""}`}
            onMouseEnter={() => setHi(i)}
            onClick={() => pick(r)}
          >
            {r.create ? <Plus size={14} strokeWidth={2.4} /> : <FileText size={14} strokeWidth={2} />}
            <span className="pj-picker-name">{r.create ? `New note “${r.name}”` : api.noteLabel(r.name)}</span>
            {r.meta?.project && <span className="pj-picker-when">from {r.meta.project}</span>}
            {r.meta && !r.meta.project && <span className="pj-picker-when">{edited(r.meta.modified * 1000)}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Where the project's files live ("In dotMD" or the linked path). Click
 *  copies the full path; the pill says "Copied" for a moment. */
function PathPill({ project }: { project: Project }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await copyProjectPath(project);
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1400);
    } catch (e) {
      useStore.getState().showNotice(`Couldn't copy the path: ${e}`);
    }
  };
  return (
    <button
      className={`pj-path ${copied ? "copied" : ""}`}
      title={`${project.dir}\nClick to copy the path`}
      aria-label={copied ? "Path copied" : `Copy the path: ${project.dir}`}
      onClick={copy}
    >
      {copied ? (
        <Check size={12} strokeWidth={2.6} />
      ) : project.folder ? (
        <Link2 size={12} strokeWidth={2.4} />
      ) : (
        <Folder size={12} strokeWidth={2.4} />
      )}
      <span>{copied ? "Path copied" : project.folder ? <bdi dir="ltr">{project.dir}</bdi> : "In dotMD"}</span>
      {!copied && <Copy className="pj-path-copy" size={11} strokeWidth={2.4} />}
    </button>
  );
}

/** Top-bar "Copy path" button (beside Terminal / Folder); "Copied" for a moment. */
function CopyPathButton({ project }: { project: Project }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      className={`st-btn quiet-icon pj-tool ${copied ? "copied" : ""}`}
      title={`Copy this project's folder path\n${project.dir}`}
      aria-label={copied ? "Path copied" : "Copy path"}
      onClick={async () => {
        try {
          await copyProjectPath(project);
          setCopied(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1400);
        } catch (e) {
          useStore.getState().showNotice(`Couldn't copy the path: ${e}`);
        }
      }}
    >
      {copied ? <Check size={15} strokeWidth={2.4} /> : <Copy size={15} strokeWidth={2.2} />}
      {copied ? "Copied" : "Copy path"}
    </button>
  );
}

/** Put the project folder's absolute path on the clipboard. */
async function copyProjectPath(project: Project) {
  const dir = project.dir || (await api.projectFolder(project.name));
  await navigator.clipboard.writeText(dir);
}

/** The project's gallery pictures, kept fresh from disk. */
function useGallery(project: string) {
  const [images, setImages] = useState<api.GalleryImage[]>([]);
  const reload = useMemo(
    () => () =>
      api
        .listGallery(project)
        .then(setImages)
        .catch(() => setImages([])),
    [project],
  );
  useEffect(() => {
    reload();
    let t: number | undefined;
    const un = listen("gallery-changed", () => {
      window.clearTimeout(t);
      t = window.setTimeout(reload, 150);
    });
    return () => {
      window.clearTimeout(t);
      un.then((f) => f());
    };
  }, [reload]);
  return { images, reload };
}

const TILE_MIN = 150;
const TILE_GAP = 10;

/** Gallery: one row of 16:10 tiles (a "+N" tile opens the rest), or every
 *  picture when expanded. Paste (Ctrl+V) and Add… are handled by the page. */
function Gallery({
  images,
  sel,
  focused,
  expanded,
  fresh,
  onExpand,
  onPick,
  onOpen,
  onMenu,
  onAdd,
}: {
  images: api.GalleryImage[];
  sel: number;
  focused: boolean;
  expanded: boolean;
  fresh: Set<string>;
  onExpand: (v: boolean) => void;
  onPick: (i: number) => void;
  onOpen: (i: number) => void;
  onMenu: (e: React.MouseEvent, i: number) => void;
  onAdd: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [cols, setCols] = useState(4);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => setCols(Math.max(1, Math.floor((el.clientWidth + TILE_GAP) / (TILE_MIN + TILE_GAP))));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const overflow = !expanded && images.length > cols;
  const shown = overflow ? images.slice(0, cols - 1) : images;
  const hidden = images.length - shown.length;

  return (
    <div ref={ref} className="pj-gallery" style={{ "--cols": cols } as CSSProperties}>
      {images.length === 0 ? (
        <button className="pj-shot pj-shot-empty" onClick={onAdd}>
          <ImagePlus size={18} strokeWidth={2} />
          <span>
            Paste a screenshot (<kbd>Ctrl</kbd> <kbd>V</kbd>) or <b>add one…</b>
          </span>
        </button>
      ) : (
        <>
          {shown.map((img, i) => (
            <button
              key={img.file}
              className={`pj-shot ${focused && i === sel ? "pj-sel" : ""} ${fresh.has(img.file) ? "fresh" : ""}`}
              title={img.file}
              aria-label={`Open ${img.file}`}
              onClick={() => {
                onPick(i);
                onOpen(i);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                onPick(i);
                onMenu(e, i);
              }}
            >
              <img src={convertFileSrc(img.path)} alt="" loading="lazy" draggable={false} />
            </button>
          ))}
          {overflow && (
            <button
              className={`pj-shot pj-shot-more ${focused && sel >= shown.length ? "pj-sel" : ""}`}
              onClick={() => onExpand(true)}
              aria-label={`Show all ${images.length} pictures`}
            >
              <img src={convertFileSrc(images[shown.length].path)} alt="" loading="lazy" draggable={false} />
              <span>+{hidden}</span>
            </button>
          )}
        </>
      )}
    </div>
  );
}

// Tasks tab: open tasks by when they're due.
type TaskGroup = { key: string; label: string; late?: boolean; rows: Item[] };
function groupTasks(open: Item[], today: string): TaskGroup[] {
  const weekEnd = addDays(today, 6 - parseIso(today).getDay());
  const groups: TaskGroup[] = [
    { key: "late", label: "Overdue", late: true, rows: [] },
    { key: "today", label: "Today", rows: [] },
    { key: "week", label: "This week", rows: [] },
    { key: "later", label: "Later", rows: [] },
    { key: "none", label: "No date", rows: [] },
  ];
  for (const i of open) {
    const d = i.todo.deadline;
    const g = !d ? 4 : d < today ? 0 : d === today ? 1 : d <= weekEnd ? 2 : 3;
    groups[g].rows.push(i);
  }
  return groups.filter((g) => g.rows.length);
}

type Tab = "overview" | "tasks" | "git";
const TABS: { id: Tab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "tasks", label: "Tasks" },
  { id: "git", label: "Git" },
];
const tabKey = (name: string) => `dotmd-project-tab:${name}`;
function savedTab(name: string): Tab {
  try {
    const t = localStorage.getItem(tabKey(name));
    return t === "tasks" || t === "git" ? t : "overview";
  } catch {
    return "overview";
  }
}
// Overview → Files: the notes tree, or every file in the folder.
type FilesMode = "notes" | "all";
const filesKey = (name: string) => `dotmd-project-files:${name}`;
function savedFiles(name: string): FilesMode {
  try {
    return localStorage.getItem(filesKey(name)) === "all" ? "all" : "notes";
  } catch {
    return "notes";
  }
}

function ProjectPage({ project }: { project: Project }) {
  const colors = useStore((s) => s.settings?.subject_colors);
  const openProject = useStore((s) => s.openProject);
  const updateProject = useStore((s) => s.updateProject);
  const renameSubject = useStore((s) => s.renameSubject);
  const deleteProject = useStore((s) => s.deleteProject);
  const toggleTodoAt = useStore((s) => s.toggleTodoAt);
  const editingTodo = useStore((s) => s.editingTodo);
  const allNotes = useStore((s) => s.notes);
  const openNote = useStore((s) => s.openNote);
  const linkNote = useStore((s) => s.linkNote);
  const unlinkNote = useStore((s) => s.unlinkNote);
  const newProjectNote = useStore((s) => s.newProjectNote);
  const renameNote = useStore((s) => s.renameNote);
  const removeNote = useStore((s) => s.removeNote);
  const revealNote = useStore((s) => s.revealNote);
  const refreshProjects = useStore((s) => s.refreshProjects);
  const refreshNotes = useStore((s) => s.refreshNotes);
  const reloadTodos = useStore((s) => s.reloadTodos);

  const items = useProjectTasks(project.name);
  const steps = items.length;
  const done = items.filter((i) => i.todo.done).length;
  const today = todayIso();
  const summit = steps > 0 && done === steps;

  // Open: soonest due first, undated after (oldest first). Done: newest first.
  const openTasks = useMemo(() => {
    const key = (t: Todo) => `${t.deadline ? `0${t.deadline}` : "1"}|${t.created}`;
    return items.filter((i) => !i.todo.done).sort((a, b) => key(a.todo).localeCompare(key(b.todo)));
  }, [items]);
  const doneTasks = useMemo(() => {
    const key = (t: Todo) => `${t.deadline || ""}|${t.created}`;
    return items.filter((i) => i.todo.done).sort((a, b) => key(b.todo).localeCompare(key(a.todo)));
  }, [items]);

  const [tab, setTabState] = useState<Tab>(() => savedTab(project.name));
  const setTab = (t: Tab) => {
    setTabState(t);
    setSection(t === "tasks" ? "tasks" : t === "git" ? "git" : "gallery");
    try {
      localStorage.setItem(tabKey(project.name), t);
    } catch {
      /* per-viewer convenience only */
    }
  };
  const groups = useMemo(() => groupTasks(openTasks, today), [openTasks, today]);
  const [showDone, setShowDone] = useState(false);
  // A day picked on the rail's mini month: Tasks shows only what's due then.
  const [day, setDay] = useState<string | null>(null);
  const dayTasks = useMemo(
    () => (day ? [...openTasks, ...doneTasks].filter((i) => i.todo.deadline === day) : null),
    [day, openTasks, doneTasks],
  );
  // Rows in on-screen order (the keyboard walks this).
  const groupedOpen = useMemo(() => groups.flatMap((g) => g.rows), [groups]);
  const taskRows = dayTasks ?? (showDone ? [...groupedOpen, ...doneTasks] : groupedOpen);
  const pickDay = (iso: string) => {
    setDay((d) => (d === iso ? null : iso));
    setTabState("tasks");
    setSection("tasks");
    setSel(0);
  };

  // Its notes = the .md files in its folder, shown as a tree.
  const myNotes = useMemo(() => allNotes.filter((n) => n.project === project.name), [allNotes, project.name]);
  const allFolders = useStore((s) => s.folders);
  const myFolders = useMemo(
    () => allFolders.filter((f) => f.project === project.name).map((f) => f.path),
    [allFolders, project.name],
  );
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const noteRows = useMemo(() => buildTree(myNotes, myFolders, collapsed), [myNotes, myFolders, collapsed]);
  const expand = (path: string) =>
    setCollapsed((c) => {
      if (!c.has(path)) return c;
      const next = new Set(c);
      next.delete(path);
      return next;
    });
  // Folder ids are `@<stem>/<path>`; "" = the project's top level.
  const folderId = (path: string) => (path ? `@${project.stem}/${path}` : `@${project.stem}`);
  const folderOfNote = (id: string) => {
    const path = allNotes.find((n) => n.name === id)?.path ?? "";
    return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  };
  const [newFolderIn, setNewFolderIn] = useState<string | null>(null);
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null);
  const [folderMenu, setFolderMenu] = useState<{ x: number; y: number; note: string } | null>(null);
  const moveNote = useStore((s) => s.moveNote);
  const createFolder = useStore((s) => s.createFolder);
  const renameFolder = useStore((s) => s.renameFolder);
  const deleteFolder = useStore((s) => s.deleteFolder);

  const moveTo = (note: string, folder: string) => {
    if (folderOfNote(note) === folder) return;
    expand(folder);
    moveNote(note, folderId(folder)).then((err) => err && useStore.getState().showNotice(err));
  };
  const makeFolder = (parent: string, name: string) => {
    setNewFolderIn(null);
    const n = name.trim().replace(/^\/+|\/+$/g, "");
    if (!n) return;
    expand(parent);
    createFolder(folderId(parent ? `${parent}/${n}` : n)).then((err) => err && useStore.getState().showNotice(err));
  };
  const commitFolderRename = (path: string, to: string) => {
    setRenamingFolder(null);
    const name = to.trim();
    if (!name || name === path.split("/").pop()) return;
    renameFolder(folderId(path), name).then((err) => err && useStore.getState().showNotice(err));
  };

  // Drag a note onto a folder row (or the Notes header = top level). Pointer
  // events, not HTML5 drag-and-drop: Tauri's file-drop handling swallows
  // those on Windows.
  const [drag, setDrag] = useState<{ label: string; x: number; y: number } | null>(null);
  const [dropOn, setDropOn] = useState<string | null>(null);
  const dragRef = useRef<{ id: string; label: string; x: number; y: number; on: boolean; target: string | null } | null>(null);
  const justDragged = useRef(false);
  const startDrag = (e: React.PointerEvent, id: string, label: string) => {
    if (e.button !== 0 || renamingNote === id) return;
    dragRef.current = { id, label, x: e.clientX, y: e.clientY, on: false, target: null };
    const move = (ev: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (!d.on && Math.hypot(ev.clientX - d.x, ev.clientY - d.y) < 5) return;
      d.on = true;
      setDrag({ label: d.label, x: ev.clientX, y: ev.clientY });
      const el = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-drop]");
      const target = el?.dataset.drop ?? null;
      d.target = target !== null && target !== folderOfNote(d.id) ? target : null;
      setDropOn(d.target);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      const d = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      setDropOn(null);
      if (!d?.on) return;
      // The click that follows this pointerup must not open the note.
      justDragged.current = true;
      window.setTimeout(() => (justDragged.current = false), 0);
      if (d.target !== null) moveTo(d.id, d.target);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const toggleFolder = (path: string) =>
    setCollapsed((c) => {
      const next = new Set(c);
      next.has(path) ? next.delete(path) : next.add(path);
      return next;
    });
  // New note: typed name may include folders ("docs/spec"); `newIn` = the
  // folder it was started from.
  const [newIn, setNewIn] = useState<string | null>(null);
  const [renamingNote, setRenamingNote] = useState<string | null>(null);

  const [newMenu, setNewMenu] = useState<{ x: number; y: number } | null>(null);
  const newMenuWasOpen = useRef(false);
  // A new top-level note / folder row: first in the tree card.
  const topNewRows = (
    <>
      {newIn === "" && <NewNoteRow depth={0} onDone={(name) => createIn("", name)} />}
      {newFolderIn === "" && (
        <NameRow
          depth={0}
          icon={<FolderPlus className="pj-note-icon" size={15} strokeWidth={2.2} />}
          placeholder="Folder name"
          label="New folder name"
          onDone={(name) => makeFolder("", name)}
        />
      )}
    </>
  );

  const [section, setSection] = useState<Section>(() => {
    const t = savedTab(project.name);
    return t === "tasks" ? "tasks" : t === "git" ? "git" : "gallery";
  });
  const [sel, setSel] = useState(0);
  const [noteSel, setNoteSel] = useState(0);
  const [adding, setAdding] = useState(false);
  const [linking, setLinking] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [noteMenu, setNoteMenu] = useState<{ x: number; y: number; row: TreeRow } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);

  useEffect(() => rootRef.current?.focus(), []);
  useEffect(() => setSel((s) => Math.min(s, Math.max(0, taskRows.length - 1))), [taskRows.length]);
  useEffect(() => setNoteSel((s) => Math.min(s, Math.max(0, noteRows.length - 1))), [noteRows.length]);
  useEffect(() => {
    mainRef.current?.querySelector(".pj-sel")?.scrollIntoView({ block: "nearest" });
  }, [sel, noteSel, section]);

  // Gallery: <project>/gallery/. Paste anywhere on the page (outside a text
  // field) or Add… a few files; new tiles peel on.
  const { images, reload: reloadGallery } = useGallery(project.name);
  const [shotSel, setShotSel] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [preview, setPreview] = useState<number | null>(null);
  const [shotMenu, setShotMenu] = useState<{ x: number; y: number; file: string } | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const showUndo = useStore((s) => s.showUndo);
  useEffect(() => setShotSel((s) => Math.min(s, Math.max(0, images.length - 1))), [images.length]);
  const added = async (got: api.GalleryImage[]) => {
    if (!got.length) return;
    setFresh(new Set(got.map((g) => g.file)));
    setTabState("overview");
    setSection("gallery");
    setShotSel(0);
    await reloadGallery();
  };
  const addShots = async () => {
    const picked = await open({
      multiple: true,
      directory: false,
      title: `Add pictures to ${project.name}`,
      filters: [{ name: "Images", extensions: IMAGE_EXTS }],
    }).catch(() => null);
    const paths = Array.isArray(picked) ? picked : typeof picked === "string" ? [picked] : [];
    if (!paths.length) return;
    try {
      await added(await api.importGalleryImages(project.name, paths));
    } catch (e) {
      useStore.getState().showNotice(String(e));
    }
  };
  const trashShot = async (file: string) => {
    try {
      const id = await api.trashGalleryImage(project.name, file);
      await reloadGallery();
      showUndo(`Moved ${file} to the trash`, async () => {
        await api.restoreImage(id).catch((e) => useStore.getState().showNotice(String(e)));
        await reloadGallery();
      });
    } catch (e) {
      useStore.getState().showNotice(String(e));
    }
  };
  // Ctrl+V with image data, while no text field has focus.
  const pasteState = useRef({ blocked: false });
  pasteState.current.blocked = editingTodo !== null || preview !== null;
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      if (pasteState.current.blocked) return;
      const item = Array.from(e.clipboardData?.items ?? []).find((i) => i.kind === "file" && i.type in MIME_EXT);
      const file = item?.getAsFile();
      if (!item || !file) return;
      e.preventDefault();
      const ext = MIME_EXT[item.type]; // read now: the item is dead after the event
      file
        .arrayBuffer()
        .then((buf) => api.saveGalleryImage(project.name, new Uint8Array(buf), ext))
        .then((img) => added([img]))
        .catch((err) => useStore.getState().showNotice(`Couldn't paste the picture: ${err}`));
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.name]);
  // The preview walks the same list; its data shape is Storage's.
  const previewImages = useMemo(
    () => images.map((g) => ({ file: g.file, bytes: g.bytes, modified: g.modified, used_by: [], used_in_trash: 0, used_by_projects: [] })),
    [images],
  );
  const srcFor = useMemo(() => {
    const byFile = new Map(images.map((g) => [g.file, convertFileSrc(g.path)]));
    return (file: string) => byFile.get(file) ?? "";
  }, [images]);
  useEffect(() => {
    if (preview !== null && preview >= images.length) setPreview(images.length ? images.length - 1 : null);
  }, [preview, images.length]);

  // Files: Notes (the tree) | All files; previews for files that aren't notes.
  const [filesMode, setFilesModeState] = useState<FilesMode>(() => savedFiles(project.name));
  const setFilesMode = (m: FilesMode) => {
    setFilesModeState(m);
    setSection("notes");
    try {
      localStorage.setItem(filesKey(project.name), m);
    } catch {
      /* per-viewer convenience only */
    }
  };
  const noteIds = useMemo(() => new Set(myNotes.map((n) => n.name)), [myNotes]);
  const filesKeys = useRef<((k: string) => boolean) | null>(null);
  const [filePreview, setFilePreview] = useState<string | null>(null);
  const [fileImages, setFileImages] = useState<{ rels: string[]; index: number } | null>(null);
  const fileImageList = useMemo(
    () =>
      (fileImages?.rels ?? []).map((rel) => ({
        file: rel,
        bytes: 0,
        modified: 0,
        used_by: [],
        used_in_trash: 0,
        used_by_projects: [],
      })),
    [fileImages],
  );
  const fileSrc = useMemo(() => {
    const sep = project.dir.includes("\\") ? "\\" : "/";
    return (rel: string) => convertFileSrc(`${project.dir}${sep}${rel.split("/").join(sep)}`);
  }, [project.dir]);
  const showImage = (rel: string, siblings: string[]) => {
    const rels = siblings.includes(rel) ? siblings : [rel];
    setFileImages({ rels, index: Math.max(0, rels.indexOf(rel)) });
  };
  // A link in the README to a file: an image, or the text preview.
  const openFileLink = (rel: string) => {
    const name = rel.split("/").pop() ?? rel;
    const id = `@${project.stem}/${rel.replace(/\.md$/i, "")}`;
    if (/\.md$/i.test(name) && noteIds.has(id)) return openOne(id);
    if (IMAGE_EXTS.includes((name.split(".").pop() ?? "").toLowerCase())) return showImage(rel, [rel]);
    setFilePreview(rel);
  };

  // Git tab: the repository's facts (also its rail) and the log's keys.
  const { info: git, reload: reloadGit } = useGitInfo(project.name);
  const gitKeys = useRef<((k: string) => boolean) | null>(null);

  const pickLogo = async () => {
    const path = await open({
      multiple: false,
      directory: false,
      filters: [{ name: "Images", extensions: IMAGE_EXTS }],
    }).catch(() => null);
    if (typeof path !== "string") return;
    const logo = await api.importImage(path).catch(() => "");
    if (logo) updateProject({ ...project, logo });
  };

  // Leave the full view so the note shows in the editor.
  const toEditor = () => useStore.setState({ activeView: null });
  const openOne = (name: string) => openNote(name, "pin").then(toEditor);
  const createIn = (folder: string, name: string) => {
    setNewIn(null);
    if (!name.trim()) return;
    newProjectNote(project.name, name, folder).then((err) => (err ? useStore.getState().showNotice(err) : toEditor()));
  };
  const activate = (row: TreeRow | undefined) => {
    if (!row) return;
    if (row.kind === "folder") toggleFolder(row.path);
    else openOne(row.meta.name);
  };

  // Point the project at a folder on disk (its notes move there), or back
  // to a folder in dotMD's data.
  const afterFolderChange = async () => {
    await refreshProjects();
    await refreshNotes();
    await reloadTodos();
  };
  const linkFolder = async () => {
    const folder = await pickFolder(`Pick the folder for ${project.name}`);
    if (!folder) return;
    try {
      await api.linkProjectFolder(project.name, folder);
    } catch (e) {
      useStore.getState().showNotice(String(e));
      return;
    }
    await afterFolderChange();
  };
  // Armed from the ⋯ menu (two clicks): the folder and its files stay on
  // disk; the project gets a new, empty folder in dotMD.
  const [unlinkArmed, setUnlinkArmed] = useState(false);
  const unlinkFolder = async () => {
    await api.unlinkProjectFolder(project.name).catch((e) => useStore.getState().showNotice(String(e)));
    await afterFolderChange();
  };

  // 1 / 2 pick the tab. Overview: Tab switches Gallery ↔ Notes; arrows pick
  // in the focused one (Gallery: Enter preview, Delete trash; Notes: Enter
  // open, F2 rename, Delete trash). Tasks: ↑/↓ pick, Space done, Enter edit.
  // N add task, L move a note in, Esc back to all projects. Re-bound every
  // render (cheap) so it never reads stale rows.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (
        editingTodo !== null ||
        adding ||
        linking ||
        newIn !== null ||
        renamingNote !== null ||
        newFolderIn !== null ||
        renamingFolder !== null ||
        folderMenu ||
        newMenu ||
        menu ||
        noteMenu ||
        shotMenu ||
        preview !== null ||
        filePreview !== null ||
        fileImages !== null ||
        document.querySelector(".context-menu")
      )
        return;
      const k = e.key;
      // The Git tab and All files take their keys first (Esc on a commit page = back to the log).
      if (tab === "git" && gitKeys.current?.(k)) return e.preventDefault();
      if (tab === "overview" && section === "notes" && filesMode === "all" && k !== "Escape" && filesKeys.current?.(k))
        return e.preventDefault();
      if (k === "Escape") day ? setDay(null) : openProject(null);
      else if (k === "1") setTab("overview");
      else if (k === "2") setTab("tasks");
      else if (k === "3") setTab("git");
      else if (k === "Tab") {
        if (tab === "overview") setSection((s) => (s === "gallery" ? "notes" : "gallery"));
      } else if (k === "n" || k === "N") {
        if (tab !== "tasks") setTab("tasks");
        setAdding(true);
      } else if (k === "l" || k === "L") {
        if (tab !== "overview") setTab("overview");
        setSection("notes");
        setLinking(true);
      } else if (section === "gallery") {
        const last = images.length - 1;
        if (k === "ArrowRight" || k === "ArrowDown") setShotSel((s) => Math.min(last, s + 1));
        else if (k === "ArrowLeft" || k === "ArrowUp") setShotSel((s) => Math.max(0, s - 1));
        else if (k === "Home") setShotSel(0);
        else if (k === "End") setShotSel(Math.max(0, last));
        else if ((k === "Enter" || k === " ") && images[shotSel]) setPreview(shotSel);
        else if (k === "Delete" && images[shotSel]) trashShot(images[shotSel].file);
        else return;
      } else if (section === "git") {
        return;
      } else if (section === "tasks") {
        const cur = taskRows[sel];
        if (k === "ArrowDown") setSel((s) => Math.min(taskRows.length - 1, s + 1));
        else if (k === "ArrowUp") setSel((s) => Math.max(0, s - 1));
        else if (k === " " && cur) toggleTodoAt(cur.index);
        else if (k === "Enter" && cur) viewTask(cur.index);
        else return;
      } else if (filesMode === "all") {
        return;
      } else {
        const cur = noteRows[noteSel];
        if (k === "ArrowDown") setNoteSel((s) => Math.min(noteRows.length - 1, s + 1));
        else if (k === "ArrowUp") setNoteSel((s) => Math.max(0, s - 1));
        else if (k === "Enter" && cur) activate(cur);
        else if (k === "ArrowLeft" && cur?.kind === "folder" && !collapsed.has(cur.path)) toggleFolder(cur.path);
        else if (k === "ArrowRight" && cur?.kind === "folder" && collapsed.has(cur.path)) toggleFolder(cur.path);
        else if (k === "F2" && cur?.kind === "note") setRenamingNote(cur.meta.name);
        else if (k === "F2" && cur?.kind === "folder") setRenamingFolder(cur.path);
        else if (k === "Delete" && cur?.kind === "note") removeNote(cur.meta.name);
        else if (k === "Delete" && cur?.kind === "folder") deleteFolder(folderId(cur.path));
        else return;
      }
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const menuItems: MenuItem[] = [
    { label: project.logo ? "Change logo" : "Add logo", onClick: pickLogo },
    ...(project.logo ? [{ label: "Remove logo", onClick: () => updateProject({ ...project, logo: "" }) }] : []),
    { label: "Rename", onClick: () => setRenaming(true) },
    { label: "-" },
    // A terminal in the project's folder (for Claude Code and friends) sees
    // exactly this project: its notes and TASKS.md.
    { label: "Open terminal", onClick: () => openTerminalHere(project.name) },
    { label: "Show in folder", onClick: () => showProjectFolder(project.name) },
    {
      label: "Copy path",
      onClick: () =>
        copyProjectPath(project).catch((e) => useStore.getState().showNotice(`Couldn't copy the path: ${e}`)),
    },
    !project.folder
      ? { label: "Use a folder on disk…", onClick: linkFolder }
      : unlinkArmed
        ? {
            label: "Click again · files stay on disk",
            danger: true,
            armed: true,
            onClick: () => {
              setUnlinkArmed(false);
              unlinkFolder();
            },
          }
        : { label: "Stop using this folder…", keepOpen: true, onClick: () => setUnlinkArmed(true) },
    { label: "-" },
    {
      label: `Delete project · ${steps} ${steps === 1 ? "task" : "tasks"}`,
      danger: true,
      onClick: () => deleteProject(project.name),
    },
  ];

  const dayName = day
    ? parseIso(day).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })
    : "";

  // Click a card (or Enter): the task viewer, walking the cards in order.
  const viewTask = (index: number) => useStore.getState().viewTodo(index, taskRows.map((r) => r.index));
  // The next one up: a solid card in the project colour.
  const leadIndex = groupedOpen[0]?.index ?? -1;
  const taskCard = ({ todo, index }: Item, i: number) => (
    <TaskCard
      key={index}
      todo={todo}
      today={today}
      lead={!day && index === leadIndex}
      selected={section === "tasks" && i === sel}
      onOpen={() => {
        setSection("tasks");
        setSel(i);
        viewTask(index);
      }}
      onToggle={() => toggleTodoAt(index)}
      onCheckItem={(n) => {
        const st = useStore.getState();
        st.updateTodoAt(index, { description: toggleCheck(st.todos[index].description, n) });
      }}
      onMenu={(e) => {
        e.preventDefault();
        setSection("tasks");
        setSel(i);
        useStore.getState().setTaskMenu({ x: e.clientX, y: e.clientY, index });
      }}
    />
  );

  // Tasks tab cards, in the same order as `taskRows` (the keyboard walks it).
  let at = 0;
  const tasksSection = (
    <section className="pj-sec focus" onMouseDown={() => setSection("tasks")}>
      <div className="pj-sec-head">
        {day ? (
          <button className="pj-day-chip" onClick={() => setDay(null)} title="Show all tasks (Esc)">
            Due {dayName} <X size={13} strokeWidth={2.6} />
          </button>
        ) : (
          <h2 className="cal-label">
            Open <span className="cal-label-count">{openTasks.length}</span>
          </h2>
        )}
        {day && <span className="pj-sec-gap" />}
        <button
          className={`add-btn ${adding ? "on" : ""}`}
          aria-label="Add task"
          title="Add task (N)"
          onClick={() => setAdding((a) => !a)}
        >
          <Plus size={16} strokeWidth={2.6} />
        </button>
      </div>
      {adding && <TaskComposer fixedSubject={project.name} fixedDate={day ?? undefined} onClose={() => setAdding(false)} />}
      <div className="pj-tasks tk-board">
        {dayTasks ? (
          <>
            {dayTasks.length === 0 && !adding && (
              <button className="pj-empty" onClick={() => setAdding(true)}>
                <Plus size={14} strokeWidth={2.4} /> Nothing due {dayName}. Add a task for that day
              </button>
            )}
            {dayTasks.length > 0 && <div className="tk-grid">{dayTasks.map(taskCard)}</div>}
          </>
        ) : (
          <>
            {steps === 0 && !adding && (
              <button className="pj-empty" onClick={() => setAdding(true)}>
                <Plus size={14} strokeWidth={2.4} /> Add the first task
              </button>
            )}
            {summit && <span className="pj-none">All {steps} tasks done</span>}
            {groups.map((g) => (
              <Fragment key={g.key}>
                <h3 className={`pj-group ${g.late ? "late" : ""}`}>
                  {g.label} <span>{g.rows.length}</span>
                </h3>
                <div className="tk-grid">{g.rows.map((r) => taskCard(r, at++))}</div>
              </Fragment>
            ))}
            {doneTasks.length > 0 && (
              <>
                <button className={`pj-fold ${showDone ? "open" : ""}`} onClick={() => setShowDone((v) => !v)}>
                  <ChevronRight size={14} strokeWidth={2.4} />
                  Done <span>{doneTasks.length}</span>
                </button>
                {showDone && (
                  <div className="tk-grid">{doneTasks.map((t, i) => taskCard(t, groupedOpen.length + i))}</div>
                )}
              </>
            )}
          </>
        )}
      </div>
    </section>
  );

  return (
    <div className="projects page" ref={rootRef} tabIndex={-1} style={subjectStyle(project.name, colors)}>
      <div className="pj-layout">
      <header className="pj-page-head">
        <div className="pj-topbar">
          <button className="pj-back" onClick={() => openProject(null)} title="All projects (Esc)">
            <ChevronLeft size={16} strokeWidth={2.4} /> Projects
          </button>
          <div className="pj-tools">
            <CopyPathButton project={project} />
            <button
              className="st-btn quiet-icon pj-tool"
              onClick={() => openTerminalHere(project.name)}
              title="Open a terminal in this project's folder"
            >
              <SquareTerminal size={15} strokeWidth={2.2} /> Terminal
            </button>
            <button
              className="st-btn quiet-icon pj-tool"
              onClick={() => showProjectFolder(project.name)}
              title="Show this project's folder"
            >
              <FolderOpen size={15} strokeWidth={2.2} /> Folder
            </button>
            <button
              className="pj-more"
              aria-label="Project menu"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setMenu({ x: r.right - 200, y: r.bottom + 6 });
              }}
            >
              <MoreHorizontal size={18} strokeWidth={2.2} />
            </button>
          </div>
        </div>
        <div className="pj-hero">
          <div className="pj-about">
        {renaming ? (
          <input
            autoFocus
            className="pj-title pj-field editing"
            defaultValue={project.name}
            aria-label="Project name"
            onFocus={(e) => e.currentTarget.select()}
            onBlur={(e) => {
              setRenaming(false);
              const to = e.currentTarget.value.trim();
              if (to && to !== project.name) renameSubject(project.name, to);
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                e.currentTarget.value = project.name;
                e.currentTarget.blur();
              }
            }}
          />
        ) : (
          <h1 className="pj-title" onDoubleClick={() => setRenaming(true)} title="Double-click to rename">
            {project.name}
          </h1>
        )}
            <DescriptionField
              key={`d:${project.description}`}
              value={project.description}
              onCommit={(description) => updateProject({ ...project, description })}
            />
            <div className="pj-goal">
              <span className="pj-goal-label">Goal</span>
              <InlineField
                key={`g:${project.goal}`}
                className="pj-goal-text"
                label="Goal"
                value={project.goal}
                placeholder="What does done look like?"
                onCommit={(goal) => updateProject({ ...project, goal })}
              />
            </div>
            <PathPill project={project} />
          </div>
          <button
            className={`pj-image ${project.logo ? "" : "blank"}`}
            onClick={pickLogo}
            aria-label={project.logo ? "Change image" : "Add image"}
            title={project.logo ? "Change image" : "Add image"}
          >
            <ProjectCover project={project} />
            <span className="pj-image-edit" aria-hidden>
              <ImagePlus size={15} strokeWidth={2.2} />
            </span>
          </button>
        </div>
        <nav className="st-tabs pj-tabs" role="tablist" aria-label="Project sections">
          {TABS.map((t, i) => (
            <button
              key={t.id}
              role="tab"
              aria-selected={tab === t.id}
              className={tab === t.id ? "on" : ""}
              title={`${t.label} (${i + 1})`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
              {t.id === "tasks" && <span className="st-count">{openTasks.length}</span>}
            </button>
          ))}
        </nav>
      </header>

      <aside className="pj-rail" aria-label="Planner">
        {tab === "overview" ? (
          <>
            <ScheduleCard items={items} today={today} onPick={(i) => useStore.getState().viewTodo(i)} />
            <UpNext items={items} today={today} onToggle={toggleTodoAt} onPick={(i) => useStore.getState().viewTodo(i)} />
            <button className="pj-rail-link" onClick={() => setTab("tasks")} title="Tasks (2)">
              <span>All tasks</span>
              <span className="pj-rail-link-count">
                {steps ? `${openTasks.length} open · ${done} done` : "None yet"}
              </span>
              <ArrowRight size={14} strokeWidth={2.4} />
            </button>
          </>
        ) : tab === "git" ? (
          <GitRail info={git} />
        ) : (
          <>
            <MiniMonth key={project.name} items={items} today={today} selected={day} onPick={pickDay} />
            <ScheduleCard items={items} today={today} onPick={(i) => useStore.getState().viewTodo(i)} />
          </>
        )}
      </aside>

        <div className="pj-main" ref={mainRef} key={tab}>
          {tab === "tasks" ? (
            tasksSection
          ) : tab === "git" ? (
            <GitMain project={project} info={git} reload={reloadGit} keys={gitKeys} />
          ) : (
            <>
          {/* Gallery: <project>/gallery/ ---------------------------------- */}
          <section className={`pj-sec ${section === "gallery" ? "focus" : ""}`} onMouseDown={() => setSection("gallery")}>
            <div className="pj-sec-head">
              <h2 className="cal-label">
                Gallery <span className="cal-label-count">{images.length}</span>
              </h2>
              {images.length > 0 && (
                <span className="pj-paste-hint">
                  <kbd>Ctrl</kbd> <kbd>V</kbd> pastes here
                </span>
              )}
              {expanded && (
                <button className="st-btn quiet-icon" onClick={() => setExpanded(false)}>
                  Show less
                </button>
              )}
              <button className="st-btn quiet-icon" onClick={addShots} title="Add pictures from disk">
                <ImagePlus size={14} strokeWidth={2.2} /> Add…
              </button>
            </div>
            <Gallery
              images={images}
              sel={shotSel}
              focused={section === "gallery"}
              expanded={expanded}
              fresh={fresh}
              onExpand={setExpanded}
              onPick={setShotSel}
              onOpen={setPreview}
              onMenu={(e, i) => setShotMenu({ x: e.clientX, y: e.clientY, file: images[i].file })}
              onAdd={addShots}
            />
          </section>

          {/* Notes: the .md files in the project's folder ------------------- */}
          <section className={`pj-sec ${section === "notes" ? "focus" : ""}`} onMouseDown={() => setSection("notes")}>
            <div className={`pj-sec-head pj-notes-head ${dropOn === "" ? "pj-drop" : ""}`} data-drop="">
              <h2 className="cal-label">
                Files {filesMode === "notes" && <span className="cal-label-count">{myNotes.length}</span>}
                {drag && <span className="pj-drop-hint">Drop here for the top level</span>}
              </h2>
              <div className="st-seg pj-files-seg" role="group" aria-label="Show">
                <button className={filesMode === "notes" ? "on" : ""} onClick={() => setFilesMode("notes")}>
                  Notes
                </button>
                <button className={filesMode === "all" ? "on" : ""} onClick={() => setFilesMode("all")}>
                  All files
                </button>
              </div>
              <span className="pj-sec-gap" />
              {filesMode === "notes" && (
              <>
              <button
                className={`st-btn quiet-icon ${newMenu ? "on" : ""}`}
                title="New note or folder in this project"
                aria-haspopup="menu"
                // The menu closes itself on this mousedown; remember it was
                // open so the click doesn't reopen it.
                onMouseDown={() => (newMenuWasOpen.current = !!newMenu)}
                onClick={(e) => {
                  if (newMenuWasOpen.current) return;
                  const r = e.currentTarget.getBoundingClientRect();
                  setNewMenu({ x: r.left, y: r.bottom + 6 });
                }}
              >
                <Plus size={14} strokeWidth={2.6} /> New <ChevronDown className="st-btn-caret" size={13} strokeWidth={2.4} />
              </button>
              <div className="pj-link-wrap">
                <button
                  className={`st-btn quiet-icon pj-link-btn ${linking ? "on" : ""}`}
                  title="Move a note from elsewhere into this project (L)"
                  onClick={() => setLinking((v) => !v)}
                >
                  <FileInput size={14} strokeWidth={2.2} /> Move a note in…
                </button>
                {linking && (
                  <NotePicker
                    project={project.name}
                    onClose={() => setLinking(false)}
                    onLink={(name) => {
                      setLinking(false);
                      setSection("notes");
                      linkNote(project.name, name);
                    }}
                    onCreate={(name) => {
                      setLinking(false);
                      createIn("", name);
                    }}
                  />
                )}
              </div>
              </>
              )}
            </div>
            {filesMode === "all" ? (
              <AllFiles
                project={project}
                focused={section === "notes"}
                noteIds={noteIds}
                onOpenNote={openOne}
                onPreview={setFilePreview}
                onImage={showImage}
                keys={filesKeys}
                onFocus={() => setSection("notes")}
              />
            ) : myNotes.length === 0 && myFolders.length === 0 ? (
              newIn === "" || newFolderIn === "" ? (
                <div className="pj-notes">{topNewRows}</div>
              ) : (
                <button className="pj-empty" onClick={() => setNewIn("")}>
                  <FileText size={14} strokeWidth={2.2} /> Write the first note for this project
                </button>
              )
            ) : (
              <div className={`pj-notes ${drag ? "dragging" : ""}`}>
                {topNewRows}
                {noteRows.map((row, i) => {
                  const isSel = section === "notes" && i === noteSel;
                  const pad = { "--indent": `${row.depth * 18}px` } as CSSProperties;
                  if (row.kind === "folder") {
                    const open = !collapsed.has(row.path);
                    return (
                      <Fragment key={`d:${row.path}`}>
                        <div
                          className={`pj-note pj-folder ${open ? "open" : ""} ${isSel ? "pj-sel" : ""} ${dropOn === row.path ? "pj-drop" : ""}`}
                          style={pad}
                          data-drop={row.path}
                          onClick={() => {
                            setNoteSel(i);
                            if (renamingFolder !== row.path) toggleFolder(row.path);
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setNoteSel(i);
                            setNoteMenu({ x: e.clientX, y: e.clientY, row });
                          }}
                        >
                          <ChevronRight className="pj-folder-chev" size={14} strokeWidth={2.4} />
                          <Folder className="pj-note-icon" size={15} strokeWidth={2} />
                          {renamingFolder === row.path ? (
                            <input
                              autoFocus
                              className="pj-note-input"
                              defaultValue={row.name}
                              aria-label="Folder name"
                              onClick={(e) => e.stopPropagation()}
                              onFocus={(e) => e.currentTarget.select()}
                              onBlur={(e) => commitFolderRename(row.path, e.currentTarget.value)}
                              onKeyDown={(e) => {
                                e.stopPropagation();
                                if (e.key === "Enter") e.currentTarget.blur();
                                if (e.key === "Escape") {
                                  e.currentTarget.value = row.name;
                                  e.currentTarget.blur();
                                }
                              }}
                            />
                          ) : (
                            <>
                              <span className="pj-note-name">{row.name}</span>
                              <span className="pj-note-preview">
                                {row.count ? `${row.count} ${row.count === 1 ? "note" : "notes"}` : "Empty"}
                              </span>
                            </>
                          )}
                          <span className="pj-note-end">
                            <button
                              className="row-more"
                              aria-label={`Actions for folder ${row.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                const r = e.currentTarget.getBoundingClientRect();
                                setNoteSel(i);
                                setNoteMenu({ x: r.right - 200, y: r.bottom + 4, row });
                              }}
                            >
                              <MoreHorizontal size={15} />
                            </button>
                          </span>
                        </div>
                        {newIn === row.path && (
                          <NewNoteRow depth={row.depth + 1} onDone={(name) => createIn(row.path, name)} />
                        )}
                        {newFolderIn === row.path && (
                          <NameRow
                            depth={row.depth + 1}
                            icon={<FolderPlus className="pj-note-icon" size={15} strokeWidth={2.2} />}
                            placeholder="Folder name"
                            label="New folder name"
                            onDone={(name) => makeFolder(row.path, name)}
                          />
                        )}
                      </Fragment>
                    );
                  }
                  const meta = row.meta;
                  const label = api.noteLabel(meta.path);
                  const preview = meta.preview || (meta.title !== label ? meta.title : "");
                  return (
                    <div
                      key={meta.name}
                      className={`pj-note ${isSel ? "pj-sel" : ""}`}
                      style={pad}
                      onPointerDown={(e) => startDrag(e, meta.name, label)}
                      // Click selects; double-click (or Enter) opens.
                      onClick={() => {
                        if (justDragged.current) return;
                        setNoteSel(i);
                      }}
                      onDoubleClick={() => {
                        if (justDragged.current || renamingNote === meta.name) return;
                        openOne(meta.name);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setNoteSel(i);
                        setNoteMenu({ x: e.clientX, y: e.clientY, row });
                      }}
                    >
                      <FileText className="pj-note-icon" size={15} strokeWidth={2} />
                      {renamingNote === meta.name ? (
                        <input
                          autoFocus
                          className="pj-note-input"
                          defaultValue={label}
                          aria-label="Note name"
                          onClick={(e) => e.stopPropagation()}
                          onFocus={(e) => e.currentTarget.select()}
                          onBlur={(e) => {
                            setRenamingNote(null);
                            const to = e.currentTarget.value.trim();
                            if (to && to !== label) renameNote(meta.name, to).then((err) => err && useStore.getState().showNotice(err));
                          }}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === "Enter") e.currentTarget.blur();
                            if (e.key === "Escape") {
                              e.currentTarget.value = label;
                              e.currentTarget.blur();
                            }
                          }}
                        />
                      ) : (
                        <>
                          <span className="pj-note-name">{label}</span>
                          <span className="pj-note-preview">{preview}</span>
                        </>
                      )}
                      <span className="pj-note-end">
                        <span className="pj-note-when">{edited(meta.modified * 1000)}</span>
                        <button
                          className="row-more"
                          aria-label={`Actions for ${label}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            const r = e.currentTarget.getBoundingClientRect();
                            setNoteSel(i);
                            setNoteMenu({ x: r.right - 200, y: r.bottom + 4, row });
                          }}
                        >
                          <MoreHorizontal size={15} />
                        </button>
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <ReadmeCard project={project} onOpenNote={openOne} onOpenFile={openFileLink} />
            </>
          )}

          <span className="pj-keys">
            <kbd>1</kbd>
            <kbd>2</kbd>
            <kbd>3</kbd> tabs ·{" "}
            {tab === "git" ? (
              <>
                <kbd>↑</kbd>
                <kbd>↓</kbd> pick · <kbd>Enter</kbd> open commit · <kbd>[</kbd>
                <kbd>]</kbd> older / newer ·{" "}
              </>
            ) : tab === "overview" ? (
              <>
                <kbd>Tab</kbd> gallery / files · <kbd>↑</kbd>
                <kbd>↓</kbd> pick · <kbd>Enter</kbd> open · <kbd>F2</kbd> rename · <kbd>Del</kbd> delete ·{" "}
                <kbd>L</kbd> move a note in ·{" "}
              </>
            ) : (
              <>
                <kbd>↑</kbd>
                <kbd>↓</kbd> pick · <kbd>Space</kbd> done · <kbd>Enter</kbd> edit ·{" "}
              </>
            )}
            <kbd>N</kbd> add task · <kbd>Esc</kbd> back
          </span>
        </div>

      </div>

      {preview !== null && images[preview] && (
        <ImagePreview
          images={previewImages}
          index={preview}
          setIndex={(i) => {
            setPreview(i);
            setShotSel(i);
          }}
          srcFor={srcFor}
          onClose={() => {
            setPreview(null);
            rootRef.current?.focus();
          }}
          onTrash={trashShot}
          onOpenNote={() => {}}
          details={
            <>
              <span className="pv-label">Gallery of</span>
              <div className="pv-uses">
                <span className="st-dim">{project.name}</span>
              </div>
              <button className="st-btn pv-reveal" onClick={() => api.revealFile(images[preview].path).catch(() => {})}>
                <FolderOpen size={13} strokeWidth={2.2} /> Show in folder
              </button>
            </>
          }
        />
      )}
      {filePreview !== null && (
        <FilePreview
          project={project.name}
          rel={filePreview}
          onClose={() => {
            setFilePreview(null);
            rootRef.current?.focus();
          }}
        />
      )}
      {fileImages && (
        <ImagePreview
          images={fileImageList}
          index={fileImages.index}
          setIndex={(i) => setFileImages((f) => (f ? { ...f, index: i } : f))}
          srcFor={fileSrc}
          onClose={() => {
            setFileImages(null);
            rootRef.current?.focus();
          }}
          onOpenNote={() => {}}
          details={
            <>
              <span className="pv-label">In {project.name}</span>
              <div className="pv-uses">
                <span className="st-dim">{fileImages.rels[fileImages.index]}</span>
              </div>
              <button
                className="st-btn pv-reveal"
                onClick={() => api.revealProjectFile(project.name, fileImages.rels[fileImages.index]).catch(() => {})}
              >
                <FolderOpen size={13} strokeWidth={2.2} /> Show in folder
              </button>
            </>
          }
        />
      )}
      {shotMenu && (
        <ContextMenu
          x={shotMenu.x}
          y={shotMenu.y}
          onClose={() => setShotMenu(null)}
          items={[
            {
              label: "Preview",
              onClick: () => {
                const i = images.findIndex((g) => g.file === shotMenu.file);
                if (i >= 0) setPreview(i);
              },
            },
            {
              label: "Show in folder",
              onClick: () => {
                const img = images.find((g) => g.file === shotMenu.file);
                if (img) api.revealFile(img.path).catch(() => {});
              },
            },
            { label: "-" },
            { label: "Move to trash", danger: true, onClick: () => trashShot(shotMenu.file) },
          ]}
        />
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItems}
          onClose={() => {
            setMenu(null);
            setUnlinkArmed(false);
          }}
        />
      )}
      {newMenu && (
        <ContextMenu
          x={newMenu.x}
          y={newMenu.y}
          onClose={() => setNewMenu(null)}
          items={[
            { label: "New note", onClick: () => setNewIn("") },
            { label: "New folder", onClick: () => setNewFolderIn("") },
          ]}
        />
      )}
      {folderMenu && (
        <ContextMenu
          x={folderMenu.x}
          y={folderMenu.y}
          onClose={() => setFolderMenu(null)}
          items={["", ...[...myFolders].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }))].map((f) => {
            const here = folderOfNote(folderMenu.note) === f;
            return {
              label: `${here ? "✓ " : ""}${f ? f.split("/").join(" › ") : "Top level"}`,
              disabled: here,
              onClick: () => moveTo(folderMenu.note, f),
            };
          })}
        />
      )}
      {drag && (
        <div className="pj-drag-ghost" style={{ left: drag.x + 14, top: drag.y + 10 }} aria-hidden>
          <FileText size={13} strokeWidth={2.2} /> {drag.label}
        </div>
      )}
      {noteMenu && (
        <ContextMenu
          x={noteMenu.x}
          y={noteMenu.y}
          onClose={() => setNoteMenu(null)}
          items={
            noteMenu.row.kind === "folder"
              ? [
                  {
                    label: "New note here",
                    onClick: () => {
                      const path = (noteMenu.row as { path: string }).path;
                      expand(path);
                      setNewIn(path);
                    },
                  },
                  {
                    label: "New folder here",
                    onClick: () => {
                      const path = (noteMenu.row as { path: string }).path;
                      expand(path);
                      setNewFolderIn(path);
                    },
                  },
                  { label: "Rename", onClick: () => setRenamingFolder((noteMenu.row as { path: string }).path) },
                  { label: "-" },
                  {
                    label: "Delete folder",
                    danger: true,
                    onClick: () => deleteFolder(folderId((noteMenu.row as { path: string }).path)),
                  },
                ]
              : [
                  { label: "Open", onClick: () => openOne((noteMenu.row as { meta: api.NoteMeta }).meta.name) },
                  { label: "Rename", onClick: () => setRenamingNote((noteMenu.row as { meta: api.NoteMeta }).meta.name) },
                  { label: "Show in folder", onClick: () => revealNote((noteMenu.row as { meta: api.NoteMeta }).meta.name) },
                  {
                    label: "Move to folder…",
                    disabled: myFolders.length === 0,
                    onClick: () => {
                      const { x, y } = noteMenu;
                      const note = (noteMenu.row as { meta: api.NoteMeta }).meta.name;
                      setTimeout(() => setFolderMenu({ x, y, note }), 0);
                    },
                  },
                  { label: "Move out of project", onClick: () => unlinkNote(project.name, (noteMenu.row as { meta: api.NoteMeta }).meta.name) },
                  { label: "-" },
                  { label: "Delete", danger: true, onClick: () => removeNote((noteMenu.row as { meta: api.NoteMeta }).meta.name) },
                ]
          }
        />
      )}
    </div>
  );
}
