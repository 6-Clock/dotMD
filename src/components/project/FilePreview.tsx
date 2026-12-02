import { useEffect, useState } from "react";
import { ExternalLink, FolderOpen, X } from "lucide-react";
import * as api from "../../api";
import { highlightLines, languageFor, escapeHtml } from "../../markdown/highlight";

/* A text or code file from the project, read-only on a paper sheet over the
   page: name + size, Open with… / Show in folder, then the file in mono with
   line numbers and syntax colours. Esc closes. */

export const sizeLabel = (b: number) =>
  b < 1024 ? `${b} B` : b < 1024 ** 2 ? `${(b / 1024).toFixed(b < 10240 ? 1 : 0)} KB` : `${(b / 1024 ** 2).toFixed(1)} MB`;

export function FilePreview({ project, rel, onClose }: { project: string; rel: string; onClose: () => void }) {
  const [file, setFile] = useState<api.TextFile | null>(null);
  const [lines, setLines] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const name = rel.split("/").pop() ?? rel;
  const folder = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";

  useEffect(() => {
    let live = true;
    setFile(null);
    setLines(null);
    api
      .readProjectFile(project, rel)
      .then(async (f) => {
        if (!live) return;
        setFile(f);
        if (f.binary) return;
        const text = f.text.replace(/\r\n?/g, "\n");
        const plain = text.split("\n").map(escapeHtml);
        setLines(plain);
        // Colour it once the plain text is up (big files stay responsive).
        if (text.length < 400_000) {
          const lit = await highlightLines(text, languageFor(name));
          if (live && lit) setLines(lit);
        }
      })
      .catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [project, rel, name]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const fail = (e: unknown) => setError(String(e));

  return (
    <div className="fp-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="fp-sheet" role="dialog" aria-label={name}>
        <header className="fp-head">
          <div className="fp-title">
            <strong>{name}</strong>
            <span>
              {folder && <>{folder} · </>}
              {file ? sizeLabel(file.bytes) : ""}
              {lines && ` · ${lines.length.toLocaleString()} ${lines.length === 1 ? "line" : "lines"}`}
            </span>
          </div>
          <button className="st-btn quiet-icon" onClick={() => api.openProjectFileWith(project, rel).catch(fail)}>
            <ExternalLink size={14} strokeWidth={2.2} /> Open with…
          </button>
          <button className="st-btn quiet-icon" onClick={() => api.revealProjectFile(project, rel).catch(fail)}>
            <FolderOpen size={14} strokeWidth={2.2} /> Show in folder
          </button>
          <button className="fp-close" aria-label="Close (Esc)" title="Close (Esc)" onClick={onClose}>
            <X size={17} strokeWidth={2.4} />
          </button>
        </header>
        <div className="fp-body">
          {error ? (
            <p className="fp-note">{error}</p>
          ) : !file ? null : file.binary ? (
            <div className="fp-binary">
              <strong>This file isn't text</strong>
              <span>dotMD can't show it here.</span>
              <button className="st-btn" onClick={() => api.openProjectFile(project, rel).catch(fail)}>
                <ExternalLink size={14} strokeWidth={2.2} /> Open in its app
              </button>
            </div>
          ) : (
            <>
              <pre className="fp-code">
                {lines?.map((l, i) => (
                  <span key={i} className="fp-line" dangerouslySetInnerHTML={{ __html: l || " " }} />
                ))}
              </pre>
              {file.truncated && <p className="fp-note">Showing the first 1 MB of {sizeLabel(file.bytes)}.</p>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
