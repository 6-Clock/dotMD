use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

/// The always-present home note that summoning lands on.
pub const SCRATCH: &str = "scratch";

/// The old per-folder trash name. Still skipped by scans (dot-folders), and
/// moved into `trash/` at startup by `trash::migrate_layout`.
pub const TRASH: &str = crate::trash::OLD;

/// A note in the app. `name` is its **id** (see `note_path`): `Plan` /
/// `Some folder/Plan` under notes/, `@<project stem>/docs/spec` inside a
/// project's directory. Its display name is the last segment.
#[derive(Serialize, Deserialize, Clone)]
pub struct NoteMeta {
    pub name: String,
    pub title: String,
    pub modified: u64, // seconds since UNIX epoch
    /// First line of body text after the title line ("" if none).
    #[serde(default)]
    pub preview: String,
    /// The project whose directory holds it ("" = a loose note in notes/).
    #[serde(default)]
    pub project: String,
    /// Path inside its root, without `.md` ("docs/spec"; "Plan" at the top).
    #[serde(default)]
    pub path: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct SearchHit {
    pub name: String,
    pub title: String,
    pub line: usize,
    pub snippet: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct TagCount {
    pub tag: String,
    pub notes: Vec<String>,
}

/// Where the data folder lives, without creating it.
///
/// - `DOTMD_DATA_DIR` set → that folder (e.g. point a dev run at your real notes).
/// - Debug builds (`npm run tauri dev`) → `<repo>/dev-data/`, git-ignored, so
///   testing never touches the notes you actually use.
/// - Release builds → `%APPDATA%\com.dotmd.app\`.
pub(crate) fn data_root(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(dir) = std::env::var_os("DOTMD_DATA_DIR").filter(|d| !d.is_empty()) {
        return Ok(PathBuf::from(dir));
    }
    if cfg!(debug_assertions) {
        if let Some(repo) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
            return Ok(repo.join("dev-data"));
        }
    }
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// Root data folder (see `data_root`), created on demand.
pub(crate) fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = data_root(app)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// notes/ subfolder, created on demand.
pub fn notes_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = data_dir(app)?.join("notes");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Where deleted notes rest: trash/notes/ (see `trash`), created on demand.
pub(crate) fn trash_dir(app: &AppHandle) -> Result<PathBuf, String> {
    crate::trash::notes_dir(app)
}

/// system/ subfolder for the app-managed scratch note (Untitled). Kept out
/// of notes/ so they never appear in the Files list, quick-open, search, or
/// tag scans — those all iterate notes/ only.
pub(crate) fn system_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = data_dir(app)?.join("system");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Strip an optional `.md`, trim, and reject anything that could escape the
/// notes folder or be an invalid filename. The frontend never touches disk,
/// so this is the single gate for all note names.
pub(crate) fn clean_name(name: &str) -> Result<String, String> {
    let name = name.trim().trim_end_matches(".md").trim();
    if name.is_empty() {
        return Err("Note name cannot be empty".into());
    }
    if name.len() > 120 {
        return Err("Note name is too long".into());
    }
    if name.contains("..") || name.contains('/') || name.contains('\\') {
        return Err("Note name cannot contain path separators".into());
    }
    if name
        .chars()
        .any(|c| c.is_control() || "<>:\"|?*".contains(c))
    {
        return Err("Note name contains invalid characters".into());
    }
    Ok(name.to_string())
}

/// A trash id (`<stamp>__<encoded id>`): the same rules as a note name, but
/// room for the stamp and a whole encoded id (see `trash_base`).
pub(crate) fn clean_trash_id(id: &str) -> Result<String, String> {
    let id = id.trim().trim_end_matches(".md").trim();
    if id.is_empty() || id.len() > TRASH_ID_MAX {
        return Err("Invalid trash id".into());
    }
    if id.contains("..") || id.contains('/') || id.contains('\\')
        || id.chars().any(|c| c.is_control() || "<>:\"|?*".contains(c))
    {
        return Err("Invalid trash id".into());
    }
    Ok(id.to_string())
}

// ---- Note ids --------------------------------------------------------------
//
// A note is addressed by where it lives, so two `README.md`s can coexist:
//   `Plan`                  notes/Plan.md (a loose note)
//   `Old folder/Plan`       notes/Old folder/Plan.md (a folder no project owns)
//   `@Web/docs/spec`        <directory of the project whose file is Web.md>/docs/spec.md
//   `scratch`               system/scratch.md (Untitled)
// Project directories are notes/<file stem>/ for a project kept in dotMD, or
// the folder it is linked to (`folder:` in its front matter).

/// Folders never walked for notes (build output, dependencies, VCS…).
const SKIP_DIRS: &[&str] =
    &["node_modules", "target", "dist", "build", "out", "vendor", "venv", "__pycache__", "assets", "gallery"];
/// dotMD's task file in a project directory (see todo.rs); not a note.
pub const TASKS_FILE: &str = "TASKS.md";
const MAX_DEPTH: usize = 12;
const MAX_NOTES: usize = 20_000;

/// A live note on disk.
pub(crate) struct NoteFile {
    pub id: String,
    pub path: PathBuf,
    /// Owning project's name ("" = loose).
    pub project: String,
    /// Path inside its root, without `.md`.
    pub rel: String,
}

impl NoteFile {
    /// Display name: the last segment of the id.
    pub fn label(&self) -> &str {
        self.rel.rsplit('/').next().unwrap_or(&self.rel)
    }
}

/// Where notes are found: notes/ (loose) and every project's directory.
pub(crate) struct NoteRoot {
    /// "" for notes/, `@<stem>` for a project.
    pub prefix: String,
    pub dir: PathBuf,
    pub project: String,
}

pub(crate) fn note_roots(app: &AppHandle) -> Result<Vec<NoteRoot>, String> {
    let mut roots = vec![NoteRoot { prefix: String::new(), dir: notes_dir(app)?, project: String::new() }];
    for d in crate::projects::dirs(app)? {
        roots.push(NoteRoot { prefix: format!("@{}", d.stem), dir: d.dir, project: d.name });
    }
    Ok(roots)
}

fn walk(dir: &Path, rel: &str, skip: &[&Path], tasks_root: bool, depth: usize, out: &mut Vec<(String, PathBuf)>) {
    if depth > MAX_DEPTH || out.len() >= MAX_NOTES {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else { continue };
        if name.starts_with('.') {
            continue;
        }
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) || skip.iter().any(|s| *s == path) {
                continue;
            }
            let sub = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            walk(&path, &sub, skip, false, depth + 1, out);
        } else if kind.is_file() && path.extension().and_then(|e| e.to_str()) == Some("md") {
            if tasks_root && name == TASKS_FILE {
                continue;
            }
            let stem = &name[..name.len() - 3];
            out.push((if rel.is_empty() { stem.to_string() } else { format!("{rel}/{stem}") }, path));
        }
    }
}

/// Every live note: loose ones under notes/ (any depth, minus the folders
/// projects own) and everything in each project's directory.
pub(crate) fn all_notes(app: &AppHandle) -> Result<Vec<NoteFile>, String> {
    let roots = note_roots(app)?;
    let data = data_dir(app)?;
    let mut out = Vec::new();
    for root in &roots {
        // Never walk into another root (a project folder inside notes/, or one
        // linked folder nested in another), nor into dotMD's data folder from
        // a linked folder that contains it.
        let mut skip: Vec<&Path> = roots.iter().filter(|r| r.dir != root.dir).map(|r| r.dir.as_path()).collect();
        if !root.prefix.is_empty() {
            skip.push(&data);
        }
        let mut found = Vec::new();
        walk(&root.dir, "", &skip, !root.prefix.is_empty(), 0, &mut found);
        for (rel, path) in found {
            let id = if root.prefix.is_empty() { rel.clone() } else { format!("{}/{rel}", root.prefix) };
            out.push(NoteFile { id, path, project: root.project.clone(), rel });
        }
    }
    Ok(out)
}

/// Validate an id: `/`-separated segments that each pass `clean_name`; only
/// the first may start with `@` (a project).
pub(crate) fn clean_id(id: &str) -> Result<String, String> {
    let id = id.trim().trim_end_matches(".md").trim();
    if id.is_empty() {
        return Err("Note name cannot be empty".into());
    }
    let mut parts = Vec::new();
    for seg in id.split('/') {
        parts.push(clean_name(seg)?);
    }
    if parts.len() == 1 && parts[0].starts_with('@') {
        return Err("Invalid note path".into());
    }
    Ok(parts.join("/"))
}

/// The folder and file name an id points at (the file may not exist yet).
fn resolve_id(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let id = clean_id(id)?;
    if id == SCRATCH {
        return Ok(system_dir(app)?.join(format!("{SCRATCH}.md")));
    }
    let mut segs: Vec<&str> = id.split('/').collect();
    let base = if let Some(stem) = segs[0].strip_prefix('@') {
        let dir = crate::projects::dir_by_stem(app, stem)?.ok_or("Project not found")?;
        segs.remove(0);
        dir
    } else {
        notes_dir(app)?
    };
    let last = segs.pop().unwrap_or_default();
    let mut path = base;
    for s in segs {
        path.push(s);
    }
    Ok(path.join(format!("{last}.md")))
}

/// Path of note `id` (see above). A bare name that isn't in notes/ itself
/// falls back to the first note anywhere with that name, so links and tabs
/// from before ids still open.
pub(crate) fn note_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let path = resolve_id(app, id)?;
    let clean = clean_id(id)?;
    if !path.exists() && clean != SCRATCH && !clean.contains('/') {
        if let Some(n) = all_notes(app)?.into_iter().find(|n| n.label() == clean) {
            return Ok(n.path);
        }
    }
    Ok(path)
}

/// Exactly where `id` points, without the by-name fallback (for creating).
pub(crate) fn note_path_exact(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    resolve_id(app, id)
}

/// The id of a note file (inverse of `note_path`); None outside every root.
pub(crate) fn id_of(app: &AppHandle, path: &Path) -> Result<Option<String>, String> {
    if path.parent() == Some(system_dir(app)?.as_path()) {
        return Ok(path.file_stem().and_then(|s| s.to_str()).map(str::to_string));
    }
    Ok(all_notes(app)?.into_iter().find(|n| n.path == path).map(|n| n.id))
}

/// `id` with its last segment replaced by `label`.
fn sibling_id(id: &str, label: &str) -> String {
    match id.rsplit_once('/') {
        Some((dir, _)) => format!("{dir}/{label}"),
        None => label.to_string(),
    }
}

/// Last segment of an id (its display name).
pub(crate) fn label_of(id: &str) -> &str {
    id.rsplit('/').next().unwrap_or(id)
}

/// One-time move of a legacy scratch from notes/ into system/. Preserves
/// the file's content; no-op once it already lives in system/.
fn migrate_to_system(app: &AppHandle, name: &str) -> Result<(), String> {
    let new_path = note_path(app, name)?; // system/<name>.md
    if new_path.exists() {
        return Ok(());
    }
    let old_path = notes_dir(app)?.join(format!("{name}.md"));
    if old_path.exists() {
        fs::rename(&old_path, &new_path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Crash-safe write: write to a temp file then rename over the target, so an
/// interrupted save never leaves a half-written note.
pub(crate) fn write_atomic(path: &Path, content: &str) -> Result<(), String> {
    let mut tmp = path.to_path_buf();
    tmp.set_extension("md.tmp");
    fs::write(&tmp, content).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

/// First meaningful line, with heading/list markers stripped, as a display title.
pub(crate) fn title_from(content: &str, fallback: &str) -> String {
    for line in content.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let t = t.trim_start_matches('#').trim_start_matches("- ").trim();
        if !t.is_empty() {
            return t.chars().take(80).collect();
        }
    }
    fallback.to_string()
}

/// The first non-empty line after the one `title_from` picked, cleaned the
/// same way: a one-line preview for list rows.
pub(crate) fn preview_from(content: &str) -> String {
    let clean = |l: &str| {
        l.trim()
            .trim_start_matches('#')
            .trim_start_matches("- [ ] ")
            .trim_start_matches("- [x] ")
            .trim_start_matches("- ")
            .trim()
            .to_string()
    };
    content
        .lines()
        .map(clean)
        .filter(|t| !t.is_empty())
        .nth(1)
        .map(|t| t.chars().take(120).collect())
        .unwrap_or_default()
}

pub(crate) fn modified_secs(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Make sure the scratch note exists so summon never hits an empty state.
pub fn ensure_scratch(app: &AppHandle) -> Result<(), String> {
    migrate_to_system(app, SCRATCH)?;
    let path = note_path(app, SCRATCH)?;
    if !path.exists() {
        write_atomic(&path, "")?;
    }
    Ok(())
}

/// The Daily page feature was removed. A system/daily.md with real text
/// becomes an ordinary note ("Daily", or "Daily 2"… if taken), keeping its
/// file time; a blank or just-seeded one is moved to the trash.
pub fn retire_daily(app: &AppHandle) -> Result<(), String> {
    let old = system_dir(app)?.join("daily.md");
    if !old.exists() {
        return Ok(());
    }
    let text = fs::read_to_string(&old).unwrap_or_default();
    let blank = matches!(text.trim(), "" | "# Daily");
    let dest = if blank {
        let trash = trash_dir(app)?;
        let stem = crate::trash::free_stem(&trash, "Daily", ".md");
        trash.join(format!("{stem}.md"))
    } else {
        let dir = notes_dir(app)?;
        let name = unique_name("Daily", |cand| dir.join(format!("{cand}.md")).exists());
        dir.join(format!("{name}.md"))
    };
    fs::rename(&old, &dest).map_err(|e| e.to_string())
}

// ---- Commands -------------------------------------------------------------

/// Notes, tags and project folders in one call: one walk over the notes,
/// each file read once (`refreshNotes` runs on every save and watcher event).
#[derive(Serialize)]
pub struct Library {
    pub notes: Vec<NoteMeta>,
    pub tags: Vec<TagCount>,
    pub folders: Vec<FolderMeta>,
}

#[tauri::command]
pub fn list_all(app: AppHandle) -> Result<Library, String> {
    let (notes, tags) = notes_and_tags(&app)?;
    Ok(Library { notes, tags, folders: list_folders(app)? })
}

fn notes_and_tags(app: &AppHandle) -> Result<(Vec<NoteMeta>, Vec<TagCount>), String> {
    use std::collections::{BTreeMap, HashSet};
    let mut notes = Vec::new();
    let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for n in all_notes(app)? {
        let content = fs::read_to_string(&n.path).unwrap_or_default();
        let mut seen = HashSet::new();
        for tag in extract_tags(&content) {
            if seen.insert(tag.clone()) {
                map.entry(tag).or_default().push(n.id.clone());
            }
        }
        notes.push(NoteMeta {
            title: title_from(&content, n.label()),
            preview: preview_from(&content),
            modified: modified_secs(&n.path),
            project: n.project,
            path: n.rel,
            name: n.id,
        });
    }
    notes.sort_by(|a, b| b.modified.cmp(&a.modified));
    notes.sort_by_key(|n| n.name != SCRATCH);
    Ok((notes, tag_counts(map)))
}

/// Tag → notes, busiest tag first.
fn tag_counts(map: std::collections::BTreeMap<String, Vec<String>>) -> Vec<TagCount> {
    let mut out: Vec<TagCount> = map.into_iter().map(|(tag, notes)| TagCount { tag, notes }).collect();
    out.sort_by(|a, b| b.notes.len().cmp(&a.notes.len()).then(a.tag.cmp(&b.tag)));
    out
}

#[tauri::command]
pub fn list_notes(app: AppHandle) -> Result<Vec<NoteMeta>, String> {
    let mut notes = Vec::new();
    for n in all_notes(&app)? {
        let content = fs::read_to_string(&n.path).unwrap_or_default();
        notes.push(NoteMeta {
            title: title_from(&content, n.label()),
            preview: preview_from(&content),
            modified: modified_secs(&n.path),
            project: n.project,
            path: n.rel,
            name: n.id,
        });
    }
    // Most recently modified first; scratch always pinned to the top.
    notes.sort_by(|a, b| b.modified.cmp(&a.modified));
    notes.sort_by_key(|n| n.name != SCRATCH);
    Ok(notes)
}

#[tauri::command]
pub fn read_note(app: AppHandle, name: String) -> Result<String, String> {
    let path = note_path(&app, &name)?;
    if !path.exists() {
        return Ok(String::new());
    }
    fs::read_to_string(&path).map_err(|e| e.to_string())
}

/// Last-modified time (unix secs) of one note, 0 if it doesn't exist yet.
/// Covers scratch/daily too, which list_notes doesn't.
#[tauri::command]
pub fn note_modified(app: AppHandle, name: String) -> Result<u64, String> {
    Ok(modified_secs(&note_path(&app, &name)?))
}

#[tauri::command]
pub fn save_note(app: AppHandle, name: String, content: String) -> Result<(), String> {
    // Exactly this id's file: never the by-name fallback, which could land
    // in a different note with the same name (e.g. this one was deleted on disk).
    let path = note_path_exact(&app, &name)?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    write_atomic(&path, &content)
}

/// Create an empty note at `name` (an id; folders are created as needed).
#[tauri::command]
pub fn create_note(app: AppHandle, name: String) -> Result<(), String> {
    let path = note_path_exact(&app, &name)?;
    if path.exists() {
        return Err("A note with that name already exists".into());
    }
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    write_atomic(&path, "")
}

/// Create a folder inside a project directory or notes/ (`@Web/docs`).
#[tauri::command]
pub fn create_folder(app: AppHandle, path: String) -> Result<(), String> {
    let id = clean_id(&path)?;
    check_folder_name(label_of(&id))?;
    let dir = folder_path(&app, &id)?;
    if dir.exists() {
        return Err("A folder with that name is already there".into());
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())
}

/// Move a note into another folder: `dest` is "" (loose, notes/), `@Web`
/// (a project's top level) or `@Web/docs`. Keeps the name, adding " 2"… on a
/// clash. Returns the new id.
#[tauri::command]
pub fn move_note(app: AppHandle, name: String, dest: String) -> Result<String, String> {
    if clean_id(&name)? == SCRATCH {
        return Err("Untitled can't be moved".into());
    }
    let src = note_path_exact(&app, &name)?;
    if !src.exists() {
        return Err("Note does not exist".into());
    }
    let old_id = id_of(&app, &src)?.unwrap_or(clean_id(&name)?);
    let label = src.file_stem().and_then(|s| s.to_str()).unwrap_or("note").to_string();
    let dest = dest.trim().trim_matches('/');
    // `dest` is a folder, not a note: a bare `@stem` (a project's top level)
    // is valid here, which `clean_id` would reject, so check each segment.
    let prefix = if dest.is_empty() {
        String::new()
    } else {
        let segs = dest.split('/').map(clean_name).collect::<Result<Vec<_>, _>>()?;
        format!("{}/", segs.join("/"))
    };
    // Find the destination folder once (any name in it resolves there). A
    // project that's gone (renamed, deleted) is an error, never a retry loop.
    let dir = note_path_exact(&app, &format!("{prefix}{label}"))
        .map_err(|_| "That project or folder no longer exists".to_string())?
        .parent()
        .ok_or("No folder")?
        .to_path_buf();
    // Already there: nothing to move (no "Plan 2").
    if src.parent() == Some(dir.as_path()) {
        return Ok(old_id);
    }
    let free = unique_name(&label, |cand| dir.join(format!("{cand}.md")).exists());
    let id = format!("{prefix}{free}");
    let to = dir.join(format!("{free}.md"));
    if let Some(dir) = to.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    // Relative image links point at the same files from the new folder.
    let content = fs::read_to_string(&src).unwrap_or_default();
    let (from_dir, to_dir) = (src.parent().unwrap_or(Path::new("")), to.parent().unwrap_or(Path::new("")));
    let relinked = relink_images(&content, from_dir, to_dir);
    move_path(&src, &to)?;
    if relinked != content {
        write_atomic(&to, &relinked)?;
    }
    // Links to it (and its own links, read from the new place) follow.
    crate::links::retarget(&app, &[(old_id, id.clone())])?;
    Ok(id)
}

// ---- Folders inside a project ----------------------------------------------

/// A folder in a project's directory (empty ones too). `id` = `@stem/docs`.
#[derive(Serialize, Clone)]
pub struct FolderMeta {
    pub id: String,
    pub project: String,
    pub path: String,
}

fn walk_dirs(dir: &Path, rel: &str, skip: &[&Path], depth: usize, out: &mut Vec<String>) {
    if depth > MAX_DEPTH || out.len() >= MAX_NOTES {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_string) else { continue };
        if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) || skip.iter().any(|s| *s == path) {
            continue;
        }
        if entry.file_type().map(|k| k.is_dir()).unwrap_or(false) {
            let sub = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            out.push(sub.clone());
            walk_dirs(&path, &sub, skip, depth + 1, out);
        }
    }
}

/// Every folder inside every project's directory (same skips as notes).
#[tauri::command]
pub fn list_folders(app: AppHandle) -> Result<Vec<FolderMeta>, String> {
    let roots = note_roots(&app)?;
    let data = data_dir(&app)?;
    let mut out = Vec::new();
    for root in roots.iter().filter(|r| !r.prefix.is_empty()) {
        let mut skip: Vec<&Path> = roots.iter().filter(|r| r.dir != root.dir).map(|r| r.dir.as_path()).collect();
        skip.push(&data);
        let mut found = Vec::new();
        walk_dirs(&root.dir, "", &skip, 0, &mut found);
        out.extend(found.into_iter().map(|path| FolderMeta {
            id: format!("{}/{path}", root.prefix),
            project: root.project.clone(),
            path,
        }));
    }
    Ok(out)
}

/// Absolute path of folder `id` (`@stem/docs`; never a project's top level).
fn folder_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let id = clean_id(id)?;
    if !id.starts_with('@') {
        return Err("Folders live in projects".into());
    }
    Ok(note_path_exact(app, &id)?.with_extension(""))
}

/// Folder names dotMD keeps for itself (or hides): assets/ holds images.
fn check_folder_name(name: &str) -> Result<String, String> {
    let name = clean_name(name)?;
    if name.eq_ignore_ascii_case("assets") || SKIP_DIRS.contains(&name.as_str()) {
        return Err(format!("\"{name}\" is reserved. Pick another name."));
    }
    Ok(name)
}

/// Rename a project folder in place; returns its new id. Notes inside get
/// new ids, and links that name them by path or id follow.
#[tauri::command]
pub fn rename_folder(app: AppHandle, id: String, to: String) -> Result<String, String> {
    let id = clean_id(&id)?;
    let src = folder_path(&app, &id)?;
    if !src.is_dir() {
        return Err("Folder not found".into());
    }
    let name = check_folder_name(to.trim())?;
    let dst = src.parent().ok_or("No parent")?.join(&name);
    if dst.exists() && !same_file(&src, &dst) {
        return Err("A folder with that name is already there".into());
    }
    let inside: Vec<String> = all_notes(&app)?.into_iter().map(|n| n.id).filter(|n| n.starts_with(&format!("{id}/"))).collect();
    fs::rename(&src, &dst).map_err(|e| format!("Couldn't rename the folder ({e}). Is it open in a terminal or another app?"))?;
    let new_id = sibling_id(&id, &name);
    let moves: Vec<(String, String)> =
        inside.into_iter().map(|old| { let new = format!("{new_id}{}", &old[id.len()..]); (old, new) }).collect();
    crate::links::retarget(&app, &moves)?;
    Ok(new_id)
}

/// Move a project folder (and everything in it, not just notes) to
/// trash/folders/ as one item. Returns the trash name (the restore id).
#[tauri::command]
pub fn delete_folder(app: AppHandle, id: String) -> Result<String, String> {
    let id = clean_id(&id)?;
    let src = folder_path(&app, &id)?;
    if !src.is_dir() {
        return Err("Folder not found".into());
    }
    let trash = crate::trash::folders_dir(&app)?;
    let stem = crate::trash::free_stem(&trash, &trash_base(&id), "");
    move_path(&src, &trash.join(&stem))?;
    Ok(stem)
}

/// Put a trashed folder back where it was (" 2" if that name is taken now;
/// as a folder in notes/ if its project is gone). Returns its id.
#[tauri::command]
pub fn restore_folder(app: AppHandle, stem: String) -> Result<String, String> {
    let stem = clean_trash_id(&stem)?;
    let src = crate::trash::folders_dir(&app)?.join(&stem);
    if !src.is_dir() {
        return Err("Trashed folder not found".into());
    }
    let original = clean_id(&original_from_trash(&stem)).unwrap_or_else(|_| "Restored folder".into());
    let original = match folder_path(&app, &original) {
        Ok(_) => original,
        Err(_) => clean_name(label_of(&original)).unwrap_or_else(|_| "Restored folder".into()),
    };
    let place = |id: &str| -> Result<PathBuf, String> {
        if id.starts_with('@') { folder_path(&app, id) } else { Ok(notes_dir(&app)?.join(id)) }
    };
    let label = label_of(&original).to_string();
    let mut target = original.clone();
    let mut n = 2;
    while place(&target)?.exists() {
        target = sibling_id(&original, &format!("{label} {n}"));
        n += 1;
    }
    let dest = place(&target)?;
    if let Some(dir) = dest.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    move_path(&src, &dest)?;
    Ok(target)
}

/// Move a file or folder; across drives (a linked folder on another disk and
/// the trash) a plain rename fails, so copy then remove.
pub(crate) fn move_path(src: &Path, dst: &Path) -> Result<(), String> {
    let err = match fs::rename(src, dst) {
        Ok(()) => return Ok(()),
        Err(e) => e,
    };
    // Only a move to another drive falls back to copy + delete. Anything
    // else (a folder locked by a terminal, access denied) fails as is, so a
    // live folder is never left half-deleted.
    // Windows ERROR_NOT_SAME_DEVICE = 17, Unix EXDEV = 18.
    let cross = if cfg!(windows) { err.raw_os_error() == Some(17) } else { err.raw_os_error() == Some(18) };
    if !cross {
        return Err(match err.kind() {
            std::io::ErrorKind::PermissionDenied => {
                "It's in use (a terminal or another app has it open). Close it and try again".to_string()
            }
            _ => err.to_string(),
        });
    }
    if let Err(e) = copy_tree(src, dst) {
        // Leave the source untouched and drop the partial copy.
        let _ = if dst.is_dir() { fs::remove_dir_all(dst) } else { fs::remove_file(dst) };
        return Err(e);
    }
    if src.is_dir() {
        fs::remove_dir_all(src).map_err(|e| e.to_string())
    } else {
        fs::remove_file(src).map_err(|e| e.to_string())
    }
}

fn copy_tree(src: &Path, dst: &Path) -> Result<(), String> {
    if src.is_dir() {
        fs::create_dir_all(dst).map_err(|e| e.to_string())?;
        for entry in fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
            copy_tree(&entry.path(), &dst.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        fs::copy(src, dst).map(|_| ()).map_err(|e| e.to_string())
    }
}

/// `path` with `.` / `..` folded away (no disk access).
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

/// Relative path from folder `from` to `to`, with `/` separators.
fn relative(from: &Path, to: &Path) -> Option<String> {
    let (a, b): (Vec<_>, Vec<_>) = (from.components().collect(), to.components().collect());
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    if common == 0 {
        return None; // different drives
    }
    let mut parts: Vec<String> = vec!["..".into(); a.len() - common];
    parts.extend(b[common..].iter().map(|c| c.as_os_str().to_string_lossy().into_owned()));
    Some(parts.join("/"))
}

/// Rewrite relative `![alt](path)` links in a note moving from folder `from`
/// to folder `to`, so they still point at the same image files. Links to
/// files that don't exist, URLs and absolute paths are left alone.
pub(crate) fn relink_images(content: &str, from: &Path, to: &Path) -> String {
    if from == to || !content.contains("![") {
        return content.to_string();
    }
    let mut out = String::with_capacity(content.len());
    let mut rest = content;
    while let Some(i) = rest.find("![") {
        // The alt text ends at the first `]` on the same line, and the link
        // only counts when `(` comes right after it; otherwise this `![` is
        // just text and the search moves on.
        let alt_end = rest[i + 2..].find(|c: char| c == ']' || c == '\n').map(|j| i + 2 + j);
        let close = match alt_end {
            Some(k) if rest[k..].starts_with("](") => k + 2,
            _ => {
                out.push_str(&rest[..i + 2]);
                rest = &rest[i + 2..];
                continue;
            }
        };
        let Some(end) = rest[close..].find(|c: char| c == ')' || c == '\n').map(|j| close + j) else { break };
        if rest.as_bytes()[end] != b')' {
            out.push_str(&rest[..close]);
            rest = &rest[close..];
            continue;
        }
        let url = &rest[close..end];
        out.push_str(&rest[..close]);
        let u = url.trim();
        let plain = !u.is_empty() && !u.contains(':') && !u.starts_with('/') && !u.starts_with('\\') && !u.contains(' ');
        let target = normalize(&from.join(u));
        match (plain && target.exists()).then(|| relative(to, &target)).flatten() {
            Some(rel) => out.push_str(&rel),
            None => out.push_str(url),
        }
        out.push(')');
        rest = &rest[end + 1..];
    }
    out.push_str(rest);
    out
}

/// Absolute folder of a note (for resolving its relative image links).
/// Also lets the webview load images from that folder's assets/.
#[tauri::command]
pub fn note_dir(app: AppHandle, name: String) -> Result<String, String> {
    let path = note_path(&app, &name)?;
    let dir = path.parent().ok_or("No folder")?.to_path_buf();
    crate::images::allow_assets_near(&app, &dir);
    Ok(dir.to_string_lossy().into_owned())
}

/// Delete = move the note into trash/notes/ (restorable), not a hard remove.
/// The file is stored as `<YYYY-MM-DD HH.MM.SS>__<name>.md` so the original
/// name can be recovered and same-second deletes don't collide. Returns the
/// trash file stem (empty if the note didn't exist) so callers can undo exactly.
#[tauri::command]
pub fn delete_note(app: AppHandle, name: String) -> Result<String, String> {
    let clean = clean_id(&name)?;
    if clean == SCRATCH {
        return Err("The scratch note cannot be deleted".into());
    }
    let path = note_path_exact(&app, &name)?;
    if !path.exists() {
        return Ok(String::new());
    }
    // Remember where it lived (its id), so a restore puts it back there.
    let id = id_of(&app, &path)?.unwrap_or(clean);
    let trash = trash_dir(&app)?;
    let stem = crate::trash::free_stem(&trash, &trash_base(&id), ".md");
    move_path(&path, &trash.join(format!("{stem}.md")))?;
    Ok(stem)
}

/// Pick a free name by appending " 2", " 3", … to `base` when taken.
fn unique_name(base: &str, exists: impl Fn(&str) -> bool) -> String {
    if !exists(base) {
        return base.to_string();
    }
    let mut n = 2;
    loop {
        let cand = format!("{base} {n}");
        if !exists(&cand) {
            return cand;
        }
        n += 1;
    }
}

/// Copy a note's content into a uniquified "<name> copy" next to it and
/// return the new id.
#[tauri::command]
pub fn duplicate_note(app: AppHandle, name: String) -> Result<String, String> {
    let src = note_path_exact(&app, &name)?;
    if !src.exists() {
        return Err("Note does not exist".into());
    }
    let content = fs::read_to_string(&src).map_err(|e| e.to_string())?;
    let id = id_of(&app, &src)?.unwrap_or(clean_id(&name)?);
    let dir = src.parent().ok_or("No folder")?.to_path_buf();
    let base = format!("{} copy", label_of(&id));
    let target = unique_name(&base, |cand| dir.join(format!("{cand}.md")).exists());
    write_atomic(&dir.join(format!("{target}.md")), &content)?;
    Ok(sibling_id(&id, &target))
}

/// Open the OS file manager with the note's `.md` file selected.
#[tauri::command]
pub fn reveal_note(app: AppHandle, name: String) -> Result<(), String> {
    let path = note_path(&app, &name)?;
    if !path.exists() {
        return Err("Note does not exist".into());
    }
    reveal_path(&path)
}

/// Open the OS file manager with `path` selected (Linux: its folder). Only
/// spawns; Windows `explorer /select,` exits non-zero even on success.
pub(crate) fn reveal_path(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    std::process::Command::new("explorer")
        .arg(format!("/select,{}", path.display()))
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .args(["-R".as_ref(), path.as_os_str()])
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    {
        let dir = path.parent().ok_or("No parent directory")?;
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Trash file names can't hold `/`, so a note id's separators are stored as
/// `∕` (U+2215 DIVISION SLASH): `@Web∕docs∕spec`.
const ID_SEP: char = '\u{2215}';
pub(crate) fn encode_trash_id(id: &str) -> String {
    id.replace('/', &ID_SEP.to_string())
}

/// Longest trash id `clean_trash_id` accepts (bytes). File systems allow
/// about 255 per name; this leaves room for `.md` and a `-2` on a clash.
const TRASH_ID_MAX: usize = 240;
/// Longest encoded id kept in a trash name: the stamp (`YYYY-MM-DD HH.MM.SS`)
/// and `__` take 21 bytes, a clash suffix a few more.
const TRASH_BASE_MAX: usize = TRASH_ID_MAX - 30;

/// The part of a trash name after the stamp: the encoded id, so a restore
/// goes back to the same place, or just the last segment when the whole id
/// would be too long for a file name (that one restores as a loose item).
pub(crate) fn trash_base(id: &str) -> String {
    let enc = encode_trash_id(id);
    if enc.len() <= TRASH_BASE_MAX {
        enc
    } else {
        label_of(id).to_string()
    }
}

/// Whether `a` and `b` are the same file on disk (a case-only rename on
/// Windows/macOS), not two files whose names differ only in case (Linux).
fn same_file(a: &Path, b: &Path) -> bool {
    b.exists() && matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(x), Ok(y)) if x == y)
}

/// The original note id encoded in a trash file stem (`<stamp>__<id>`).
pub(crate) fn original_from_trash(stem: &str) -> String {
    let rest = match stem.split_once("__") {
        Some((_, rest)) => rest,
        None => stem,
    };
    rest.replace(ID_SEP, "/")
}

/// List trashed notes, newest first. `name` is the trash file stem (used for
/// restore); `title` is the original note name shown to the user.
#[tauri::command]
pub fn list_trash(app: AppHandle) -> Result<Vec<NoteMeta>, String> {
    let dir = trash_dir(&app)?;
    let mut out = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("md") {
            continue;
        }
        let stem = match path.file_stem().and_then(|s| s.to_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        out.push(NoteMeta {
            title: label_of(&original_from_trash(&stem)).to_string(),
            preview: String::new(),
            modified: modified_secs(&path),
            project: String::new(),
            path: String::new(),
            name: stem,
        });
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified));
    Ok(out)
}

/// Restore a trashed note (identified by its trash file stem) back into notes/,
/// uniquifying the name if one already exists. Returns the restored note name.
#[tauri::command]
pub fn restore_note(app: AppHandle, name: String) -> Result<String, String> {
    let stem = clean_trash_id(&name)?;
    let src = trash_dir(&app)?.join(format!("{stem}.md"));
    if !src.exists() {
        return Err("Trashed note not found".into());
    }
    // Back where it lived; a note whose project is gone comes back loose.
    let original = clean_id(&original_from_trash(&stem)).unwrap_or_else(|_| "Restored note".into());
    let original = match note_path_exact(&app, &original) {
        Ok(_) => original,
        Err(_) => clean_name(label_of(&original)).unwrap_or_else(|_| "Restored note".into()),
    };
    let label = label_of(&original).to_string();
    let mut target = original.clone();
    let mut n = 1;
    while note_path_exact(&app, &target)?.exists() {
        target = sibling_id(&original, &format!("{label}-{n}"));
        n += 1;
    }
    let dest = note_path_exact(&app, &target)?;
    if let Some(dir) = dest.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    move_path(&src, &dest)?;
    Ok(target)
}

/// Pull out `#tag` tokens: a `#` at a word boundary, followed by a letter and
/// then word chars / hyphens. Headings (`# `, `## `) don't match because the
/// `#` there is followed by a space or another `#`. Returns lowercased tags.
pub(crate) fn extract_tags(content: &str) -> Vec<String> {
    let chars: Vec<char> = content.chars().collect();
    let mut tags = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '#' {
            let prev_ok = i == 0 || {
                let p = chars[i - 1];
                p.is_whitespace() || p == '(' || p == '['
            };
            if prev_ok && i + 1 < chars.len() && chars[i + 1].is_alphabetic() {
                let mut j = i + 1;
                while j < chars.len()
                    && (chars[j].is_alphanumeric() || chars[j] == '-' || chars[j] == '_')
                {
                    j += 1;
                }
                tags.push(chars[i + 1..j].iter().collect::<String>().to_lowercase());
                i = j;
                continue;
            }
        }
        i += 1;
    }
    tags
}

/// Scan every note for `#tags` and return tag → note names, busiest tag first.
#[tauri::command]
pub fn scan_tags(app: AppHandle) -> Result<Vec<TagCount>, String> {
    use std::collections::{BTreeMap, HashSet};
    let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for n in all_notes(&app)? {
        let content = fs::read_to_string(&n.path).unwrap_or_default();
        let mut seen = HashSet::new();
        for tag in extract_tags(&content) {
            if seen.insert(tag.clone()) {
                map.entry(tag).or_default().push(n.id.clone());
            }
        }
    }
    let mut out: Vec<TagCount> = map
        .into_iter()
        .map(|(tag, notes)| TagCount { tag, notes })
        .collect();
    out.sort_by(|a, b| b.notes.len().cmp(&a.notes.len()).then(a.tag.cmp(&b.tag)));
    Ok(out)
}

/// Rename a note in place: `to` is the new name (not a path). Returns the
/// note's new id. `[[links]]` to it (by name, by path, or by id) follow.
#[tauri::command]
pub fn rename_note(app: AppHandle, from: String, to: String) -> Result<String, String> {
    if clean_id(&from)? == SCRATCH {
        return Err("The scratch note cannot be renamed".into());
    }
    let to_clean = clean_name(label_of(to.trim()))?;
    let from_path = note_path_exact(&app, &from)?;
    if !from_path.exists() {
        return Err("Note does not exist".into());
    }
    let from_id = id_of(&app, &from_path)?.unwrap_or(clean_id(&from)?);
    let to_path = from_path.parent().ok_or("No folder")?.join(format!("{to_clean}.md"));
    if to_clean == SCRATCH || (to_path.exists() && !same_file(&from_path, &to_path)) {
        return Err("A note with that name already exists".into());
    }
    fs::rename(&from_path, &to_path).map_err(|e| e.to_string())?;
    let to_id = sibling_id(&from_id, &to_clean);
    // Links that pointed at it (by id, path or name, read from where each
    // link is written) follow, in one pass.
    crate::links::retarget(&app, &[(from_id, to_id.clone())])?;
    Ok(to_id)
}

/// Simple case-insensitive full-text scan. No index — fine for thousands of
/// notes and keeps the scratchpad dependency-free.
#[tauri::command]
pub fn search_notes(app: AppHandle, query: String) -> Result<Vec<SearchHit>, String> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let mut hits = Vec::new();
    for n in all_notes(&app)? {
        let content = fs::read_to_string(&n.path).unwrap_or_default();
        let title = title_from(&content, n.label());
        for (i, line) in content.lines().enumerate() {
            if line.to_lowercase().contains(&needle) {
                hits.push(SearchHit {
                    name: n.id.clone(),
                    title: title.clone(),
                    line: i + 1,
                    snippet: line.trim().chars().take(160).collect(),
                });
                if hits.len() >= 200 {
                    return Ok(hits);
                }
            }
        }
    }
    Ok(hits)
}

/// "File & clear": persist `content` as a new note named after its first line
/// (or a timestamp), guaranteeing a unique name. Returns the created name so
/// the frontend can offer undo.
#[tauri::command]
pub fn file_text(app: AppHandle, content: String) -> Result<String, String> {
    let base = slug_from(&content);
    let dir = notes_dir(&app)?;
    let mut name = base.clone();
    let mut n = 1;
    while dir.join(format!("{name}.md")).exists() {
        name = format!("{base}-{n}");
        n += 1;
    }
    write_atomic(&dir.join(format!("{name}.md")), &content)?;
    Ok(name)
}

/// Drop a project folder under notes/ once its last note has left it.
pub(crate) fn remove_if_empty(notes: &Path, dir: Option<&Path>) {
    if let Some(dir) = dir {
        if dir != notes && dir.starts_with(notes) {
            let _ = fs::remove_dir(dir); // fails (and is ignored) if not empty
        }
    }
}

fn slug_from(content: &str) -> String {
    let first = content
        .lines()
        .map(|l| l.trim_start_matches('#').trim_start_matches("- ").trim())
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let slug: String = first
        .to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { '-' })
        .collect();
    let slug = slug.trim_matches('-').to_string();
    let slug: String = slug.split('-').filter(|s| !s.is_empty()).collect::<Vec<_>>().join("-");
    if slug.is_empty() {
        chrono::Local::now().format("%Y-%m-%d-%H%M").to_string()
    } else {
        slug.chars().take(60).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_and_separators() {
        assert!(clean_name("../x").is_err());
        assert!(clean_name("a/b").is_err());
        assert!(clean_name("a\\b").is_err());
        assert!(clean_name("").is_err());
        assert!(clean_name("  ").is_err());
    }

    #[test]
    fn accepts_and_strips_md() {
        assert_eq!(clean_name("notes.md").unwrap(), "notes");
        assert_eq!(clean_name("  hello ").unwrap(), "hello");
    }

    #[test]
    fn title_prefers_first_nonempty_line() {
        assert_eq!(title_from("\n\n# Hello\nbody", "x"), "Hello");
        assert_eq!(title_from("- a task", "x"), "a task");
        assert_eq!(title_from("   ", "fallback"), "fallback");
    }

    #[test]
    fn slug_is_filename_safe() {
        assert_eq!(slug_from("# Meeting Notes!"), "meeting-notes");
        assert_eq!(slug_from("Hello, world"), "hello-world");
        assert!(!slug_from("   ").contains(' '));
    }

    #[test]
    fn extracts_inline_tags_not_headings() {
        let got = extract_tags("# Heading\n## Sub\nsome #Work and #idea-2 here\nno#tag inline");
        assert_eq!(got, vec!["work", "idea-2"]);
    }

    #[test]
    fn extracts_tag_after_bracket() {
        assert_eq!(extract_tags("(#a) [#b]"), vec!["a", "b"]);
        assert!(extract_tags("#1 #-x").is_empty()); // must start with a letter
    }

    #[test]
    fn unique_name_appends_counter() {
        use std::collections::HashSet;
        let taken: HashSet<&str> = ["foo copy", "foo copy 2"].into_iter().collect();
        assert_eq!(unique_name("foo copy", |c| taken.contains(c)), "foo copy 3");
        assert_eq!(unique_name("bar copy", |c| taken.contains(c)), "bar copy");
    }

    #[test]
    fn original_name_survives_trash_roundtrip() {
        assert_eq!(original_from_trash("1700000000__foo"), "foo");
        assert_eq!(original_from_trash("1700000000-1__foo"), "foo");
        assert_eq!(original_from_trash("1700000000__a__b"), "a__b");
        assert_eq!(original_from_trash("weird"), "weird");
        let id = "@Web/docs/spec";
        assert_eq!(original_from_trash(&format!("2026-11-16 10.00.00__{}", encode_trash_id(id))), id);
    }

    #[test]
    fn relinks_images_for_the_new_folder() {
        let dir = std::env::temp_dir().join(format!("dotmd-relink-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("assets")).unwrap();
        fs::create_dir_all(dir.join("notes/Web/docs")).unwrap();
        fs::write(dir.join("assets/a.png"), b"x").unwrap();
        let text = "hi ![](../assets/a.png) and ![x](https://e.com/b.png) ![](../assets/missing.png)";
        let out = relink_images(text, &dir.join("notes"), &dir.join("notes/Web/docs"));
        assert_eq!(out, "hi ![](../../../assets/a.png) and ![x](https://e.com/b.png) ![](../assets/missing.png)");
        let back = relink_images(&out, &dir.join("notes/Web/docs"), &dir.join("notes"));
        assert_eq!(back, text);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reserved_folder_names() {
        assert!(check_folder_name("assets").is_err());
        assert!(check_folder_name("Assets").is_err());
        assert!(check_folder_name("node_modules").is_err());
        assert_eq!(check_folder_name("docs").unwrap(), "docs");
    }

    #[test]
    fn ids_validate_segments() {
        assert_eq!(clean_id("@Web/docs/spec.md").unwrap(), "@Web/docs/spec");
        assert_eq!(clean_id("Plan").unwrap(), "Plan");
        assert!(clean_id("@Web").is_err());
        assert!(clean_id("a/../b").is_err());
        assert!(clean_id("a//b").is_err());
        assert!(clean_id("a\\b").is_err());
        assert_eq!(sibling_id("@Web/docs/spec", "plan"), "@Web/docs/plan");
        assert_eq!(sibling_id("Plan", "Idea"), "Idea");
    }
}
