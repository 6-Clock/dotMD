import { Check, ListChecks } from "lucide-react";
import type { Todo } from "../../api";
import { dueLabel, parseIso } from "../../dates";

/* The project page's Tasks tab as cards under the due-date groups.
   The next task up is a solid block in the project colour, the rest a tint
   of it; overdue ones get a red ring. A card shows the title, two lines of
   description, the due chip with how long is left, #tags, the checklist
   inside the description as n/m, and how long ago it was added. */

const DAY_MS = 86_400_000;
const daysBetween = (from: string, to: string) => Math.round((parseIso(to).getTime() - parseIso(from).getTime()) / DAY_MS);

/** A checklist line: `- [ ] …`, `* [x] …`, `1. [ ] …`. */
export const CHECK_LINE = /^(\s*(?:[-*+]|\d+[.)])\s+\[)( |x|X)(\])/;

/** The checklist items (`- [ ] …`) in order, fenced code skipped — the
 *  same numbering `toggleCheck` and the rendered description use. */
export function checkItems(desc: string): { text: string; done: boolean }[] {
  const out: { text: string; done: boolean }[] = [];
  let fence = false;
  for (const l of desc.split("\n")) {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    if (fence) continue;
    const m = CHECK_LINE.exec(l);
    if (m) out.push({ text: plain(l.slice(m[0].length)).trim(), done: m[2] !== " " });
  }
  return out;
}

/** `- [ ]` / `- [x]` lines in the description. */
export function checklist(desc: string) {
  const items = checkItems(desc);
  return { done: items.filter((i) => i.done).length, total: items.length };
}

/** Flip the n-th checklist item (fenced code skipped). */
export function toggleCheck(desc: string, n: number): string {
  const lines = desc.split("\n");
  let fence = false;
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fence = !fence;
    if (fence) continue;
    if (!CHECK_LINE.test(lines[i])) continue;
    if (seen++ === n) {
      lines[i] = lines[i].replace(CHECK_LINE, (_, a: string, mark: string, b: string) => `${a}${mark === " " ? "x" : " "}${b}`);
      break;
    }
  }
  return lines.join("\n");
}

/** A task-list line as markdown-it renders one, quotes included:
 *  `- [ ] x`, `> 1. [x] y`. */
const TASK_LINE = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)( |x|X)(\](?:\s|$))/;

/** Flip the checklist item on source line `line` (0-based); a line that
 *  isn't one is left alone. Used with the renderer's `data-line`. */
export function toggleLine(desc: string, line: number): string {
  const lines = desc.split("\n");
  const l = lines[line];
  if (l === undefined || !TASK_LINE.test(l)) return desc;
  lines[line] = l.replace(TASK_LINE, (_, a: string, mark: string, b: string) => `${a}${mark === " " ? "x" : " "}${b}`);
  return lines.join("\n");
}

/** Inline Markdown → plain text (for card previews). */
const plain = (s: string) =>
  s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|==)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_](\S.*?\S|\S)[*_](?!\w)/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1");

/** The description without checklist lines (they show as their own list),
 *  code fences, or Markdown markers: headings and bullets read as text. */
export function prose(desc: string): string {
  const out: string[] = [];
  let fence = false;
  for (const l of desc.split("\n")) {
    if (/^\s*(```|~~~)/.test(l)) {
      fence = !fence;
      continue;
    }
    if (fence || CHECK_LINE.test(l)) continue;
    const line = plain(
      l
        .replace(/^\s*#{1,6}\s+/, "")
        .replace(/^\s*>\s?/, "")
        .replace(/^(\s*)[-*+]\s+/, "$1• "),
    );
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) continue;
    out.push(line.trimEnd());
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export const tagsOf = (text: string) => [...new Set([...text.matchAll(/(?:^|\s)#(\p{L}[\p{L}\p{N}_-]*)/gu)].map((m) => m[1]))];

/** "added today", "added 3d ago", "added 2w ago", "added 4mo ago". */
export function addedAgo(created: string): string {
  const t = Date.parse(created);
  if (!t) return "";
  const days = Math.floor((Date.now() - t) / DAY_MS);
  if (days < 1) return "Added today";
  if (days < 14) return `Added ${days}d ago`;
  if (days < 60) return `Added ${Math.floor(days / 7)}w ago`;
  if (days < 365) return `Added ${Math.floor(days / 30)}mo ago`;
  return `Added ${Math.floor(days / 365)}y ago`;
}

/** "in 3 days" / "2 days late" next to the due chip ("" for today/tomorrow). */
export function left(deadline: string, today: string): string {
  const d = daysBetween(today, deadline);
  if (d < 0) return `${-d} ${d === -1 ? "day" : "days"} late`;
  if (d <= 1) return "";
  if (d < 14) return `in ${d} days`;
  return `in ${Math.round(d / 7)} weeks`;
}

export function TaskCard({
  todo,
  today,
  lead,
  selected,
  onOpen,
  onToggle,
  onMenu,
  onCheckItem,
}: {
  todo: Todo;
  today: string;
  /** The next task up: a solid block in the project colour. */
  lead: boolean;
  selected: boolean;
  onOpen: () => void;
  onToggle: () => void;
  onMenu: (e: React.MouseEvent) => void;
  /** Tick the n-th checklist item from the card. */
  onCheckItem?: (n: number) => void;
}) {
  const late = !todo.done && !!todo.deadline && todo.deadline < today;
  const items = checkItems(todo.description);
  const list = { done: items.filter((i) => i.done).length, total: items.length };
  const SHOWN = 3;
  const text = prose(todo.description);
  const tags = tagsOf(`${todo.text} ${todo.description}`).slice(0, 3);
  const rel = todo.deadline && !todo.done ? left(todo.deadline, today) : "";
  const cls = ["tk-card", lead && !todo.done ? "lead" : "", late ? "late" : "", todo.done ? "done" : "", selected ? "pj-sel" : ""]
    .filter(Boolean)
    .join(" ");

  return (
    <article className={cls} onClick={onOpen} onContextMenu={onMenu} aria-label={todo.text}>
      <header className="tk-top">
        <h4 className="tk-title">{todo.text}</h4>
        <button
          className="tk-check"
          role="checkbox"
          aria-checked={todo.done}
          aria-label={todo.done ? "Mark as not done" : "Mark as done"}
          title={todo.done ? "Mark as not done (Space)" : "Done (Space)"}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
        >
          <Check size={13} strokeWidth={3} />
        </button>
      </header>
      {text && <p className="tk-desc">{text}</p>}
      {items.length > 0 && (
        <ul className="tk-items">
          {items.slice(0, SHOWN).map((it, n) => (
            <li key={n} className={it.done ? "done" : ""}>
              <button
                className="tk-item-box"
                role="checkbox"
                aria-checked={it.done}
                aria-label={it.text || "Checklist item"}
                onClick={(e) => {
                  e.stopPropagation();
                  onCheckItem?.(n);
                }}
              >
                <Check size={10} strokeWidth={3.4} />
              </button>
              <span>{it.text}</span>
            </li>
          ))}
          {items.length > SHOWN && <li className="tk-more">+{items.length - SHOWN} more</li>}
        </ul>
      )}
      <footer className="tk-foot">
        <span className="tk-chips">
          {todo.deadline && (
            <span className={`tk-chip tk-due ${late ? "late" : ""}`}>
              {late ? "Overdue · " : "Due "}
              {dueLabel(todo.deadline)}
              {rel && !late && <em> · {rel}</em>}
            </span>
          )}
          {late && rel && <span className="tk-chip tk-due late">{rel}</span>}
          {tags.map((t) => (
            <span key={t} className="tk-chip tk-tag">
              #{t}
            </span>
          ))}
          {list.total > 0 && (
            <span className="tk-chip tk-list" title={`${list.done} of ${list.total} checked`}>
              <ListChecks size={12} strokeWidth={2.4} />
              {list.done}/{list.total}
              <i>
                <b style={{ width: `${(list.done / list.total) * 100}%` }} />
              </i>
            </span>
          )}
        </span>
        <span className="tk-age">{addedAgo(todo.created)}</span>
      </footer>
    </article>
  );
}
