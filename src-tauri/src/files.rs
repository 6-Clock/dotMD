//! Every file in a project's folder (the Overview's "All files" mode), the
//! README, text previews, and handing a file to another app. Paths from the
//! frontend are relative to the project folder and never leave it.

use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;

use serde::Serialize;
use tauri::AppHandle;

use crate::images::allow_dir;

fn project_dir(app: &AppHandle, project: &str) -> Result<PathBuf, String> {
    crate::projects::dirs(app)?
        .into_iter()
        .find(|d| d.name == project)
        .map(|d| d.dir)
        .ok_or_else(|| "That project no longer exists".to_string())
}

/// `<project>/<rel>`, refusing anything that climbs out (`..`, absolute, drive).
fn inside(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.replace('\\', "/");
    let mut out = root.to_path_buf();
    for c in Path::new(rel.trim_matches('/')).components() {
        match c {
            Component::Normal(s) => out.push(s),
            Component::CurDir => {}
            _ => return Err("That path is outside the project".into()),
        }
    }
    Ok(out)
}

/// Folders never listed: git's own, and (outside a repo, where .gitignore
/// can't say) the usual dependency/build folders.
const HIDDEN: &[&str] = &[".git"];
const HEAVY: &[&str] = &["node_modules", "target", "__pycache__", "venv", ".venv"];

#[derive(Serialize)]
pub struct FileEntry {
    pub name: String,
    /// Relative to the project folder, `/`-separated.
    pub rel: String,
    pub dir: bool,
    pub bytes: u64,
    /// Unix secs.
    pub modified: u64,
}

/// Which of `rels` git ignores (one `git check-ignore --stdin` call).
fn git_ignored(root: &Path, rels: &[String]) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    if rels.is_empty() || !crate::git::is_repo_root(root) {
        return out;
    }
    let Ok(mut child) = crate::git::git()
        .current_dir(root)
        .args(["check-ignore", "--stdin", "-z"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return out;
    };
    // Feed stdin from its own thread: git answers while it reads, so writing
    // everything first could fill both pipes and deadlock on a big folder.
    let writer = child.stdin.take().map(|mut stdin| {
        let mut input = Vec::new();
        for r in rels {
            input.extend_from_slice(r.as_bytes());
            input.push(0);
        }
        std::thread::spawn(move || {
            let _ = stdin.write_all(&input);
            // stdin drops here, closing the pipe so git finishes.
        })
    });
    let mut buf = String::new();
    if let Some(mut so) = child.stdout.take() {
        let _ = so.read_to_string(&mut buf);
    }
    if let Some(w) = writer {
        let _ = w.join();
    }
    let _ = child.wait();
    for s in buf.split('\0').filter(|s| !s.is_empty()) {
        out.insert(s.trim_end_matches('/').to_string());
    }
    out
}

/// One folder of the project (`rel` "" = its top): folders first, then
/// files, by name. Respects .gitignore when the folder is a repo.
#[tauri::command]
pub fn list_project_dir(app: AppHandle, project: String, rel: String) -> Result<Vec<FileEntry>, String> {
    let root = project_dir(&app, &project)?;
    let dir = inside(&root, &rel)?;
    if !dir.is_dir() {
        return Ok(vec![]);
    }
    allow_dir(&app, &root);
    let repo = crate::git::is_repo_root(&root);
    let prefix = rel.replace('\\', "/").trim_matches('/').to_string();
    let mut out = Vec::new();
    for e in fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Ok(meta) = e.metadata() else { continue };
        let is_dir = meta.is_dir();
        if is_dir && (HIDDEN.contains(&name.as_str()) || (!repo && HEAVY.contains(&name.as_str()))) {
            continue;
        }
        // The project's TASKS.md is dotMD's file but still a file in the folder: show it.
        let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        out.push(FileEntry {
            name,
            rel,
            dir: is_dir,
            bytes: if is_dir { 0 } else { meta.len() },
            modified: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0),
        });
    }
    if repo {
        let rels: Vec<String> = out.iter().map(|f| if f.dir { format!("{}/", f.rel) } else { f.rel.clone() }).collect();
        let ignored = git_ignored(&root, &rels);
        out.retain(|f| !ignored.contains(&f.rel));
    }
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[derive(Serialize)]
pub struct TextFile {
    pub text: String,
    pub bytes: u64,
    /// Only the first `TEXT_CAP` bytes came back.
    pub truncated: bool,
    /// Looks binary (a NUL in the first 8 KB): `text` is empty.
    pub binary: bool,
    /// Absolute path.
    pub path: String,
}

const TEXT_CAP: usize = 1024 * 1024;

/// A file's text for the preview sheet (capped at 1 MB).
#[tauri::command]
pub fn read_project_file(app: AppHandle, project: String, rel: String) -> Result<TextFile, String> {
    let root = project_dir(&app, &project)?;
    let path = inside(&root, &rel)?;
    let bytes = fs::metadata(&path).map_err(|e| e.to_string())?.len();
    let mut buf = Vec::new();
    fs::File::open(&path)
        .map_err(|e| e.to_string())?
        .take(TEXT_CAP as u64)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    let binary = buf.iter().take(8192).any(|&b| b == 0);
    Ok(TextFile {
        text: if binary { String::new() } else { String::from_utf8_lossy(&buf).into_owned() },
        bytes,
        truncated: bytes as usize > TEXT_CAP,
        binary,
        path: path.to_string_lossy().into_owned(),
    })
}

#[derive(Serialize)]
pub struct Readme {
    /// Its file name as on disk ("README.md", "readme.markdown"…).
    pub name: String,
    /// Absolute path of the file and of the project folder.
    pub path: String,
    pub dir: String,
    pub text: String,
}

/// The project's top-level README, if it has one.
#[tauri::command]
pub fn project_readme(app: AppHandle, project: String) -> Result<Option<Readme>, String> {
    let root = project_dir(&app, &project)?;
    let Ok(rd) = fs::read_dir(&root) else { return Ok(None) };
    let mut found: Vec<(u8, PathBuf, String)> = rd
        .flatten()
        .filter(|e| e.path().is_file())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let rank = match name.to_lowercase().as_str() {
                "readme.md" => 0,
                "readme.markdown" => 1,
                "readme" => 2,
                "readme.txt" => 3,
                _ => return None,
            };
            Some((rank, e.path(), name))
        })
        .collect();
    found.sort_by_key(|f| f.0);
    let Some((_, path, name)) = found.into_iter().next() else { return Ok(None) };
    allow_dir(&app, &root);
    let text = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    Ok(Some(Readme {
        name,
        path: path.to_string_lossy().into_owned(),
        dir: root.to_string_lossy().into_owned(),
        text,
    }))
}

const README_TEMPLATE: &str = "# {name}\n\nWhat this project is, in a sentence or two.\n\n## Getting started\n\n";

/// Write a starter README.md at the project's top; returns its note id.
#[tauri::command]
pub fn create_readme(app: AppHandle, project: String) -> Result<String, String> {
    let d = crate::projects::dirs(&app)?
        .into_iter()
        .find(|d| d.name == project)
        .ok_or_else(|| "That project no longer exists".to_string())?;
    fs::create_dir_all(&d.dir).map_err(|e| e.to_string())?;
    let path = d.dir.join("README.md");
    if !path.exists() {
        crate::storage::write_atomic(&path, &README_TEMPLATE.replace("{name}", &project))?;
    }
    Ok(format!("@{}/README", d.stem))
}

/// Absolute path of a file in the project (for asset URLs and Show in folder).
#[tauri::command]
pub fn project_file_path(app: AppHandle, project: String, rel: String) -> Result<String, String> {
    let root = project_dir(&app, &project)?;
    allow_dir(&app, &root);
    Ok(inside(&root, &rel)?.to_string_lossy().into_owned())
}

/// Open a project file with its default app.
#[tauri::command]
pub fn open_project_file(app: AppHandle, project: String, rel: String) -> Result<(), String> {
    let root = project_dir(&app, &project)?;
    let path = inside(&root, &rel)?;
    if !path.exists() {
        return Err("File not found".into());
    }
    open_default(path.as_os_str())
}

/// The system's "Open with" chooser for a project file (Windows); elsewhere
/// the default app.
#[tauri::command]
pub fn open_project_file_with(app: AppHandle, project: String, rel: String) -> Result<(), String> {
    let root = project_dir(&app, &project)?;
    let path = inside(&root, &rel)?;
    if !path.is_file() {
        return Err("File not found".into());
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("rundll32.exe")
            .arg("shell32.dll,OpenAs_RunDLL")
            .arg(&path)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        open_default(path.as_os_str())
    }
}

/// Show a project file in the file manager.
#[tauri::command]
pub fn reveal_project_file(app: AppHandle, project: String, rel: String) -> Result<(), String> {
    let root = project_dir(&app, &project)?;
    crate::storage::reveal_path(&inside(&root, &rel)?)
}

/// Open a web link (http/https/mailto only) in the browser.
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    let u = url.trim();
    let lower = u.to_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")) {
        return Err("Only web links can be opened".into());
    }
    open_default(std::ffi::OsStr::new(u))
}

fn open_default(target: &std::ffi::OsStr) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // The shell's own handler: files open in their default app, links in
        // the browser (no cmd.exe, so `&` in a URL is safe).
        std::process::Command::new("rundll32.exe")
            .arg("url.dll,FileProtocolHandler")
            .arg(target)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(target).spawn().map(|_| ()).map_err(|e| e.to_string())
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open").arg(target).spawn().map(|_| ()).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stays_inside() {
        let root = Path::new("/p");
        assert_eq!(inside(root, "docs/a.md").unwrap(), Path::new("/p/docs/a.md"));
        assert_eq!(inside(root, "").unwrap(), Path::new("/p"));
        assert!(inside(root, "../x").is_err());
        assert!(inside(root, "docs/../../x").is_err());
    }
}
