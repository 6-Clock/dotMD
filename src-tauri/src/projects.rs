//! Projects: a to-do subject promoted with a page. One readable Markdown file
//! per project in `projects/`, a small front-matter block the app owns, and a
//! body the app never touches:
//!
//! ```md
//! ---
//! name: "CMPT 361: Graphics"
//! logo: ../assets/cmpt361.png
//! created: 2026-11-03
//! goal: Final demo, Dec 5
//! description: Ray tracer + report
//! notes:
//!   - "[[Ray tracer notes]]"
//! ---
//!
//! Anything you write here is yours.
//! ```
//!
//! The project's tasks are the to-dos whose subject equals `name` (todo.md);
//! progress is computed from them, never stored. Files are named by a slug of
//! the name (subjects may hold `:` or `/`), so lookups always go by `name`.
//! Delete moves the file to `trash/projects/<stamp>__<slug>/project.md`, with
//! the project's tasks (and colour) beside it in `tasks.md`, so a restore
//! from Storage → Trash brings everything back (see `trash`).
//!
//! **Project directories.** A project *is* a folder of Markdown files: its
//! own one in dotMD's data (`notes/<file stem>/`), or any folder on disk it
//! is linked to (`folder:` in the front matter, e.g. a code repo). The notes
//! are simply the `.md` files in it, at any depth (see `storage::all_notes`;
//! notes are addressed by path, `@<stem>/docs/spec`). Its tasks live in that
//! folder's `TASKS.md` (see `todo`). A terminal or an AI tool opened there
//! sees exactly the project. Older builds listed linked notes in `notes:`;
//! `sync_folders` moves those notes into the folder once and drops the list.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::storage;
use crate::todo::Todo;

#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
pub struct Project {
    pub name: String,
    #[serde(default)]
    pub logo: String, // ../assets/<file>, or ""
    #[serde(default)]
    pub created: String, // YYYY-MM-DD
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub description: String,
    /// Older builds' linked notes (`notes:`); read once for the migration
    /// into the project's folder, never written again.
    #[serde(default)]
    pub notes: Vec<String>,
    /// A folder on disk this project is linked to; "" = its own folder in
    /// dotMD's data (notes/<stem>/).
    #[serde(default)]
    pub folder: String,
    /// File mtime (unix secs). Read-only: filled on list, never written.
    #[serde(default)]
    pub modified: u64,
    /// Read-only, filled on list: the file stem (note ids are `@<stem>/…`)
    /// and the absolute directory.
    #[serde(default)]
    pub stem: String,
    #[serde(default)]
    pub dir: String,
}

pub(crate) fn projects_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = storage::data_dir(app)?.join("projects");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn trash_dir(app: &AppHandle) -> Result<PathBuf, String> {
    crate::trash::projects_dir(app)
}

// Front matter -----------------------------------------------------------

/// Plain YAML scalars when safe, JSON-quoted (a valid YAML string) otherwise.
/// Line breaks (multi-line descriptions) survive as `\n` inside the quotes.
fn scalar(v: &str) -> String {
    let v = v.replace("\r\n", "\n").replace('\r', "\n");
    let risky = v.is_empty()
        || v.contains('\n')
        || v.contains(": ")
        || v.contains(" #")
        || v.ends_with(':')
        || v.starts_with(|c: char| c.is_whitespace() || "\"'[]{}>|*&!%@`#,?-".contains(c))
        || v.ends_with(char::is_whitespace);
    if risky {
        serde_json::to_string(&v).unwrap_or_default()
    } else {
        v
    }
}

fn unquote(v: &str) -> String {
    let v = v.trim();
    if v.starts_with('"') {
        if let Ok(s) = serde_json::from_str::<String>(v) {
            return s;
        }
    }
    if v.len() >= 2 && v.starts_with('\'') && v.ends_with('\'') {
        return v[1..v.len() - 1].replace("''", "'");
    }
    v.to_string()
}

/// `[[name]]` / `[[name|label]]` → name; anything else as-is.
fn link_target(v: &str) -> String {
    let v = v.trim();
    if let Some(inner) = v.strip_prefix("[[").and_then(|s| s.strip_suffix("]]")) {
        return inner.split('|').next().unwrap_or("").trim().to_string();
    }
    v.to_string()
}

/// Split a file into (front-matter lines, body). No front matter → ("", all).
fn split_front(content: &str) -> (Option<&str>, &str) {
    let rest = match content.strip_prefix("---\n").or_else(|| content.strip_prefix("---\r\n")) {
        Some(r) => r,
        None => return (None, content),
    };
    let mut at = 0;
    for line in rest.split_inclusive('\n') {
        if line.trim_end() == "---" {
            let body = &rest[at + line.len()..];
            return (Some(&rest[..at]), body);
        }
        at += line.len();
    }
    (None, content)
}

pub(crate) fn parse(content: &str, fallback_name: &str) -> (Project, String) {
    let (front, body) = split_front(content);
    let mut p = Project::default();
    let mut in_notes = false;
    for line in front.unwrap_or("").lines() {
        if in_notes {
            if let Some(item) = line.trim_start().strip_prefix("- ") {
                let name = link_target(&unquote(item));
                if !name.is_empty() {
                    p.notes.push(name);
                }
                continue;
            }
            if line.starts_with(char::is_whitespace) || line.trim().is_empty() {
                continue;
            }
            in_notes = false;
        }
        let Some((key, value)) = line.split_once(':') else { continue };
        let value = unquote(value);
        match key.trim() {
            "name" => p.name = value,
            "logo" => p.logo = value,
            "created" => p.created = value,
            "goal" => p.goal = value,
            "description" => p.description = value,
            "folder" => p.folder = value,
            "notes" => in_notes = true,
            _ => {}
        }
    }
    if p.name.trim().is_empty() {
        p.name = fallback_name.to_string();
    }
    (p, body.to_string())
}

pub(crate) fn render(p: &Project, body: &str) -> String {
    let mut out = String::from("---\n");
    out.push_str(&format!("name: {}\n", scalar(&p.name)));
    for (key, value) in [
        ("logo", &p.logo),
        ("created", &p.created),
        ("goal", &p.goal),
        ("description", &p.description),
        ("folder", &p.folder),
    ] {
        if !value.trim().is_empty() {
            out.push_str(&format!("{key}: {}\n", scalar(value)));
        }
    }
    out.push_str("---\n");
    if body.trim().is_empty() {
        out.push_str(&format!("\n# {}\n", p.name));
    } else {
        out.push_str(body);
    }
    out
}

/// File stem for a project name: separators and reserved characters become
/// `-`, so "CMPT/361: Graphics" → "CMPT-361- Graphics".
pub(crate) fn slug(name: &str) -> String {
    let s: String = name
        .trim()
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '-' } else { c })
        .collect();
    let s = s.replace("..", "-");
    let s = s.trim_matches(|c: char| c == '.' || c.is_whitespace()).to_string();
    let s: String = s.chars().take(100).collect();
    if s.is_empty() { "project".into() } else { s }
}

// Files ------------------------------------------------------------------

fn md_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("md"))
        .collect()
}

/// Every live project with its path and body.
fn all(app: &AppHandle) -> Result<Vec<(PathBuf, Project, String)>, String> {
    let mut out = Vec::new();
    for path in md_files(&projects_dir(app)?) {
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string();
        let Ok(content) = fs::read_to_string(&path) else { continue };
        let (mut p, body) = parse(&content, &stem);
        p.modified = storage::modified_secs(&path);
        p.dir = dir_for(app, &path, &p)?.to_string_lossy().into_owned();
        p.stem = stem;
        out.push((path, p, body));
    }
    Ok(out)
}

fn find(app: &AppHandle, name: &str) -> Result<Option<(PathBuf, Project, String)>, String> {
    Ok(all(app)?.into_iter().find(|(_, p, _)| p.name == name))
}

fn free_path(dir: &Path, name: &str) -> PathBuf {
    let base = slug(name);
    let mut path = dir.join(format!("{base}.md"));
    let mut n = 2;
    while path.exists() {
        path = dir.join(format!("{base} {n}.md"));
        n += 1;
    }
    path
}

/// Every project page: projects/*.md and the deleted ones
/// (trash/projects/<folder>/project.md) — for link rewrites and image scans.
pub(crate) fn project_files(app: &AppHandle) -> Vec<PathBuf> {
    let Ok(dir) = projects_dir(app) else { return Vec::new() };
    let mut files = md_files(&dir);
    if let Ok(trash) = trash_dir(app) {
        if let Ok(entries) = fs::read_dir(&trash) {
            files.extend(entries.flatten().map(|e| e.path().join("project.md")).filter(|p| p.is_file()));
        }
    }
    files
}

// Project directories ----------------------------------------------------

/// A project's directory: the linked folder, or notes/<file stem>/.
fn dir_for(app: &AppHandle, file: &Path, p: &Project) -> Result<PathBuf, String> {
    if !p.folder.trim().is_empty() {
        return Ok(PathBuf::from(p.folder.trim()));
    }
    Ok(storage::notes_dir(app)?.join(file.file_stem().and_then(|s| s.to_str()).unwrap_or("project")))
}

pub(crate) struct ProjectDir {
    pub name: String,
    pub stem: String,
    pub dir: PathBuf,
    /// Linked to a folder outside dotMD's data.
    pub external: bool,
}

/// Every live project's directory (the folder may not exist yet).
pub(crate) fn dirs(app: &AppHandle) -> Result<Vec<ProjectDir>, String> {
    let mut out: Vec<ProjectDir> = all(app)?
        .into_iter()
        .map(|(_, p, _)| ProjectDir {
            external: !p.folder.trim().is_empty(),
            dir: PathBuf::from(&p.dir),
            stem: p.stem,
            name: p.name,
        })
        .collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out.dedup_by(|a, b| a.name == b.name);
    Ok(out)
}

/// The directory of the project whose file stem is `stem`.
pub(crate) fn dir_by_stem(app: &AppHandle, stem: &str) -> Result<Option<PathBuf>, String> {
    Ok(dirs(app)?.into_iter().find(|d| d.stem == stem).map(|d| d.dir))
}

/// A free path for `file` in `dir`: "name.md", then "name (2).md"…
fn free_file(dir: &Path, file: &std::ffi::OsStr) -> PathBuf {
    let p = dir.join(file);
    if !p.exists() {
        return p;
    }
    let path = Path::new(file);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
    let ext = path.extension().and_then(|e| e.to_str()).map(|e| format!(".{e}")).unwrap_or_default();
    let mut n = 2;
    loop {
        let p = dir.join(format!("{stem} ({n}){ext}"));
        if !p.exists() {
            return p;
        }
        n += 1;
    }
}

/// Move everything under `src` into `dst` (same layout; a clash gets " (2)"),
/// then remove the emptied folders. Tries one rename of the whole folder first.
fn move_tree(src: &Path, dst: &Path) -> Result<(), String> {
    if !src.is_dir() || src == dst {
        return Ok(());
    }
    if !dst.exists() {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        if fs::rename(src, dst).is_ok() {
            return Ok(());
        }
    }
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        if path.is_dir() {
            move_tree(&path, &dst.join(&name))?;
        } else {
            // move_path = rename, else copy + remove (another drive).
            storage::move_path(&path, &free_file(dst, &name))?;
        }
    }
    let _ = fs::remove_dir(src); // fails (and is ignored) if something stayed
    Ok(())
}

/// One-time migration from older builds: notes listed in a project's
/// `notes:` that still sit loose in notes/ move into its folder, and the list
/// is dropped from the file. Returns whether anything changed.
pub(crate) fn sync_folders(app: &AppHandle) -> Result<bool, String> {
    let notes = storage::notes_dir(app)?;
    let mut changed = false;
    for (path, p, body) in all(app)? {
        if p.notes.is_empty() {
            continue;
        }
        let dir = PathBuf::from(&p.dir);
        for name in &p.notes {
            let file = notes.join(format!("{name}.md"));
            if file.is_file() && !dir.join(format!("{name}.md")).exists() {
                fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                fs::rename(&file, dir.join(format!("{name}.md"))).map_err(|e| e.to_string())?;
            }
        }
        storage::write_atomic(&path, &render(&Project { notes: Vec::new(), ..p }, &body))?;
        changed = true;
    }
    Ok(changed)
}

/// The project's directory (created if needed): where "Open terminal" starts.
#[tauri::command]
pub fn project_folder(app: AppHandle, name: String) -> Result<String, String> {
    let Some((_, p, _)) = find(&app, &name)? else {
        return Err("Project not found".into());
    };
    let dir = PathBuf::from(&p.dir);
    if !p.folder.is_empty() && !dir.is_dir() {
        return Err(format!("The linked folder is missing: {}", dir.display()));
    }
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.display().to_string())
}

/// Open the project's folder in the OS file manager.
#[tauri::command]
pub fn open_project_folder(app: AppHandle, name: String) -> Result<(), String> {
    let dir = project_folder(app, name)?;
    #[cfg(target_os = "windows")]
    let opener = "explorer";
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(target_os = "linux")]
    let opener = "xdg-open";
    std::process::Command::new(opener).arg(&dir).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Open the system terminal (Windows Terminal or cmd; the desktop's terminal
/// on Linux) in the project's folder.
#[tauri::command]
pub fn open_project_terminal(app: AppHandle, name: String) -> Result<(), String> {
    let dir = project_folder(app, name)?;
    crate::shell::open_terminal(Path::new(&dir))
}

/// Kept for older frontends: runs the one-time `notes:` migration.
#[tauri::command]
pub fn sync_project_folders(app: AppHandle) -> Result<bool, String> {
    sync_folders(&app)
}

/// After the set of project folders changes: watch the linked ones, let the
/// webview show their images, and move tasks to the right TASKS.md.
fn folders_changed(app: &AppHandle) {
    crate::watcher::watch_projects(app);
    crate::images::allow_project_assets(app);
    if let Err(e) = crate::todo::resync(app) {
        eprintln!("task resync failed: {e}");
    }
}

/// Check a folder picked to link: it exists, isn't inside dotMD's data, and
/// no other project uses it.
fn check_link_target(app: &AppHandle, folder: &str, me: &str) -> Result<PathBuf, String> {
    let dir = PathBuf::from(folder.trim());
    if !dir.is_absolute() || !dir.is_dir() {
        return Err("Pick an existing folder".into());
    }
    let canon = |p: &Path| fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let target = canon(&dir);
    let data = canon(&storage::data_dir(app)?);
    // Inside the data folder would mix with dotMD's own files. (A folder that
    // *contains* it, like this repo in dev, is fine: the walk skips it.)
    if target.starts_with(&data) {
        return Err("That folder is inside dotMD's own data. Pick another one.".into());
    }
    for d in dirs(app)? {
        if d.name != me && canon(&d.dir) == target {
            return Err(format!("{} already uses that folder", d.name));
        }
    }
    Ok(dir)
}

// Commands ---------------------------------------------------------------

#[tauri::command]
pub fn list_projects(app: AppHandle) -> Result<Vec<Project>, String> {
    let mut list: Vec<Project> = all(&app)?.into_iter().map(|(_, p, _)| p).collect();
    list.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    list.dedup_by(|a, b| a.name == b.name);
    Ok(list)
}

/// Create a project. `folder` links it to an existing folder on disk; empty
/// = a new folder in dotMD's data.
#[tauri::command]
pub fn create_project(app: AppHandle, name: String, folder: Option<String>) -> Result<Project, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("Project name cannot be empty".into());
    }
    if let Some((_, p, _)) = find(&app, &name)? {
        return Ok(p); // already a project: just open it
    }
    let folder = match folder.filter(|f| !f.trim().is_empty()) {
        Some(f) => check_link_target(&app, &f, &name)?.to_string_lossy().into_owned(),
        None => String::new(),
    };
    let p = Project {
        name: name.clone(),
        created: chrono::Local::now().format("%Y-%m-%d").to_string(),
        folder,
        ..Default::default()
    };
    let path = free_path(&projects_dir(&app)?, &name);
    storage::write_atomic(&path, &render(&p, ""))?;
    let dir = dir_for(&app, &path, &p)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    folders_changed(&app);
    Ok(find(&app, &name)?.map(|(_, p, _)| p).unwrap_or(p))
}

/// Link a project to a folder on disk. Notes already in its dotMD folder
/// move into the linked one (a clash gets " (2)").
#[tauri::command]
pub fn link_project_folder(app: AppHandle, name: String, folder: String) -> Result<(), String> {
    let Some((path, p, body)) = find(&app, &name)? else {
        return Err("Project not found".into());
    };
    let target = check_link_target(&app, &folder, &name)?;
    if p.folder.is_empty() {
        move_tree(Path::new(&p.dir), &target)?;
    }
    let next = Project { folder: target.to_string_lossy().into_owned(), notes: Vec::new(), ..p };
    storage::write_atomic(&path, &render(&next, &body))?;
    folders_changed(&app);
    Ok(())
}

/// Stop using a linked folder: the project gets a fresh folder in dotMD's
/// data. The linked folder and its files stay as they are on disk.
#[tauri::command]
pub fn unlink_project_folder(app: AppHandle, name: String) -> Result<(), String> {
    let Some((path, p, body)) = find(&app, &name)? else {
        return Err("Project not found".into());
    };
    if p.folder.is_empty() {
        return Ok(());
    }
    let next = Project { folder: String::new(), notes: Vec::new(), ..p };
    storage::write_atomic(&path, &render(&next, &body))?;
    folders_changed(&app);
    Ok(())
}

/// Rewrite a project's front matter (the body is kept as-is). Matched by name;
/// renames go through `rename_project`, folders through the link commands.
#[tauri::command]
pub fn update_project(app: AppHandle, project: Project) -> Result<(), String> {
    let Some((path, old, body)) = find(&app, &project.name)? else {
        return Err("Project not found".into());
    };
    let next = Project { folder: old.folder, notes: Vec::new(), ..project };
    storage::write_atomic(&path, &render(&next, &body))
}

/// Rename a project (called when its subject is renamed). Renaming onto an
/// existing project merges: the target keeps its own fields, fills blanks from
/// the source, and gains the source's notes (when the source had its own
/// folder in dotMD; a linked folder is left alone); the source file goes to
/// trash. Returns the trash stem of a merged-away file ("" otherwise).
#[tauri::command]
pub fn rename_project(app: AppHandle, from: String, to: String) -> Result<String, String> {
    let to = to.trim().to_string();
    if to.is_empty() || to == from {
        return Ok(String::new());
    }
    let Some((src_path, src, src_body)) = find(&app, &from)? else {
        return Ok(String::new()); // a plain subject: nothing to do
    };
    // Its notes' ids start with `@<stem>/`; the stem may change below.
    let old_prefix = format!("@{}/", src.stem);
    let inside: Vec<String> =
        storage::all_notes(&app)?.into_iter().map(|n| n.id).filter(|id| id.starts_with(&old_prefix)).collect();
    let follow = |app: &AppHandle, new_stem: &str| -> Result<(), String> {
        let moves: Vec<(String, String)> = inside
            .iter()
            .map(|id| (id.clone(), format!("@{new_stem}/{}", &id[old_prefix.len()..])))
            .collect();
        crate::links::retarget(app, &moves)
    };
    if let Some((dst_path, mut dst, dst_body)) = find(&app, &to)? {
        for (mine, theirs) in [
            (&mut dst.logo, &src.logo),
            (&mut dst.goal, &src.goal),
            (&mut dst.description, &src.description),
            (&mut dst.created, &src.created),
        ] {
            if mine.trim().is_empty() {
                *mine = theirs.clone();
            }
        }
        storage::write_atomic(&dst_path, &render(&Project { notes: Vec::new(), ..dst.clone() }, &dst_body))?;
        if src.folder.is_empty() {
            let src_dir = PathBuf::from(&src.dir);
            let _ = fs::remove_file(src_dir.join(storage::TASKS_FILE)); // its tasks were renamed into the target
            move_tree(&src_dir, Path::new(&dst.dir))?;
        }
        // Its tasks were renamed into the target, so none go with it.
        let linked = !src.folder.is_empty();
        let stem = to_trash(&app, &src_path, &src.name, &[], "")?;
        folders_changed(&app);
        // Its own notes moved into the target (a linked folder's stay put).
        if !linked {
            follow(&app, &dst.stem)?;
        }
        return Ok(stem);
    }
    let dir = projects_dir(&app)?;
    // Keep the file name when it still fits the new slug; else move it.
    let wanted = dir.join(format!("{}.md", slug(&to)));
    let target = if wanted == src_path || !wanted.exists() { wanted } else { free_path(&dir, &to) };
    // Its own folder follows the file name (moved first, never left half done:
    // if Windows won't rename it because a terminal is open there, the files
    // move over one by one). A linked folder stays where it is.
    if src.folder.is_empty() && target != src_path {
        let new_dir = storage::notes_dir(&app)?.join(target.file_stem().and_then(|s| s.to_str()).unwrap_or("project"));
        move_tree(Path::new(&src.dir), &new_dir)?;
    }
    let renamed = Project { name: to.clone(), notes: Vec::new(), ..src };
    // A body still holding only the seeded "# Old name" follows the rename.
    let body = if src_body.trim() == format!("# {from}") { String::new() } else { src_body };
    storage::write_atomic(&target, &render(&renamed, &body))?;
    if target != src_path {
        let _ = fs::remove_file(&src_path);
    }
    folders_changed(&app);
    let new_stem = target.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string();
    follow(&app, &new_stem)?;
    Ok(String::new())
}

/// Move a project page into its own trash folder, with its tasks and colour
/// beside it. Returns the folder name (the restore id).
fn to_trash(app: &AppHandle, path: &Path, name: &str, tasks: &[Todo], colour: &str) -> Result<String, String> {
    let trash = trash_dir(app)?;
    let stem = crate::trash::free_stem(&trash, &slug(name), "");
    let folder = trash.join(&stem);
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    fs::rename(path, folder.join("project.md")).map_err(|e| e.to_string())?;
    crate::trash::write_project_tasks(&folder, name, tasks, colour)?;
    Ok(stem)
}

/// Move the project to trash/projects/<folder>/. The frontend removes the
/// tasks and passes them (and the subject colour) here, so a restore from
/// Storage → Trash brings them back. Its notes are never deleted: a folder in
/// dotMD's data stays in notes/ (its notes show as loose notes in that
/// folder, and come back into the project on restore); a linked folder is
/// left untouched. Returns the trash folder name.
#[tauri::command]
pub fn delete_project(
    app: AppHandle,
    name: String,
    tasks: Option<Vec<Todo>>,
    colour: Option<String>,
) -> Result<String, String> {
    match find(&app, &name)? {
        Some((path, p, _)) => {
            let stem = to_trash(&app, &path, &p.name, &tasks.unwrap_or_default(), &colour.unwrap_or_default())?;
            if p.folder.is_empty() {
                // Its tasks are in the trash now; the empty list file would
                // otherwise show up as a note.
                let dir = PathBuf::from(&p.dir);
                let _ = fs::remove_file(dir.join(storage::TASKS_FILE));
                storage::remove_if_empty(&storage::notes_dir(&app)?, Some(&dir));
            }
            folders_changed(&app);
            Ok(stem)
        }
        None => Ok(String::new()),
    }
}

/// What a restore hands back: the tasks that were deleted with the project
/// and its colour. Undo ignores them (it puts the tasks back in place itself);
/// Storage → Trash appends them.
#[derive(Serialize)]
pub struct RestoredProject {
    pub tasks: Vec<Todo>,
    pub colour: String,
}

#[tauri::command]
pub fn restore_project(app: AppHandle, stem: String) -> Result<RestoredProject, String> {
    if stem.is_empty() || stem.contains("..") || stem.contains('/') || stem.contains('\\') {
        return Err("Invalid trash id".into());
    }
    let folder = trash_dir(&app)?.join(&stem);
    let src = folder.join("project.md");
    if !src.is_file() {
        return Err("Trashed project not found".into());
    }
    let content = fs::read_to_string(&src).map_err(|e| e.to_string())?;
    let (p, _) = parse(&content, &storage::original_from_trash(&stem));
    if find(&app, &p.name)?.is_some() {
        return Err(format!("A project named {} already exists", p.name));
    }
    let extras = crate::trash::read_project_tasks(&folder);
    fs::rename(&src, free_path(&projects_dir(&app)?, &p.name)).map_err(|e| e.to_string())?;
    // Only tasks.md is left; the folder goes.
    fs::remove_dir_all(&folder).map_err(|e| e.to_string())?;
    folders_changed(&app);
    Ok(RestoredProject { tasks: extras.tasks, colour: extras.colour })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_front_matter_and_keeps_body() {
        let p = Project {
            name: "CMPT 361: Graphics".into(),
            logo: "../assets/x.png".into(),
            created: "2026-11-03".into(),
            goal: "Demo, Dec 5".into(),
            description: "Ray tracer\nand report".into(),
            notes: vec!["Ray tracer notes".into(), "Lecture 12".into()],
            modified: 0,
            ..Default::default()
        };
        let body = "\nMy own words — # not a key: really.\n";
        let text = render(&p, body);
        let (back, kept) = parse(&text, "fallback");
        assert_eq!(back.name, p.name);
        assert_eq!(back.logo, p.logo);
        assert_eq!(back.goal, p.goal);
        assert_eq!(back.description, p.description);
        // `notes:` is read (for the migration) but never written back.
        assert!(back.notes.is_empty());
        assert_eq!(kept, body);
    }

    #[test]
    fn hand_written_file_parses() {
        let text = "---\nname: Thesis\nnotes:\n  - [[Lit review|lit]]\n  - \"[[Draft]]\"\ngoal: 'Submit it'\n---\nbody";
        let (p, body) = parse(text, "x");
        assert_eq!(p.name, "Thesis");
        assert_eq!(p.notes, vec!["Lit review".to_string(), "Draft".to_string()]);
        assert_eq!(p.goal, "Submit it");
        assert_eq!(body, "body");
    }

    #[test]
    fn missing_front_matter_uses_file_name() {
        let (p, body) = parse("# Just notes", "My project");
        assert_eq!(p.name, "My project");
        assert_eq!(body, "# Just notes");
    }

    #[test]
    fn slug_is_file_safe() {
        assert_eq!(slug("CMPT/361: Graphics"), "CMPT-361- Graphics");
        let s = slug("../..");
        assert!(!s.contains("..") && !s.contains('/'));
        assert_eq!(slug("  "), "project");
    }

    #[test]
    fn linked_folder_round_trips_and_old_note_lists_are_dropped() {
        let p = Project {
            name: "P".into(),
            folder: "C:\\code\\web".into(),
            notes: vec!["Old".into()],
            ..Default::default()
        };
        let text = render(&p, "");
        assert!(!text.contains("[[Old]]"));
        let (back, _) = parse(&text, "x");
        assert_eq!(back.folder, "C:\\code\\web");
    }
}
