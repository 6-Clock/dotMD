import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, MoreHorizontal, RotateCcw, Search, Trash2, ChevronRight, X, Folder } from "lucide-react";
import { useStore } from "../../store";
import { Eyes } from "../Eyes";
import { SCRATCH, noteLabel, noteFolder, type NoteMeta } from "../../api";
import { focusEditor } from "../Editor";
import { ContextMenu, type MenuItem } from "../ContextMenu";
import { subjectStyle } from "../../subjects";

const DAY = 86_400_000;

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** Recency bucket for a modified time (rendered as a small ruled label). */
function sectionOf(secs: number, today: number): string {
  const t = secs * 1000;
  if (t >= today) return "Today";
  if (t >= today - DAY) return "Yesterday";
  if (t >= today - 7 * DAY) return "This week";
  if (t >= today - 30 * DAY) return "This month";
  const d = new Date(t);
  if (d.getFullYear() === new Date(today).getFullYear())
    return d.toLocaleDateString(undefined, { month: "long" });
  return String(d.getFullYear());
}

/** Compact right-column stamp: time today, weekday this week, else a short date. */
function fmtWhen(secs: number, today: number): string {
  if (!secs) return "";
  const d = new Date(secs * 1000);
  const t = d.getTime();
  if (t >= today) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (t >= today - 6 * DAY) return d.toLocaleDateString(undefined, { weekday: "short" });
  if (d.getFullYear() === new Date(today).getFullYear())
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return d.toLocaleDateString(undefined, { month: "short", year: "numeric" });
}

const isProtected = (name: string) => name === SCRATCH;

/** Keyboard-row id prefix for a project row (":" can't occur in a note id). */
const PROJ = "proj:";

export function FilesView() {
  const notes = useStore((s) => s.notes);
  const currentNote = useStore((s) => s.currentNote);
  const openNote = useStore((s) => s.openNote);
  const newNote = useStore((s) => s.newNote);
  const removeNote = useStore((s) => s.removeNote);
  const removeNotes = useStore((s) => s.removeNotes);
  const duplicateNote = useStore((s) => s.duplicateNote);
  const revealNote = useStore((s) => s.revealNote);
  const renameNote = useStore((s) => s.renameNote);
  const tags = useStore((s) => s.tags);
  const activeTag = useStore((s) => s.activeTag);
  const setActiveTag = useStore((s) => s.setActiveTag);
  const trash = useStore((s) => s.trash);
  const restoreNote = useStore((s) => s.restoreNote);
  const projects = useStore((s) => s.projects);
  const subjectColors = useStore((s) => s.settings?.subject_colors);
  const moveNote = useStore((s) => s.moveNote);
  const openProject = useStore((s) => s.openProject);
  const todos = useStore((s) => s.todos);

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameTo, setRenameTo] = useState("");
  const [showTrash, setShowTrash] = useState(false);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; names: string[] } | null>(null);
  // Second menu: "Move to project…" → the project list, ✓ = every name is in it.
  const [projMenu, setProjMenu] = useState<{ x: number; y: number; names: string[] } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // A note lives in at most one project: the one whose folder holds it.
  const projectOf = (name: string) => notes.find((n) => n.name === name)?.project ?? "";

  // Moving a note puts the file in the project's folder (✓ = already there;
  // picking it again moves the notes back out to loose notes).
  const projectItems = (names: string[]): MenuItem[] =>
    projects.length === 0
      ? [{ label: "No projects yet", disabled: true }]
      : projects.map((p) => {
          const all = names.every((n) => projectOf(n) === p.name);
          return {
            label: all ? `✓ ${p.name}` : p.name,
            onClick: async () => {
              for (const n of names) {
                const err = await moveNote(n, all ? "" : `@${p.stem}`);
                if (err) useStore.getState().showNotice(err);
              }
              setSelected(new Set());
            },
          };
        });
  const toProjects = (names: string[]): MenuItem => ({
    label: "Move to project…",
    onClick: () => menu && setTimeout(() => setProjMenu({ x: menu.x, y: menu.y, names }), 0),
  });

  // Projects listed above the notes: name, note count, open-task count.
  const projectRows = useMemo(
    () =>
      projects.map((p) => ({
        p,
        notes: notes.filter((n) => n.project === p.name).length,
        open: todos.filter((t) => t.subject === p.name && !t.done).length,
      })),
    [projects, notes, todos],
  );

  // note -> its #tags, for the row subtitle.
  const noteTags = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const t of tags) for (const n of t.notes) m.set(n, [...(m.get(n) ?? []), t.tag]);
    return m;
  }, [tags]);

  // Tag filter + name filter, newest first. This order is also the range order
  // for Shift-click, so it has to match what's rendered.
  const visibleNotes = useMemo(() => {
    const tagNotes = activeTag
      ? new Set(tags.find((t) => t.tag === activeTag)?.notes ?? [])
      : null;
    const q = filter.trim().toLowerCase();
    // Project notes live on their project's page; a filter or tag reaches them too.
    const scoped = q || tagNotes ? notes : notes.filter((n) => !n.project);
    return scoped
      .filter((n) => !tagNotes || tagNotes.has(n.name))
      .filter((n) => !q || n.name.toLowerCase().includes(q) || n.title.toLowerCase().includes(q))
      .sort((a, b) => b.modified - a.modified);
  }, [notes, tags, activeTag, filter]);

  const today = startOfDay(new Date());
  const sections = useMemo(() => {
    const out: { label: string; items: NoteMeta[] }[] = [];
    for (const n of visibleNotes) {
      const label = sectionOf(n.modified, today);
      const last = out[out.length - 1];
      if (last && last.label === label) last.items.push(n);
      else out.push({ label, items: [n] });
    }
    return out;
  }, [visibleNotes, today]);

  const commitNew = async () => {
    const n = newName.trim();
    setCreating(false);
    setNewName("");
    if (n) {
      await newNote(n);
      focusEditor();
    }
  };

  const startRename = (name: string) => {
    setRenaming(name);
    setRenameTo(noteLabel(name));
  };

  const commitRename = async (from: string) => {
    const to = renameTo.trim();
    setRenaming(null);
    if (to && to !== noteLabel(from)) await renameNote(from, to);
  };

  const selectRange = (from: string, to: string) => {
    const names = visibleNotes.map((n) => n.name);
    const i = names.indexOf(from);
    const j = names.indexOf(to);
    if (i < 0 || j < 0) return;
    const [a, b] = i < j ? [i, j] : [j, i];
    setSelected(new Set(names.slice(a, b + 1)));
  };

  const onRowClick = (e: React.MouseEvent, name: string) => {
    if (renaming) return;
    if (e.metaKey || e.ctrlKey) {
      setSelected((prev) => {
        const s = new Set(prev);
        s.has(name) ? s.delete(name) : s.add(name);
        return s;
      });
      setAnchor(name);
    } else if (e.shiftKey && anchor) {
      selectRange(anchor, name);
    } else {
      setSelected(new Set([name]));
      setAnchor(name);
      openNote(name);
    }
    setCursor(name);
  };

  // Build the menu for either a multi-selection or a single row.
  const menuItems = (names: string[]): MenuItem[] => {
    if (names.length > 1) {
      const deletable = names.filter((n) => !isProtected(n));
      return [
        toProjects(deletable),
        { label: "-" },
        {
          label: `Delete ${deletable.length} notes`,
          danger: true,
          disabled: deletable.length === 0,
          onClick: () => {
            removeNotes(deletable);
            setSelected(new Set());
          },
        },
      ];
    }
    const name = names[0];
    if (isProtected(name)) {
      return [
        { label: "Open", onClick: () => openNote(name, "pin") },
        { label: "Duplicate", onClick: () => duplicateNote(name) },
        { label: "Show in folder", onClick: () => revealNote(name) },
      ];
    }
    return [
      { label: "Open", onClick: () => openNote(name, "pin") },
      { label: "Rename", onClick: () => startRename(name) },
      { label: "Duplicate", onClick: () => duplicateNote(name) },
      { label: "Show in folder", onClick: () => revealNote(name) },
      toProjects([name]),
      { label: "-" },
      { label: "Delete", danger: true, onClick: () => removeNote(name) },
    ];
  };

  const openMenu = (e: React.MouseEvent, name: string) => {
    e.preventDefault();
    e.stopPropagation();
    // Act on the whole selection if this row is part of a multi-selection,
    // otherwise select just this row.
    let names: string[];
    if (selected.has(name) && selected.size > 1) {
      names = [...selected];
    } else {
      setSelected(new Set([name]));
      setAnchor(name);
      names = [name];
    }
    setMenu({ x: e.clientX, y: e.clientY, names });
  };

  // Keyboard: only while focus is in this panel (never while typing in a
  // note). ↑/↓ walk the rows (projects, then notes) and preview each note;
  // Shift extends the selection; Home/End; Enter pins + jumps into the editor
  // (or opens the project); Esc back to the editor; F2 rename; Delete trash.
  const showProjects = projectRows.length > 0 && !filter.trim() && !activeTag;
  const navRows = useMemo(
    () => [
      ...(showProjects ? projectRows.map(({ p }) => `${PROJ}${p.name}`) : []),
      ...visibleNotes.map((n) => n.name),
    ],
    [showProjects, projectRows, visibleNotes],
  );
  const [cursor, setCursor] = useState<string | null>(null);
  useEffect(() => rootRef.current?.focus(), []);

  const goTo = (id: string, extend: boolean) => {
    setCursor(id);
    rootRef.current
      ?.querySelector(`[data-nav="${CSS.escape(id)}"]`)
      ?.scrollIntoView({ block: "nearest" });
    if (id.startsWith(PROJ)) {
      setSelected(new Set());
      return;
    }
    if (extend && anchor && !anchor.startsWith(PROJ)) {
      selectRange(anchor, id);
      return;
    }
    setSelected(new Set([id]));
    setAnchor(id);
    openNote(id); // the preview tab; focus stays here
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || menu || projMenu) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const sel = [...selected];
    const at = navRows.indexOf(cursor ?? currentNote);
    const k = e.key;
    if ((k === "ArrowDown" || k === "ArrowUp") && navRows.length) {
      const next = at < 0 ? 0 : Math.max(0, Math.min(navRows.length - 1, at + (k === "ArrowDown" ? 1 : -1)));
      goTo(navRows[next], e.shiftKey);
    } else if ((k === "Home" || k === "End") && navRows.length) {
      goTo(navRows[k === "Home" ? 0 : navRows.length - 1], e.shiftKey);
    } else if (k === "Enter" && at >= 0) {
      const id = navRows[at];
      if (id.startsWith(PROJ)) openProject(id.slice(PROJ.length));
      else openNote(id, "pin").then(focusEditor);
    } else if (k === "Escape") {
      focusEditor();
    } else if (k === "F2" && sel.length === 1 && !isProtected(sel[0])) {
      startRename(sel[0]);
    } else if (k === "Delete" && sel.length) {
      const del = sel.filter((n) => !isProtected(n));
      if (!del.length) return;
      removeNotes(del);
      setSelected(new Set());
    } else return;
    e.preventDefault();
  };

  const count = visibleNotes.length;
  const looseCount = notes.filter((n) => !n.project).length;

  return (
    <div className="files-view" ref={rootRef} tabIndex={0} onKeyDown={onKeyDown}>
      <header className="files-head">
        <h1>Files</h1>
        <span className="files-count" aria-label={`${looseCount} notes`}>
          {looseCount}
        </span>
        <button className="files-new" title="New note" onClick={() => setCreating(true)}>
          <Plus size={14} strokeWidth={2.4} />
          New
        </button>
      </header>

      <div className="search-field">
        <Search size={15} strokeWidth={2} />
        <input
          value={filter}
          placeholder="Filter notes"
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setFilter("");
              focusEditor();
            }
          }}
        />
        {filter && (
          <button className="search-clear" title="Clear" onClick={() => setFilter("")}>
            <X size={11} strokeWidth={3} />
          </button>
        )}
      </div>

      {tags.length > 0 && (
        <div className="tag-row">
          {tags.map((t) => (
            <button
              key={t.tag}
              className={`tag-chip ${activeTag === t.tag ? "active" : ""}`}
              onClick={() => setActiveTag(t.tag)}
            >
              #{t.tag}
              <span className="tag-count">{t.notes.length}</span>
            </button>
          ))}
        </div>
      )}

      <div className="files-list">
        {creating && (
          <div className="list-group">
            <input
              className="row-input"
              autoFocus
              value={newName}
              placeholder="New note name"
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitNew();
                if (e.key === "Escape") {
                  setCreating(false);
                  setNewName("");
                }
              }}
              onBlur={commitNew}
            />
          </div>
        )}

        {showProjects && (
          <section>
            <h2 className="list-section">Projects</h2>
            <div className="list-group">
              {projectRows.map(({ p, notes: inIt, open }) => (
                <div
                  key={p.name}
                  data-nav={`${PROJ}${p.name}`}
                  className={`note-row proj-row ${cursor === `${PROJ}${p.name}` ? "selected" : ""}`}
                  title={p.dir}
                  onClick={() => openProject(p.name)}
                >
                  <span className="proj-row-icon" style={subjectStyle(p.name, subjectColors)}>
                    <Folder size={11} strokeWidth={2.4} />
                  </span>
                  <span className="note-name">{p.name}</span>
                  <span className="note-end">
                    <span className="note-when">
                      {inIt} {inIt === 1 ? "note" : "notes"}
                      {open ? ` · ${open} open` : ""}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}

        {sections.map((sec) => (
          <section key={sec.label}>
            <h2 className="list-section">{sec.label}</h2>
            <div className="list-group">
              {sec.items.map((n) => {
                const active = n.name === currentNote;
                const isSel = selected.has(n.name);
                const rowTags = noteTags.get(n.name) ?? [];
                return (
                  <div
                    key={n.name}
                    data-nav={n.name}
                    className={`note-row ${active ? "active" : ""} ${isSel ? "selected" : ""}`}
                    onClick={(e) => (renaming === n.name ? undefined : onRowClick(e, n.name))}
                    onDoubleClick={() => renaming !== n.name && openNote(n.name, "pin")}
                    onContextMenu={(e) => openMenu(e, n.name)}
                  >
                    {renaming === n.name ? (
                      <input
                        className="row-input"
                        autoFocus
                        value={renameTo}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameTo(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") commitRename(n.name);
                          if (e.key === "Escape") setRenaming(null);
                        }}
                        onBlur={() => commitRename(n.name)}
                      />
                    ) : (
                      <>
                        <span className="note-name" title={n.title && n.title !== noteLabel(n.name) ? n.title : undefined}>
                          {noteLabel(n.name)}
                          {n.path.includes("/") && <span className="note-folder"> · {noteFolder(n.path)}</span>}
                        </span>
                        {n.project && (
                          <span
                            className="note-proj"
                            style={subjectStyle(n.project, subjectColors)}
                            title={`In project ${n.project}`}
                          />
                        )}
                        {rowTags[0] && <span className="note-tag">#{rowTags[0]}</span>}
                        {/* The stamp and the ⋯ share one slot; hover swaps them. */}
                        <span className="note-end">
                          <span className="note-when">{fmtWhen(n.modified, today)}</span>
                          <button
                            className="row-more"
                            title="Actions"
                            aria-label={`Actions for ${noteLabel(n.name)}`}
                            onClick={(e) => openMenu(e, n.name)}
                          >
                            <MoreHorizontal size={15} />
                          </button>
                        </span>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ))}

        {count === 0 && !creating && (
          <div className="list-empty">
            <Eyes />
            {filter || activeTag ? (
              <>
                <strong>No results</strong>
                <span>No notes match {filter ? `“${filter.trim()}”` : `#${activeTag}`}.</span>
              </>
            ) : (
              <>
                <strong>No notes yet</strong>
                <span>Write in Untitled and press Ctrl+Enter to file it here.</span>
              </>
            )}
          </div>
        )}

      </div>

      {trash.length > 0 && (
        <footer className={`files-foot ${showTrash ? "open" : ""}`}>
          {showTrash && (
            <div className="trash-list">
              {trash.map((n) => (
                <div className="note-row trash-row" key={n.name}>
                  <span className="note-name">{n.title}</span>
                  <button className="restore-btn" title="Restore" onClick={() => restoreNote(n.name)}>
                    <RotateCcw size={12} strokeWidth={2.2} /> Restore
                  </button>
                </div>
              ))}
            </div>
          )}
          <button
            className="trash-toggle"
            onClick={() => setShowTrash((v) => !v)}
            aria-expanded={showTrash}
          >
            <Trash2 size={14} strokeWidth={2} />
            <span className="trash-label">Trash</span>
            <span className="trash-count">{trash.length}</span>
            <ChevronRight className="trash-chevron" size={14} strokeWidth={2.2} />
          </button>
        </footer>
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItems(menu.names)}
          onClose={() => setMenu(null)}
        />
      )}
      {projMenu && (
        <ContextMenu
          x={projMenu.x}
          y={projMenu.y}
          items={projectItems(projMenu.names)}
          onClose={() => setProjMenu(null)}
        />
      )}
    </div>
  );
}
