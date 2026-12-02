//! Images embedded in notes. Loose notes (and Untitled) share one `assets/`
//! folder at the data root and link it as `../assets/<file>` (one more `../`
//! per subfolder). A note inside a project's directory gets the project's own
//! `<project>/assets/` instead, linked relative to the note (`assets/x.png`,
//! `../assets/x.png` from `docs/`), so the folder or repo is self-contained
//! and any Markdown viewer (or AI tool) opening it sees the pictures.

use std::fs;
use std::path::{Path, PathBuf};

use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager};

use crate::storage;

pub(crate) const EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"];

/// assets/ folder, created on demand.
pub(crate) fn assets_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = storage::data_dir(app)?.join("assets");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

pub(crate) fn clean_ext(ext: &str) -> Result<String, String> {
    let ext = ext.trim().trim_start_matches('.').to_lowercase();
    if EXTS.contains(&ext.as_str()) {
        Ok(ext)
    } else {
        Err(format!("Unsupported image type: .{ext}"))
    }
}

/// Filename-safe stem: anything outside [A-Za-z0-9_-] becomes `-`, so links
/// never need URL-encoding and the unused-image scan can match plain text.
pub(crate) fn clean_stem(stem: &str) -> String {
    let s: String = stem
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '-' })
        .collect();
    let s = s.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-");
    let s: String = s.chars().take(60).collect();
    if s.is_empty() {
        "image".into()
    } else {
        s
    }
}

/// `<stem>.<ext>`, or `<stem>-2.<ext>`… if taken.
pub(crate) fn unique_file(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let mut path = dir.join(format!("{stem}.{ext}"));
    let mut n = 2;
    while path.exists() {
        path = dir.join(format!("{stem}-{n}.{ext}"));
        n += 1;
    }
    path
}

/// The Markdown link path for a file in the shared assets/.
fn link_for(path: &Path) -> String {
    let file = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    format!("../assets/{file}")
}

/// Where an image pasted into note `note` goes, and the link prefix from the
/// note to that folder. No note (e.g. a project logo) = the shared assets/.
fn image_home(app: &AppHandle, note: Option<&str>) -> Result<(PathBuf, String), String> {
    let shared = || -> Result<(PathBuf, String), String> { Ok((assets_dir(app)?, "../assets/".into())) };
    let Some(note) = note.filter(|n| !n.trim().is_empty()) else { return shared() };
    let id = storage::clean_id(note)?;
    let depth = id.matches('/').count();
    if let Some(rest) = id.strip_prefix('@') {
        // @stem/a/b → in-project depth = segments after the stem, minus the file.
        let stem = rest.split('/').next().unwrap_or("");
        if let Some(root) = crate::projects::dir_by_stem(app, stem)? {
            let dir = root.join("assets");
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            allow_dir(app, &root);
            return Ok((dir, format!("{}assets/", "../".repeat(depth - 1))));
        }
        return shared();
    }
    if id == storage::SCRATCH {
        return shared();
    }
    // A loose note in a subfolder of notes/ needs one more ../ per level.
    Ok((assets_dir(app)?, format!("{}assets/", "../".repeat(depth + 1))))
}

/// Let the webview load files from `dir` (asset protocol).
pub(crate) fn allow_dir(app: &AppHandle, dir: &Path) {
    let _ = app.asset_protocol_scope().allow_directory(dir, true);
}

/// Allow every project's directory, so images in its assets/ render.
pub(crate) fn allow_project_assets(app: &AppHandle) {
    if let Ok(dirs) = crate::projects::dirs(app) {
        for d in dirs {
            allow_dir(app, &d.dir);
        }
    }
}

/// Allow the project directory holding `dir` (a note's folder), if any.
pub(crate) fn allow_assets_near(app: &AppHandle, dir: &Path) {
    if let Ok(dirs) = crate::projects::dirs(app) {
        if let Some(d) = dirs.into_iter().find(|d| dir.starts_with(&d.dir)) {
            allow_dir(app, &d.dir);
        }
    }
}

/// Absolute assets/ path, so the frontend can build asset-protocol URLs.
#[tauri::command]
pub fn assets_path(app: AppHandle) -> Result<String, String> {
    Ok(assets_dir(&app)?.to_string_lossy().into_owned())
}

/// Save pasted image bytes (raw invoke body; extension in the `ext` header,
/// the note's id in `note`). Returns the link path to put in the note.
#[tauri::command]
pub fn save_image(app: AppHandle, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected raw image bytes".into());
    };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let ext = clean_ext(&header("ext").unwrap_or_else(|| "png".into()))?;
    let note = header("note").map(|n| percent_decode(&n));
    let (dir, prefix) = image_home(&app, note.as_deref())?;
    let stem = chrono::Local::now().format("%Y-%m-%d-%H%M%S").to_string();
    let path = unique_file(&dir, &stem, &ext);
    fs::write(&path, bytes).map_err(|e| e.to_string())?;
    let file = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    Ok(format!("{prefix}{file}"))
}

/// Header values are ASCII: the frontend percent-encodes the note id.
pub(crate) fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |b: u8| (b as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Copy an image picked from disk next to note `note` (see `image_home`; no
/// note = the shared assets/, e.g. a project logo). Returns the link path.
#[tauri::command]
pub fn import_image(app: AppHandle, path: String, note: Option<String>) -> Result<String, String> {
    let src = PathBuf::from(&path);
    let ext = clean_ext(src.extension().and_then(|e| e.to_str()).unwrap_or(""))?;
    let stem = clean_stem(src.file_stem().and_then(|s| s.to_str()).unwrap_or(""));
    let (dir, prefix) = image_home(&app, note.as_deref())?;
    let dest = unique_file(&dir, &stem, &ext);
    fs::copy(&src, &dest).map_err(|e| e.to_string())?;
    if prefix == "../assets/" && note.is_none() {
        return Ok(link_for(&dest));
    }
    let file = dest.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    Ok(format!("{prefix}{file}"))
}

/// Text of every note that can link an image: notes/, deleted notes (so a
/// restore never comes back with missing pictures), and system/.
fn all_note_text(app: &AppHandle) -> Result<String, String> {
    let dirs = [storage::trash_dir(app)?, storage::system_dir(app)?];
    let mut text = String::new();
    // Live notes, including project folders.
    for n in storage::all_notes(app)? {
        text.push_str(&fs::read_to_string(&n.path).unwrap_or_default());
        text.push('\n');
    }
    // Project logos (projects/*.md front matter) count as links too.
    for path in crate::projects::project_files(app) {
        text.push_str(&fs::read_to_string(&path).unwrap_or_default());
        text.push('\n');
    }
    // Notes inside trashed folders keep their images, like trashed notes.
    if let Ok(folders) = crate::trash::folders_dir(app) {
        let mut stack = vec![folders];
        while let Some(d) = stack.pop() {
            let Ok(entries) = fs::read_dir(&d) else { continue };
            for p in entries.flatten().map(|e| e.path()) {
                if p.is_dir() {
                    stack.push(p);
                } else if p.extension().and_then(|e| e.to_str()) == Some("md") {
                    text.push_str(&fs::read_to_string(&p).unwrap_or_default());
                    text.push('\n');
                }
            }
        }
    }
    for dir in dirs {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("md") {
                text.push_str(&fs::read_to_string(&path).unwrap_or_default());
                text.push('\n');
            }
        }
    }
    Ok(text)
}

/// Image files in assets/ that no note links to.
fn find_unused(app: &AppHandle) -> Result<Vec<PathBuf>, String> {
    let text = all_note_text(app)?;
    let mut unused = Vec::new();
    for entry in fs::read_dir(assets_dir(app)?).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if !text.contains(&format!("assets/{name}")) {
            unused.push(path);
        }
    }
    Ok(unused)
}

#[tauri::command]
pub fn unused_images(app: AppHandle) -> Result<usize, String> {
    Ok(find_unused(&app)?.len())
}

/// Move unused images into trash/images/ (never a hard delete). Returns how
/// many were moved.
#[tauri::command]
pub fn clean_unused_images(app: AppHandle) -> Result<usize, String> {
    let unused = find_unused(&app)?;
    let trash = crate::trash::images_dir(&app)?;
    for path in &unused {
        let file = path.file_name().and_then(|s| s.to_str()).unwrap_or("image.png");
        let stem = crate::trash::free_stem(&trash, file, "");
        fs::rename(path, trash.join(stem)).map_err(|e| e.to_string())?;
    }
    Ok(unused.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stems_are_link_safe() {
        assert_eq!(clean_stem("My Photo (1)"), "My-Photo-1");
        assert_eq!(clean_stem("../../etc"), "etc");
        assert_eq!(clean_stem("日本"), "image");
    }

    #[test]
    fn decodes_percent_encoded_headers() {
        assert_eq!(percent_decode("%40Web%2Fdocs%2Fspec"), "@Web/docs/spec");
        assert_eq!(percent_decode("plain"), "plain");
        assert_eq!(percent_decode("%E6%97%A5"), "日");
        assert_eq!(percent_decode("bad%zz"), "bad%zz");
    }

    #[test]
    fn only_image_extensions() {
        assert_eq!(clean_ext(".PNG").unwrap(), "png");
        assert!(clean_ext("exe").is_err());
    }
}
