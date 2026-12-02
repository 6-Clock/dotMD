import { syntaxTree } from "@codemirror/language";
import {
  type EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { convertFileSrc } from "@tauri-apps/api/core";
import * as api from "../api";
import { useStore } from "../store";

/* Inline images: a `![alt](../assets/file.png)` link renders as a block under
   its line. Relative paths resolve against the open note's folder, so a note
   in a project (or a linked repo) shows `assets/x.png` / `../img/y.png` like
   any Markdown viewer would; web URLs and absolute paths stay plain text.
   Block widgets must come from a StateField (a ViewPlugin can't provide
   them), unlike conceal.ts. */

/** Absolute folder of the open note ("" while unknown). */
let noteDir = "";

/** Re-run the image scan (once the note's folder is known). */
const refreshImages = StateEffect.define<null>();

/** Track the open note's folder and re-render images whenever it changes. */
export function loadAssetsDir(view: EditorView) {
  let seq = 0;
  const load = (note: string) => {
    const mine = ++seq;
    noteDir = "";
    if (!note) return;
    api
      .noteDir(note)
      .then((dir) => {
        if (mine !== seq) return; // switched again meanwhile
        noteDir = dir;
        view.dispatch({ effects: refreshImages.of(null) });
      })
      .catch(() => {});
  };
  load(useStore.getState().currentNote);
  return useStore.subscribe((s, prev) => {
    if (s.currentNote !== prev.currentNote) load(s.currentNote);
  });
}

/** A relative image path (not a URL, not absolute), else null. */
export function assetFile(url: string): string | null {
  const u = url.trim().replace(/^<|>$/g, "");
  if (!u || /^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith("/") || u.startsWith("\\")) return null;
  return u;
}

/** `rel` joined onto `dir`, with `.` / `..` resolved. */
function joinPath(dir: string, rel: string) {
  const sep = dir.includes("\\") ? "\\" : "/";
  const parts = dir.split(/[\\/]/);
  for (const seg of decodeURIComponent(rel).split(/[\\/]/)) {
    if (seg === "..") parts.length > 1 && parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join(sep);
}

function srcFor(file: string) {
  return convertFileSrc(joinPath(noteDir, file));
}

class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly file: string,
  ) {
    super();
  }

  eq(other: ImageWidget) {
    return other.src === this.src && other.alt === this.alt;
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement("div");
    wrap.className = "cm-image";
    const img = document.createElement("img");
    img.src = this.src;
    img.alt = this.alt;
    img.draggable = false;
    img.decoding = "async";
    img.onload = () => {
      wrap.classList.add("loaded");
      view.requestMeasure();
    };
    img.onerror = () => {
      wrap.classList.add("missing");
      wrap.replaceChildren(`Image not found · ${this.file}`);
      view.requestMeasure();
    };
    img.onclick = () => useStore.getState().setLightbox({ src: this.src, alt: this.alt });
    wrap.appendChild(img);
    return wrap;
  }

  // Clicks belong to the image (lightbox), not the editor's caret.
  ignoreEvent() {
    return true;
  }
}

function build(state: EditorState): DecorationSet {
  if (!noteDir) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name !== "Image") return;
      const urlNode = node.node.getChild("URL");
      if (!urlNode) return false;
      const file = assetFile(state.sliceDoc(urlNode.from, urlNode.to));
      if (!file) return false;
      const text = state.sliceDoc(node.from, node.to);
      const alt = /^!\[([^\]]*)\]/.exec(text)?.[1] ?? "";
      const lineEnd = state.doc.lineAt(node.to).to;
      builder.add(
        lineEnd,
        lineEnd,
        Decoration.widget({ widget: new ImageWidget(srcFor(file), alt, file), block: true, side: 1 }),
      );
      return false;
    },
  });
  return builder.finish();
}

export const imageBlocks = StateField.define<DecorationSet>({
  create: (state) => build(state),
  update(deco, tr) {
    if (
      tr.docChanged ||
      tr.effects.some((e) => e.is(refreshImages)) ||
      syntaxTree(tr.state) !== syntaxTree(tr.startState)
    ) {
      return build(tr.state);
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Insert an image link on its own line at the cursor. */
export function insertImageLink(view: EditorView, link: string) {
  const { state } = view;
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  const before = pos > line.from ? "\n" : "";
  const after = pos < line.to ? "\n" : "";
  const insert = `${before}![](${link})${after}`;
  view.dispatch({
    changes: { from: pos, to: state.selection.main.to, insert },
    selection: { anchor: pos + before.length + `![](${link})`.length },
    scrollIntoView: true,
  });
  view.focus();
}

export const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/avif": "avif",
};

/** Ctrl+V with image data saves it next to the note (its project's assets/,
    or the shared one) and links it. Text pastes fall through to CodeMirror. */
export const imagePaste = EditorView.domEventHandlers({
  paste(event, view) {
    const item = Array.from(event.clipboardData?.items ?? []).find(
      (i) => i.kind === "file" && i.type in MIME_EXT,
    );
    const file = item?.getAsFile();
    if (!item || !file) return false;
    event.preventDefault();
    const ext = MIME_EXT[item.type]; // read now: the item is dead after the event
    file
      .arrayBuffer()
      .then((buf) => api.saveImage(new Uint8Array(buf), ext, useStore.getState().currentNote))
      .then((link) => insertImageLink(view, link))
      .catch((e) => console.error("image paste failed", e));
    return true;
  },
});

export const IMAGE_EXTS = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"];
