//! A project's gallery: screenshots kept in `<project dir>/gallery/`, beside
//! its notes and TASKS.md, so a linked repo carries its own pictures. The
//! folder is skipped by the notes walk (`storage::SKIP_DIRS`). Deleting moves
//! a picture to `trash/images/` as `<stamp>__@<stem>∕<file>`, so a restore
//! (`vault::restore_image`) puts it back in the same project.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};
use tauri::AppHandle;

use crate::images::{allow_dir, clean_ext, clean_stem, percent_decode, unique_file, EXTS};
use crate::trash;

pub const DIR: &str = "gallery";
/// Separates the project stem from the file in a gallery trash name.
pub const SEP: char = '\u{2215}';

#[derive(Serialize, Clone)]
pub struct GalleryImage {
    pub file: String,
    /// Absolute path (for asset-protocol URLs).
    pub path: String,
    pub bytes: u64,
    /// Unix secs.
    pub modified: u64,
}

/// The project's directory and file stem, looked up by name.
fn project_dir(app: &AppHandle, project: &str) -> Result<(PathBuf, String), String> {
    let d = crate::projects::dirs(app)?
        .into_iter()
        .find(|d| d.name == project)
        .ok_or_else(|| "That project no longer exists".to_string())?;
    Ok((d.dir, d.stem))
}

/// `<project>/gallery/`, created on demand and readable by the webview.
fn gallery_dir(app: &AppHandle, project: &str) -> Result<(PathBuf, String), String> {
    let (root, stem) = project_dir(app, project)?;
    let dir = root.join(DIR);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    allow_dir(app, &root);
    Ok((dir, stem))
}

/// The gallery folder of the project whose stem is `stem` (for restores).
pub(crate) fn dir_by_stem(app: &AppHandle, stem: &str) -> Result<Option<PathBuf>, String> {
    let Some(root) = crate::projects::dir_by_stem(app, stem)? else { return Ok(None) };
    let dir = root.join(DIR);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    allow_dir(app, &root);
    Ok(Some(dir))
}

fn plain(file: &str) -> Result<String, String> {
    let f = file.trim();
    if f.is_empty() || f.contains("..") || f.contains('/') || f.contains('\\') || f.contains(':') || f.contains(SEP) {
        return Err("Invalid file name".into());
    }
    // Exactly one ordinary component (no drive prefix, root or `.`).
    let mut parts = Path::new(f).components();
    if !matches!((parts.next(), parts.next()), (Some(std::path::Component::Normal(_)), None)) {
        return Err("Invalid file name".into());
    }
    Ok(f.to_string())
}

fn is_image(p: &Path) -> bool {
    p.is_file()
        && p.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| EXTS.contains(&e.to_lowercase().as_str()))
}

fn info(path: &Path) -> GalleryImage {
    let meta = fs::metadata(path).ok();
    GalleryImage {
        file: path.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string(),
        path: path.to_string_lossy().into_owned(),
        bytes: meta.as_ref().map(|m| m.len()).unwrap_or(0),
        modified: meta
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0),
    }
}

/// Every picture in the project's gallery, newest first.
#[tauri::command]
pub fn list_gallery(app: AppHandle, project: String) -> Result<Vec<GalleryImage>, String> {
    let (root, _) = project_dir(&app, &project)?;
    let dir = root.join(DIR);
    let Ok(entries) = fs::read_dir(&dir) else { return Ok(Vec::new()) };
    allow_dir(&app, &root);
    let mut out: Vec<GalleryImage> =
        entries.flatten().map(|e| e.path()).filter(|p| is_image(p)).map(|p| info(&p)).collect();
    out.sort_by(|a, b| b.modified.cmp(&a.modified).then_with(|| a.file.cmp(&b.file)));
    Ok(out)
}

/// Save pasted image bytes (raw invoke body; `ext` header, percent-encoded
/// `project` header) into the gallery.
#[tauri::command]
pub fn save_gallery_image(app: AppHandle, request: Request<'_>) -> Result<GalleryImage, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected raw image bytes".into());
    };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let ext = clean_ext(&header("ext").unwrap_or_else(|| "png".into()))?;
    let project = percent_decode(&header("project").unwrap_or_default());
    let (dir, _) = gallery_dir(&app, &project)?;
    let stem = format!("screenshot-{}", chrono::Local::now().format("%Y-%m-%d-%H%M%S"));
    let path = unique_file(&dir, &stem, &ext);
    fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(info(&path))
}

/// Copy pictures picked from disk into the gallery. Unsupported files are
/// skipped; errors only when nothing could be added.
#[tauri::command]
pub fn import_gallery_images(app: AppHandle, project: String, paths: Vec<String>) -> Result<Vec<GalleryImage>, String> {
    let (dir, _) = gallery_dir(&app, &project)?;
    let mut out = Vec::new();
    let mut last_err = None;
    for p in paths {
        let src = PathBuf::from(&p);
        let ext = match clean_ext(src.extension().and_then(|e| e.to_str()).unwrap_or("")) {
            Ok(e) => e,
            Err(e) => {
                last_err = Some(e);
                continue;
            }
        };
        let stem = clean_stem(src.file_stem().and_then(|s| s.to_str()).unwrap_or(""));
        let dest = unique_file(&dir, &stem, &ext);
        match fs::copy(&src, &dest) {
            Ok(_) => out.push(info(&dest)),
            Err(e) => last_err = Some(e.to_string()),
        }
    }
    match (out.is_empty(), last_err) {
        (true, Some(e)) => Err(e),
        _ => Ok(out),
    }
}

/// Move a gallery picture to trash/images/; returns its trash id (for undo
/// via `restore_image`).
#[tauri::command]
pub fn trash_gallery_image(app: AppHandle, project: String, file: String) -> Result<String, String> {
    let file = plain(&file)?;
    let (root, stem) = project_dir(&app, &project)?;
    let src = root.join(DIR).join(&file);
    if !src.is_file() {
        return Err("That picture is already gone".into());
    }
    let bin = trash::images_dir(&app)?;
    let name = trash::free_stem(&bin, &format!("@{stem}{SEP}{file}"), "");
    crate::storage::move_path(&src, &bin.join(&name))?;
    Ok(name)
}

/// `@<stem>∕<file>` → (stem, file), for an image trashed from a gallery.
pub(crate) fn split_trashed(original: &str) -> Option<(&str, &str)> {
    original.strip_prefix('@')?.split_once(SEP)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trashed_names_round_trip() {
        let name = format!("@Web{SEP}shot.png");
        assert_eq!(split_trashed(&name), Some(("Web", "shot.png")));
        assert_eq!(split_trashed("shot.png"), None);
        assert!(plain(&name).is_err());
        assert!(plain("../x.png").is_err());
        assert_eq!(plain(" a.png ").unwrap(), "a.png");
    }
}
