import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, ListChecks, Trash2, X } from "lucide-react";
import { todoIndex, todoKey, useStore } from "../store";
import * as api from "../api";
import { nextSwatch, subjectStyle } from "../subjects";
import { SubjectInput } from "./SubjectInput";
import { DateInput } from "./DateInput";
import { SwatchPicker } from "./SwatchPicker";
import { dueLabel, todayIso } from "../dates";
import { renderMarkdown } from "../markdown/render";
import { highlightHtml, languageFor } from "../markdown/highlight";
import { addedAgo, checklist, left, tagsOf, toggleLine } from "./project/TaskCards";

/* The task panel, dotMD's one task editor: click a task anywhere (project
   Tasks tab, To-do panel, Board, Calendar) and it opens on the right. The
   check is Completed; the title, Subject (with its colour), Due and the
   Markdown description all edit in place and save at once. E edits the
   title, Space marks done, ←/→ walk the list it was opened from, Delete
   deletes (undo toast), Esc closes. */

/** `[[note]]` / `[[note|label]]` → a link the viewer opens itself. */
const wikiLinks = (text: string) =>
  text.replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, target: string, label?: string) =>
    `[${(label ?? target).trim()}](#dotmd-note:${encodeURIComponent(target.trim())})`,
  );


// Width: drag the left edge; remembered per viewer (localStorage).
const WIDTH_KEY = "dotmd-task-viewer-width";
const MIN_W = 360;
const maxW = () => Math.max(MIN_W, window.innerWidth - 80);
function savedWidth(): number {
  try {
    const w = Number(localStorage.getItem(WIDTH_KEY));
    return w >= MIN_W ? w : 460;
  } catch {
    return 460;
  }
}

export function TaskViewer() {
  const [width, setWidth] = useState(savedWidth);
  const [resizing, setResizing] = useState(false);
  const startResize = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    let w = startW;
    setResizing(true);
    const move = (ev: PointerEvent) => {
      w = Math.min(maxW(), Math.max(MIN_W, startW + (startX - ev.clientX)));
      setWidth(w);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setResizing(false);
      try {
        localStorage.setItem(WIDTH_KEY, String(Math.round(w)));
      } catch {
        /* per-viewer convenience only */
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const viewing = useStore((s) => s.viewing);
  const index = useStore((s) => (s.viewing ? todoIndex(s.todos, s.viewing.todo) : -1));
  const todo = useStore((s) => (index >= 0 ? s.todos[index] : undefined));
  const colors = useStore((s) => s.settings?.subject_colors);
  const editing = useStore((s) => s.editingTodo);
  const [html, setHtml] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);
  const today = todayIso();

  // Deleted (or renamed away) while open: close.
  useEffect(() => {
    if (viewing && index < 0) useStore.setState({ viewing: null });
  }, [viewing, index]);

  const desc = todo?.description ?? "";
  useEffect(() => {
    let live = true;
    if (!desc.trim()) return setHtml("");
    renderMarkdown(wikiLinks(desc)).then((h) => live && setHtml(h));
    return () => {
      live = false;
    };
  }, [desc]);

  // Tickable checklists and coloured code after each render.
  useLayoutEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    root.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox").forEach((box) => {
      // The renderer tags each list item with its source line.
      const line = Number(box.closest("li")?.getAttribute("data-line"));
      if (!Number.isInteger(line)) return;
      box.disabled = false;
      box.onclick = (e) => {
        e.preventDefault();
        const st = useStore.getState();
        const i = st.viewing ? todoIndex(st.todos, st.viewing.todo) : -1;
        if (i < 0) return;
        const description = toggleLine(st.todos[i].description, line);
        if (description !== st.todos[i].description) st.updateTodoAt(i, { description });
      };
    });
    let live = true;
    root.querySelectorAll<HTMLElement>("pre code[class*=language-]").forEach((code) => {
      const lang = /language-([\w+#.-]+)/.exec(code.className)?.[1] ?? "";
      highlightHtml(code.textContent ?? "", languageFor(lang)).then((h) => {
        if (live && h !== null) code.innerHTML = h;
      });
    });
    return () => {
      live = false;
    };
  }, [html]);

  const list = viewing?.list ?? [];
  const pos = todo ? list.findIndex((t) => todoKey(t) === todoKey(todo)) : -1;
  const step = (d: 1 | -1) => {
    const next = list[pos + d];
    if (next && viewing) useStore.setState({ viewing: { todo: next, list } });
  };
  const close = () => useStore.setState({ viewing: null });

  // Edit in place: click the title or the description. The viewer holds the
  // task by identity (created + subject + text), so a new title re-points it.
  const [editTitle, setEditTitle] = useState(false);
  const [editDesc, setEditDesc] = useState(false);
  const descRef = useRef<HTMLTextAreaElement>(null);
  const shownKey = todo ? todoKey(todo) : "";
  const [editSubject, setEditSubject] = useState(false);
  const [editDue, setEditDue] = useState(false);
  const [colorOpen, setColorOpen] = useState(false);
  useEffect(() => {
    setEditTitle(false);
    setEditDesc(false);
    setEditSubject(false);
    setEditDue(false);
    setColorOpen(false);
  }, [shownKey]);
  const anyEdit = editTitle || editDesc || editSubject || editDue;
  useEffect(() => {
    useStore.setState({ viewEditing: anyEdit });
    return () => useStore.setState({ viewEditing: false });
  }, [anyEdit]);
  // "Edit" from anywhere (E, right-click → Edit…): the title, ready to type.
  const editSeq = useStore((s) => s.viewEditSeq);
  useEffect(() => {
    if (editSeq) setEditTitle(true);
  }, [editSeq]);
  const patch = (p: Partial<api.Todo>) => {
    const st = useStore.getState();
    const i = st.viewing ? todoIndex(st.todos, st.viewing.todo) : -1;
    if (i < 0) return;
    const old = st.todos[i];
    st.updateTodoAt(i, p);
    const now = useStore.getState().todos[i];
    useStore.setState((v) =>
      v.viewing
        ? { viewing: { todo: now, list: v.viewing.list.map((t) => (todoKey(t) === todoKey(old) ? now : t)) } }
        : {},
    );
  };
  // The description box grows with its text.
  const grow = () => {
    const ta = descRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight}px`;
  };
  useLayoutEffect(() => {
    if (!editDesc) return;
    grow();
    const ta = descRef.current;
    ta?.focus();
    ta?.setSelectionRange(ta.value.length, ta.value.length);
  }, [editDesc]);

  // Keys, while no field has focus and no sheet or menu is over it.
  const keyState = useRef({ index, editing, pos });
  keyState.current = { index, editing, pos };
  useEffect(() => {
    if (!viewing) return;
    const onKey = (e: KeyboardEvent) => {
      const { index, editing } = keyState.current;
      if (index < 0 || editing !== null || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      if (document.querySelector(".context-menu")) return;
      const st = useStore.getState();
      const k = e.key;
      if (k === "Escape") close();
      else if (k === "e" || k === "E") setEditTitle(true);
      else if (k === " ") st.toggleTodoAt(index);
      else if (k === "ArrowLeft") step(-1);
      else if (k === "ArrowRight") step(1);
      else if (k === "Delete") {
        st.deleteTodoAt(index);
        close();
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewing]);

  const onClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    const a = target.closest("a");
    if (!a) {
      // Not a link, a checkbox, a summary or a text selection: edit the text.
      if (target.closest("input, summary, button")) return;
      if (!window.getSelection()?.isCollapsed) return;
      setEditDesc(true);
      return;
    }
    const href = a.getAttribute("href") ?? "";
    e.preventDefault();
    if (href.startsWith("#dotmd-note:")) {
      const target = decodeURIComponent(href.slice("#dotmd-note:".length)).toLowerCase();
      const st = useStore.getState();
      const hit =
        st.notes.find((n) => n.name.toLowerCase() === target) ??
        st.notes.find((n) => api.noteLabel(n.name).toLowerCase() === target.split("/").pop());
      if (hit) {
        close();
        st.openNote(hit.name, "pin").then(() => useStore.setState({ activeView: null }));
      } else st.showNotice(`No note called "${target}"`);
    } else if (/^(https?:|mailto:)/i.test(href)) api.openUrl(href).catch(() => {});
  };

  if (!viewing || !todo) return null;
  const st = useStore.getState();
  const late = !todo.done && !!todo.deadline && todo.deadline < today;
  const rel = todo.deadline && !todo.done ? left(todo.deadline, today) : "";
  const tags = tagsOf(`${todo.text} ${todo.description}`);
  const list2 = checklist(todo.description);

  return (
    <aside
      className={`tv ${resizing ? "resizing" : ""}`}
      role="dialog"
      aria-label={`Task: ${todo.text}`}
      style={{ ...subjectStyle(todo.subject, colors), "--tv-w": `${Math.min(width, maxW())}px` } as React.CSSProperties}
    >
      <div
        className="tv-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the task viewer"
        title="Drag to resize · double-click to reset"
        onPointerDown={startResize}
        onDoubleClick={() => {
          setWidth(460);
          try {
            localStorage.removeItem(WIDTH_KEY);
          } catch {
            /* per-viewer convenience only */
          }
        }}
      />
      <header className="tv-bar">
        {todo.subject ? (
          <span className="tv-subject">
            <i /> {todo.subject}
          </span>
        ) : (
          <span className="tv-subject none">No subject</span>
        )}
        <span className="tv-gap" />
        {list.length > 1 && (
          <>
            <span className="tv-count">
              {pos + 1} of {list.length}
            </span>
            <button className="tv-icon" aria-label="Previous task (←)" title="Previous (←)" disabled={pos <= 0} onClick={() => step(-1)}>
              <ChevronLeft size={16} strokeWidth={2.4} />
            </button>
            <button
              className="tv-icon"
              aria-label="Next task (→)"
              title="Next (→)"
              disabled={pos >= list.length - 1}
              onClick={() => step(1)}
            >
              <ChevronRight size={16} strokeWidth={2.4} />
            </button>
          </>
        )}
        <button className="tv-icon" aria-label="Close (Esc)" title="Close (Esc)" onClick={close}>
          <X size={17} strokeWidth={2.4} />
        </button>
      </header>

      <div className="tv-scroll">
        <div className="tv-head">
          <button
            className={`tv-check ${todo.done ? "on" : ""}`}
            role="checkbox"
            aria-checked={todo.done}
            aria-label={todo.done ? "Mark as not done" : "Mark as done"}
            title={todo.done ? "Mark as not done (Space)" : "Done (Space)"}
            onClick={() => st.toggleTodoAt(index)}
          >
            <Check size={15} strokeWidth={3} />
          </button>
          {editTitle ? (
            <textarea
              autoFocus
              className="tv-title tv-title-input"
              defaultValue={todo.text}
              rows={1}
              aria-label="Task title"
              onFocus={(e) => {
                e.currentTarget.select();
                e.currentTarget.style.height = `${e.currentTarget.scrollHeight}px`;
              }}
              onInput={(e) => {
                e.currentTarget.style.height = "auto";
                e.currentTarget.style.height = `${e.currentTarget.scrollHeight}px`;
              }}
              onBlur={(e) => {
                setEditTitle(false);
                const text = e.currentTarget.value.replace(/\s*\n\s*/g, " ").trim();
                if (text && text !== todo.text) patch({ text });
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
                if (e.key === "Escape") {
                  e.currentTarget.value = todo.text;
                  e.currentTarget.blur();
                }
              }}
            />
          ) : (
            <h2
              className={`tv-title tv-editable ${todo.done ? "done" : ""}`}
              title="Click to edit"
              onClick={() => setEditTitle(true)}
            >
              {todo.text}
            </h2>
          )}
        </div>
        {(tags.length > 0 || list2.total > 0) && (
        <div className="tv-chips">
          {tags.map((t) => (
            <span key={t} className="tk-chip tk-tag">
              #{t}
            </span>
          ))}
          {list2.total > 0 && (
            <span className="tk-chip tk-list">
              <ListChecks size={12} strokeWidth={2.4} />
              {list2.done}/{list2.total}
              <i>
                <b style={{ width: `${(list2.done / list2.total) * 100}%` }} />
              </i>
            </span>
          )}
        </div>
        )}

        <dl className="tv-props">
          <dt>Subject</dt>
          <dd>
            <span className="tv-color-wrap">
              <button
                className={`tv-color ${todo.subject ? "" : "none"} ${colorOpen ? "on" : ""}`}
                aria-label={todo.subject ? `Colour for ${todo.subject}` : "No subject"}
                title={todo.subject ? `Colour for every “${todo.subject}” task` : undefined}
                disabled={!todo.subject}
                onClick={() => setColorOpen((v) => !v)}
              />
              {colorOpen && todo.subject && (
                <ColorPopover
                  subject={todo.subject}
                  value={colors?.[todo.subject] ?? nextSwatch(colors ?? {})}
                  onClose={() => setColorOpen(false)}
                />
              )}
            </span>
            {editSubject ? (
              <SubjectField
                value={todo.subject}
                onDone={(subject) => {
                  setEditSubject(false);
                  if (subject !== null && subject !== todo.subject) patch({ subject });
                }}
              />
            ) : (
              <button className="tv-prop-value" onClick={() => setEditSubject(true)}>
                {todo.subject || <span className="tv-prop-empty">None</span>}
              </button>
            )}
          </dd>
          <dt>Due</dt>
          <dd>
            {editDue ? (
              <DueField
                value={todo.deadline}
                onChange={(deadline) => patch({ deadline })}
                onDone={() => setEditDue(false)}
              />
            ) : (
              <button className={`tv-prop-value ${late ? "late" : ""}`} onClick={() => setEditDue(true)}>
                {todo.deadline ? (
                  <>
                    {dueLabel(todo.deadline)}
                    {rel && <span className="tv-prop-rel"> · {rel}</span>}
                  </>
                ) : (
                  <span className="tv-prop-empty">No due date</span>
                )}
              </button>
            )}
            {todo.deadline && !editDue && (
              <button className="tv-prop-clear" aria-label="Remove due date" title="Remove due date" onClick={() => patch({ deadline: "" })}>
                <X size={12} strokeWidth={2.8} />
              </button>
            )}
          </dd>
          <dt>Added</dt>
          <dd className="tv-prop-static">
            {addedAgo(todo.created).replace(/^Added /, "")}
            {todo.done && " · Done"}
          </dd>
        </dl>

        {editDesc ? (
          <div className="tv-desc-edit">
            <textarea
              ref={descRef}
              className="tv-desc-input"
              defaultValue={todo.description}
              placeholder="Notes, links, a checklist (- [ ] step)…"
              aria-label="Description"
              onInput={grow}
              onBlur={(e) => {
                setEditDesc(false);
                const description = e.currentTarget.value.replace(/\s+$/, "");
                if (description !== todo.description) patch({ description });
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Escape") {
                  e.currentTarget.value = todo.description;
                  e.currentTarget.blur();
                }
                // Tab indents (checklists nest) instead of leaving the box.
                if (e.key === "Tab") {
                  e.preventDefault();
                  const ta = e.currentTarget;
                  ta.setRangeText("   ", ta.selectionStart, ta.selectionEnd, "end");
                  grow();
                }
              }}
            />
            <span className="tv-desc-hint">
              Markdown · click away to save · <kbd>Esc</kbd> cancels
            </span>
          </div>
        ) : html ? (
          <div
            className="md-body tv-body tv-editable"
            ref={bodyRef}
            title="Click to edit"
            onClick={onClick}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        ) : (
          <button className="tv-empty" onClick={() => setEditDesc(true)}>
            No description yet. Click to write one…
          </button>
        )}
      </div>

      <footer className="tv-foot">
        <span className="tv-keys">
          <kbd>E</kbd> title · <kbd>Space</kbd> done · <kbd>←</kbd>
          <kbd>→</kbd> tasks · <kbd>Esc</kbd> close
        </span>
        <span className="tv-gap" />
        <button
          className="st-btn danger"
          onClick={() => {
            st.deleteTodoAt(index);
            close();
          }}
        >
          <Trash2 size={13} strokeWidth={2.2} /> Delete
        </button>
      </footer>
    </aside>
  );
}

/** Subject, edited in place: the shared type-ahead. Enter or click away
 *  saves, Esc cancels (`onDone(null)`). */
function SubjectField({ value, onDone }: { value: string; onDone: (v: string | null) => void }) {
  const [draft, setDraft] = useState(value);
  const done = useRef(false);
  const finish = (v: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(v === null ? null : v.trim());
  };
  return (
    <div
      className="tv-prop-field"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) finish(draft);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" && !e.defaultPrevented) finish(null);
      }}
      ref={(el) => el?.querySelector("input")?.focus()}
    >
      <SubjectInput value={draft} onChange={setDraft} onEnter={() => finish(draft)} />
    </div>
  );
}

/** Due, edited in place: typed MM / DD / YYYY + the month picker. Every
 *  readable date saves at once; Enter, Esc or clicking away closes it. */
function DueField({ value, onChange, onDone }: { value: string; onChange: (v: string) => void; onDone: () => void }) {
  return (
    <div
      className="tv-prop-field"
      onBlur={(e) => {
        // The month picker is portalled and never takes focus.
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onDone();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" && !document.querySelector(".date-pop")) onDone();
      }}
      ref={(el) => {
        const input = el?.querySelector("input");
        if (input && document.activeElement !== input) input.focus();
      }}
    >
      <DateInput
        value={value}
        onChange={(v) => {
          if (v !== value) onChange(v);
        }}
        onEnter={onDone}
      />
    </div>
  );
}

/** The subject's colour: the swatches in a small popover under the dot. */
function ColorPopover({ subject, value, onClose }: { subject: string; value: string; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node) && !(e.target as HTMLElement).closest(".tv-color")) onClose();
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc, true);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", esc, true);
    };
  }, [onClose]);
  return (
    <div className="tv-color-pop" ref={ref} role="dialog" aria-label={`Colour for ${subject}`}>
      <span className="tv-color-pop-label">Colour for every “{subject}” task</span>
      <SwatchPicker value={value} onChange={(name) => useStore.getState().setSubjectColor(subject, name)} />
    </div>
  );
}
