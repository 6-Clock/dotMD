//! Filesystem watcher: keep the UI in sync when notes change on disk from
//! outside the app (deleting a `.md` in Explorer, editing it in another
//! editor, an AI tool writing into a project folder).
//!
//! The app's own writes land here too, but they're harmless: refreshes are
//! idempotent, the frontend coalesces bursts, and config writes
//! (`settings.json`, `theme.css`) plus atomic-write temp files (`*.md.tmp`) are
//! filtered out so routine saves don't trigger a storm.
//!
//! Projects linked to folders outside the data dir are watched too
//! (`watch_projects`, re-run whenever the set of linked folders changes).

use std::path::{Path, PathBuf};
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex, OnceLock};

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter};

use crate::storage;

/// Emitted when any note `.md` is created/changed/removed.
const NOTES_EVENT: &str = "notes-changed";
/// Emitted when a project file (projects/*.md) changes.
const PROJECTS_EVENT: &str = "projects-changed";
/// Emitted when todo.md or a project's TASKS.md changes on disk.
const TODO_EVENT: &str = "todo-changed";
/// Emitted when anything under trash/ changes (deletes, restores, emptying).
const TRASH_EVENT: &str = "trash-changed";

/// Emitted when a picture in a project's gallery/ changes.
const GALLERY_EVENT: &str = "gallery-changed";

/// Folders never reported (VCS, dependencies, build output).
const NOISE: &[&str] = &[".git", "node_modules", "target", "dist", "build", ".next", "__pycache__"];

struct Live {
    watcher: RecommendedWatcher,
    /// Linked project folders currently watched (shared with the event thread).
    linked: Arc<Mutex<Vec<PathBuf>>>,
}

static LIVE: OnceLock<Mutex<Live>> = OnceLock::new();

/// Start watching the data folder. Failures are logged, not fatal — the app
/// still works, it just won't auto-refresh on external changes.
pub fn start(app: &AppHandle) {
    if let Err(e) = try_start(app) {
        eprintln!("file watcher failed to start: {e}");
    }
    watch_projects(app);
}

fn try_start(app: &AppHandle) -> Result<(), String> {
    let notes_dir = storage::notes_dir(app)?;
    let projects_dir = crate::projects::projects_dir(app)?;
    let data_dir = storage::data_dir(app)?;
    let trash_dir = data_dir.join(crate::trash::ROOT);
    std::fs::create_dir_all(&trash_dir).map_err(|e| e.to_string())?;

    let (tx, rx) = channel();
    let mut watcher = notify::recommended_watcher(move |res| {
        let _ = tx.send(res);
    })
    .map_err(|e| e.to_string())?;

    // notes/ recursively (incl. project folders kept in dotMD); the data dir
    // non-recursively for todo.md.
    watcher.watch(&notes_dir, RecursiveMode::Recursive).map_err(|e| e.to_string())?;
    watcher.watch(&projects_dir, RecursiveMode::Recursive).map_err(|e| e.to_string())?;
    watcher.watch(&data_dir, RecursiveMode::NonRecursive).map_err(|e| e.to_string())?;
    watcher.watch(&trash_dir, RecursiveMode::Recursive).map_err(|e| e.to_string())?;

    let linked = Arc::new(Mutex::new(Vec::<PathBuf>::new()));
    let seen = linked.clone();
    let handle = app.clone();
    std::thread::spawn(move || {
        for res in rx {
            let event = match res {
                Ok(e) => e,
                Err(_) => continue,
            };
            if !matches!(event.kind, EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)) {
                continue;
            }
            let linked = seen.lock().map(|l| l.clone()).unwrap_or_default();

            let mut notes = false;
            let mut todo = false;
            let mut projects = false;
            let mut trash = false;
            let mut gallery = false;
            for path in &event.paths {
                // Anything in trash/ (notes, images, project folders, tasks.md).
                if path.starts_with(&trash_dir) {
                    trash = !path.to_string_lossy().ends_with(".tmp") || trash;
                    continue;
                }
                let roots = [notes_dir.as_path(), projects_dir.as_path(), data_dir.as_path()];
                if is_noise(path, roots.into_iter().chain(linked.iter().map(|d| d.as_path()))) {
                    continue;
                }
                let in_notes = path.starts_with(&notes_dir) || linked.iter().any(|d| path.starts_with(d));
                if in_notes
                    && path.parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()) == Some(crate::gallery::DIR)
                {
                    gallery = true;
                    continue;
                }
                match path.file_name().and_then(|n| n.to_str()) {
                    Some("todo.md") if path.parent() == Some(data_dir.as_path()) => todo = true,
                    // A project's task list.
                    Some(storage::TASKS_FILE) if in_notes => todo = true,
                    // App-written config: ignore so routine saves don't refresh.
                    Some("settings.json") | Some("theme.css") => {}
                    _ => {
                        // Only real notes; `*.md.tmp` has extension "tmp".
                        if path.extension().and_then(|e| e.to_str()) == Some("md") {
                            if path.starts_with(&projects_dir) {
                                projects = true;
                            } else if in_notes {
                                notes = true;
                            }
                        } else if in_notes && path.extension().is_none() {
                            // A folder created / removed / renamed in a project.
                            notes = true;
                        }
                    }
                }
            }

            // Emit per category; the frontend debounces bursts into one refresh.
            if notes {
                let _ = handle.emit(NOTES_EVENT, ());
            }
            if todo {
                let _ = handle.emit(TODO_EVENT, ());
            }
            if projects {
                let _ = handle.emit(PROJECTS_EVENT, ());
            }
            if trash {
                let _ = handle.emit(TRASH_EVENT, ());
            }
            if gallery {
                let _ = handle.emit(GALLERY_EVENT, ());
            }
        }
    });

    let _ = LIVE.set(Mutex::new(Live { watcher, linked }));
    Ok(())
}

/// A path inside a noise folder (.git, node_modules, build…). Only the part
/// below the watched root counts, so a root that itself lives under e.g.
/// `D:\build\` still reports its events.
fn is_noise<'a>(path: &Path, roots: impl Iterator<Item = &'a Path>) -> bool {
    let below = roots
        .filter(|r| path.starts_with(r))
        .max_by_key(|r| r.components().count())
        .and_then(|r| path.strip_prefix(r).ok())
        .unwrap_or(path);
    below.components().any(|c| NOISE.iter().any(|n| c.as_os_str() == *n))
}

/// Watch every project folder outside the data dir (and stop watching ones
/// no project uses any more).
pub fn watch_projects(app: &AppHandle) {
    let Some(live) = LIVE.get() else { return };
    let Ok(data) = storage::data_dir(app) else { return };
    let wanted: Vec<PathBuf> = crate::projects::dirs(app)
        .unwrap_or_default()
        .into_iter()
        .filter(|d| d.external && !d.dir.starts_with(&data) && d.dir.is_dir())
        .map(|d| d.dir)
        .collect();
    let Ok(mut guard) = live.lock() else { return };
    let live = &mut *guard;
    let current = live.linked.lock().map(|l| l.clone()).unwrap_or_default();
    for old in current.iter().filter(|d| !wanted.contains(d)) {
        let _ = live.watcher.unwatch(old);
    }
    let mut now = Vec::new();
    for dir in &wanted {
        if current.contains(dir) || live.watcher.watch(dir, RecursiveMode::Recursive).is_ok() {
            now.push(dir.clone());
        }
    }
    if let Ok(mut l) = live.linked.lock() {
        *l = now;
    };
}
