import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, GitBranch, GitCommitHorizontal, RefreshCw } from "lucide-react";
import * as api from "../../api";
import type { Project } from "../../api";
import { useStore } from "../../store";
import { Eyes } from "../Eyes";
import { highlightLines, languageFor, escapeHtml } from "../../markdown/highlight";

/* The Git tab: the project folder's commit log through the system git.
   Commits sit under quiet day labels; one opens as a page of its own (the
   whole main column) with the changed files and every diff stacked, each
   under a sticky file header. The rail shows the repository's facts. Only
   cloning (New project → Clone a repository…) uses the network. */

const PAGE = 50;
/** Diffs longer than this start folded ("Load diff"). */
const BIG_DIFF = 400;

/** "just now", "12m ago", "3h ago", "4d ago", "Oct 25", "Oct 25, 2024". */
export function ago(secs: number): string {
  if (!secs) return "";
  const s = Date.now() / 1000 - secs;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  const d = new Date(secs * 1000);
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  });
}
const dayLabel = (secs: number) =>
  new Date(secs * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const fullDate = (secs: number) =>
  new Date(secs * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

const notice = (e: unknown) => useStore.getState().showNotice(String(e));

/** The repository facts, shared by the tab and its rail. */
export function useGitInfo(project: string) {
  const [info, setInfo] = useState<api.GitInfo | null>(null);
  const reload = useCallback(
    () =>
      api
        .gitInfo(project)
        .then(setInfo)
        .catch(() => setInfo({ installed: false, repo: false, branch: "", commits: 0, remote: "", last: 0 })),
    [project],
  );
  useEffect(() => {
    reload();
    // A commit made in a terminal: catch up when the window comes back.
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [reload]);
  return { info, reload };
}

/** A short hash that copies the full one. */
function HashChip({ hash, short }: { hash: string; short: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className={`gt-hash ${copied ? "copied" : ""}`}
      title={copied ? "Copied" : `Copy ${hash}`}
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(hash).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        });
      }}
    >
      {copied ? "Copied" : short}
    </button>
  );
}

/** GitHub's five little squares: the share of added vs removed lines. */
function DiffBlocks({ added, deleted }: { added: number; deleted: number }) {
  const total = added + deleted;
  const plus = total ? Math.round((added / total) * 5) : 0;
  const minus = total ? Math.min(5 - plus, Math.max(deleted ? 1 : 0, Math.round((deleted / total) * 5))) : 0;
  return (
    <span className="gt-blocks" aria-hidden>
      {Array.from({ length: 5 }, (_, i) => (
        <i key={i} className={i < plus ? "add" : i < plus + minus ? "del" : ""} />
      ))}
    </span>
  );
}

const STATUS: Record<string, string> = { A: "Added", M: "Modified", D: "Deleted", R: "Renamed", C: "Copied", T: "Type changed" };

// Patch → per-file line lists ---------------------------------------------------

type DiffLine = { kind: "add" | "del" | "ctx" | "hunk" | "meta"; text: string; old?: number; new?: number };

function splitPatch(patch: string): Map<string, DiffLine[]> {
  const out = new Map<string, DiffLine[]>();
  for (const chunk of patch.split(/^diff --git /m).slice(1)) {
    const lines = chunk.split("\n");
    // Each chunk ends with a newline: drop the empty piece after it.
    if (lines[lines.length - 1] === "") lines.pop();
    let path = "";
    const plus = lines.find((l) => l.startsWith("+++ "));
    const renameTo = lines.find((l) => l.startsWith("rename to "));
    if (plus && plus !== "+++ /dev/null") path = plus.slice(4).replace(/^b\//, "");
    else if (renameTo) path = renameTo.slice(10);
    else {
      const minus = lines.find((l) => l.startsWith("--- "));
      if (minus) path = minus.slice(4).replace(/^a\//, "");
      else path = (/ b\/(.+)$/.exec(lines[0])?.[1] ?? "").trim();
    }
    const body: DiffLine[] = [];
    let o = 0;
    let n = 0;
    let inHunks = false;
    for (const l of lines) {
      if (l.startsWith("@@")) {
        inHunks = true;
        const m = /@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
        o = m ? Number(m[1]) : 0;
        n = m ? Number(m[2]) : 0;
        body.push({ kind: "hunk", text: l });
      } else if (!inHunks) continue;
      else if (l.startsWith("+")) body.push({ kind: "add", text: l.slice(1), new: n++ });
      else if (l.startsWith("-")) body.push({ kind: "del", text: l.slice(1), old: o++ });
      else if (l.startsWith("\\")) body.push({ kind: "meta", text: l.slice(2) });
      else if (l.startsWith(" ") || l === "") body.push({ kind: "ctx", text: l.slice(1), old: o++, new: n++ });
    }
    out.set(path, body);
  }
  return out;
}

function FileDiff({ file, lines }: { file: api.ChangedFile; lines: DiffLine[] | undefined }) {
  const big = (lines?.length ?? 0) > BIG_DIFF;
  const [open, setOpen] = useState(!big && file.status !== "D");
  const [html, setHtml] = useState<string[] | null>(null);

  // Colour the lines in one pass of the file's language.
  useEffect(() => {
    if (!open || !lines || lines.length > 3000) return;
    let live = true;
    const code = lines.filter((l) => l.kind !== "hunk" && l.kind !== "meta");
    highlightLines(code.map((l) => l.text).join("\n"), languageFor(file.path)).then((lit) => {
      if (!live || !lit) return;
      let j = 0;
      setHtml(lines.map((l) => (l.kind === "hunk" || l.kind === "meta" ? escapeHtml(l.text) : (lit[j++] ?? escapeHtml(l.text)))));
    });
    return () => {
      live = false;
    };
  }, [open, lines, file.path]);

  return (
    <section className="gt-file" id={`gt-file-${file.path}`}>
      <button className={`gt-file-head ${open ? "open" : ""}`} onClick={() => setOpen((v) => !v)}>
        <ChevronDown className="gt-file-chev" size={14} strokeWidth={2.4} />
        <span className={`gt-status s-${file.status}`} title={STATUS[file.status] ?? file.status}>
          {file.status}
        </span>
        <span className="gt-file-path">
          {file.old_path && file.old_path !== file.path && <span className="gt-file-old">{file.old_path} → </span>}
          {file.path}
        </span>
        {file.binary ? (
          <span className="gt-file-stat">Binary</span>
        ) : (
          <span className="gt-file-stat">
            <b className="add">+{file.added}</b> <b className="del">−{file.deleted}</b>
          </span>
        )}
        <DiffBlocks added={file.added} deleted={file.deleted} />
      </button>
      {open &&
        (file.binary ? (
          <p className="gt-diff-note">Binary file not shown.</p>
        ) : !lines || lines.length === 0 ? (
          <p className="gt-diff-note">{file.status === "R" ? "Renamed without changes." : "No changes to show."}</p>
        ) : (
          <div className="gt-diff" role="table">
            {lines.map((l, i) =>
              l.kind === "hunk" ? (
                <div key={i} className="gt-line hunk">
                  <span className="gt-ln" />
                  <span className="gt-ln" />
                  <code dangerouslySetInnerHTML={{ __html: escapeHtml(l.text) }} />
                </div>
              ) : (
                <div key={i} className={`gt-line ${l.kind}`}>
                  <span className="gt-ln">{l.old ?? ""}</span>
                  <span className="gt-ln">{l.new ?? ""}</span>
                  <code
                    data-sign={l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}
                    dangerouslySetInnerHTML={{ __html: (html?.[i] ?? escapeHtml(l.text)) || " " }}
                  />
                </div>
              ),
            )}
          </div>
        ))}
      {!open && big && !file.binary && (
        <button className="gt-load" onClick={() => setOpen(true)}>
          Load diff · {lines?.length.toLocaleString()} lines
        </button>
      )}
    </section>
  );
}

function CommitPage({
  project,
  hash,
  onBack,
  onStep,
  canOlder,
  canNewer,
}: {
  project: string;
  hash: string;
  onBack: () => void;
  onStep: (d: 1 | -1) => void;
  canOlder: boolean;
  canNewer: boolean;
}) {
  const [c, setC] = useState<api.CommitDetail | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    setC(null);
    setErr("");
    api
      .gitCommit(project, hash)
      .then((d) => live && setC(d))
      .catch((e) => live && setErr(String(e)));
    return () => {
      live = false;
    };
  }, [project, hash]);
  const diffs = useMemo(() => (c ? splitPatch(c.patch) : new Map<string, DiffLine[]>()), [c]);
  const subject = c?.message.split("\n")[0] ?? "";
  const body = c?.message.split("\n").slice(1).join("\n").trim() ?? "";
  const added = c?.files.reduce((s, f) => s + f.added, 0) ?? 0;
  const deleted = c?.files.reduce((s, f) => s + f.deleted, 0) ?? 0;

  return (
    <div className="gt-commit">
      <div className="gt-commit-nav">
        <button className="pj-back" onClick={onBack} title="Back to the log (Esc)">
          <ChevronLeft size={16} strokeWidth={2.4} /> History
        </button>
        <span className="pj-sec-gap" />
        <button className="st-btn quiet-icon" disabled={!canNewer} onClick={() => onStep(-1)} title="Newer commit (])">
          <ChevronLeft size={14} strokeWidth={2.4} /> Newer
        </button>
        <button className="st-btn quiet-icon" disabled={!canOlder} onClick={() => onStep(1)} title="Older commit ([)">
          Older <ChevronRight size={14} strokeWidth={2.4} />
        </button>
      </div>
      {err && <p className="gt-diff-note">{err}</p>}
      {c && (
        <>
          <header className="gt-commit-head">
            <h2>{subject}</h2>
            {body && <p className="gt-commit-body">{body}</p>}
            <div className="gt-commit-meta">
              <strong>{c.author}</strong>
              <span title={fullDate(c.time)}>committed {ago(c.time)}</span>
              <span className="pj-sec-gap" />
              {c.parents.length > 1 && <span className="gt-merge">Merge of {c.parents.length}</span>}
              <HashChip hash={c.hash} short={c.short} />
            </div>
          </header>
          <div className="gt-summary">
            <span>
              {c.files.length} {c.files.length === 1 ? "file" : "files"} changed
            </span>
            <b className="add">+{added.toLocaleString()}</b>
            <b className="del">−{deleted.toLocaleString()}</b>
            {c.truncated && <span className="gt-trunc">Diff cut at 3 MB</span>}
          </div>
          {c.files.length === 0 && (
            <p className="gt-diff-note">{c.parents.length > 1 ? "A merge commit: its changes came in with the merged branch." : "No file changes."}</p>
          )}
          {c.files.map((f) => (
            <FileDiff key={`${c.hash}:${f.path}`} file={f} lines={diffs.get(f.path)} />
          ))}
        </>
      )}
    </div>
  );
}

type Props = {
  project: Project;
  info: api.GitInfo | null;
  reload: () => Promise<void>;
  keys: MutableRefObject<((k: string) => boolean) | null>;
};

export function GitMain({ project, info, reload, keys }: Props) {
  const [commits, setCommits] = useState<api.GitCommit[]>([]);
  const [more, setMore] = useState(true);
  const [sel, setSel] = useState(0);
  const [openHash, setOpenHash] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const loadPage = useCallback(
    async (skip: number) => {
      const page = await api.gitLog(project.name, skip, PAGE).catch((e) => {
        notice(e);
        return [] as api.GitCommit[];
      });
      setCommits((c) => (skip === 0 ? page : [...c, ...page]));
      setMore(page.length === PAGE);
    },
    [project.name],
  );
  // Reload from the top when the repo's head moves.
  useEffect(() => {
    if (info?.repo) loadPage(0);
    else setCommits([]);
  }, [info?.repo, info?.last, info?.commits, loadPage]);

  useEffect(() => {
    listRef.current?.querySelector(".pj-sel")?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const openAt = (i: number) => {
    if (!commits[i]) return;
    setSel(i);
    setOpenHash(commits[i].hash);
  };
  const openIndex = openHash ? commits.findIndex((c) => c.hash === openHash) : -1;
  const step = (d: 1 | -1) => {
    const i = openIndex + d;
    if (i >= commits.length && more) loadPage(commits.length).then(() => setOpenHash((h) => h));
    if (commits[i]) {
      setSel(i);
      setOpenHash(commits[i].hash);
      document.querySelector(".projects.page")?.scrollTo({ top: 0 });
    }
  };

  keys.current = (k: string) => {
    if (!info?.repo) return false;
    if (openHash) {
      if (k === "Escape") setOpenHash(null);
      else if (k === "[") step(1);
      else if (k === "]") step(-1);
      else return false;
      return true;
    }
    if (k === "ArrowDown") {
      if (sel === commits.length - 1 && more) loadPage(commits.length);
      setSel((s) => Math.min(commits.length - 1, s + 1));
    } else if (k === "ArrowUp") setSel((s) => Math.max(0, s - 1));
    else if (k === "Home") setSel(0);
    else if (k === "End") setSel(Math.max(0, commits.length - 1));
    else if (k === "Enter") openAt(sel);
    else return false;
    return true;
  };

  const init = async () => {
    setBusy(true);
    try {
      await api.gitInit(project.name);
      await reload();
    } catch (e) {
      notice(e);
    } finally {
      setBusy(false);
    }
  };

  if (!info) return null;
  if (!info.installed)
    return (
      <div className="view-empty gt-empty">
        <Eyes size={36} />
        <strong>Git isn't installed</strong>
        <span>Install Git, then come back here to see this project's history.</span>
      </div>
    );
  if (!info.repo)
    return (
      <div className="view-empty gt-empty">
        <Eyes size={36} />
        <strong>Not a git repository yet</strong>
        <span>Track every change to this project's files. It all stays on this computer.</span>
        <button className="btn-primary" onClick={init} disabled={busy}>
          <GitBranch size={14} strokeWidth={2.4} /> {busy ? "Starting…" : "Git init"}
        </button>
      </div>
    );

  if (openHash)
    return (
      <CommitPage
        project={project.name}
        hash={openHash}
        onBack={() => setOpenHash(null)}
        onStep={step}
        canOlder={openIndex >= 0 && (openIndex < commits.length - 1 || more)}
        canNewer={openIndex > 0}
      />
    );

  if (commits.length === 0)
    return (
      <div className="view-empty gt-empty">
        <Eyes size={36} />
        <strong>No commits yet</strong>
        <span>
          Commit from a terminal (<kbd>Terminal</kbd> in the top bar) and the history shows up here.
        </span>
      </div>
    );

  let lastDay = "";
  return (
    <section className="pj-sec focus">
      <div className="pj-sec-head">
        <h2 className="cal-label">
          History <span className="cal-label-count">{info.commits.toLocaleString()}</span>
        </h2>
        <span className="pj-sec-gap" />
        <button className="st-btn quiet-icon" onClick={() => reload()} title="Refresh">
          <RefreshCw size={14} strokeWidth={2.2} /> Refresh
        </button>
      </div>
      <div className="gt-log" ref={listRef}>
        {commits.map((c, i) => {
          const day = dayLabel(c.time);
          const head = day !== lastDay;
          lastDay = day;
          return (
            <Fragment key={c.hash}>
              {head && <h3 className="pj-group gt-day">Commits on {day}</h3>}
              <div className={`gt-row ${i === sel ? "pj-sel" : ""}`} onClick={() => openAt(i)}>
                <GitCommitHorizontal className="gt-row-icon" size={16} strokeWidth={2.2} />
                <span className="gt-row-text">
                  <span className="gt-row-subject">{c.subject}</span>
                  <span className="gt-row-meta">
                    <b>{c.author}</b> · <span title={fullDate(c.time)}>{ago(c.time)}</span>
                  </span>
                </span>
                <HashChip hash={c.hash} short={c.short} />
              </div>
            </Fragment>
          );
        })}
      </div>
      {more && (
        <button className="gt-load" onClick={() => loadPage(commits.length)}>
          Load more
        </button>
      )}
    </section>
  );
}

/** The Git tab's rail: what this repository is. */
export function GitRail({ info }: { info: api.GitInfo | null }) {
  const [copied, setCopied] = useState(false);
  if (!info?.repo) return null;
  const web = /^https?:\/\//.test(info.remote) ? info.remote.replace(/\.git$/, "") : "";
  return (
    <section className="pj-card-rail gt-rail" aria-label="Repository">
      <h3 className="cal-label">Repository</h3>
      <dl>
        <dt>Branch</dt>
        <dd>
          <code className="gt-branch">{info.branch || "—"}</code>
        </dd>
        <dt>Commits</dt>
        <dd>{info.commits.toLocaleString()}</dd>
        {info.last > 0 && (
          <>
            <dt>Last commit</dt>
            <dd title={fullDate(info.last)}>{ago(info.last)}</dd>
          </>
        )}
        <dt>Remote</dt>
        <dd>
          {info.remote ? (
            <button
              className={`gt-remote ${copied ? "copied" : ""}`}
              title={copied ? "Copied" : `Copy ${info.remote}`}
              onClick={() =>
                navigator.clipboard.writeText(info.remote).then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1400);
                })
              }
            >
              {copied ? "Copied" : (web || info.remote).replace(/^https?:\/\//, "")}
            </button>
          ) : (
            <span className="st-dim">None (local only)</span>
          )}
        </dd>
      </dl>
    </section>
  );
}
