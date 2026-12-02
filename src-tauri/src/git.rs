//! Git for a project's folder, through the system `git` (it already knows the
//! user's SSH keys, credential manager and config). Everything here is local
//! except `git_clone`, which is the one explicit network step.

use std::collections::HashMap;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

/// `git` with no console window (Windows), no prompts, plain paths.
pub(crate) fn git() -> Command {
    let mut cmd = Command::new("git");
    cmd.args(["-c", "core.quotepath=false", "-c", "color.ui=never"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn installed() -> bool {
    git().arg("--version").stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

/// Run git in `dir`; stdout on success, git's own message on failure.
fn run(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = git().current_dir(dir).args(args).output().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "Git isn't installed".to_string()
        } else {
            e.to_string()
        }
    })?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(msg.strip_prefix("fatal: ").unwrap_or(&msg).to_string())
    }
}

fn project_dir(app: &AppHandle, project: &str) -> Result<PathBuf, String> {
    crate::projects::dirs(app)?
        .into_iter()
        .find(|d| d.name == project)
        .map(|d| d.dir)
        .ok_or_else(|| "That project no longer exists".to_string())
}

/// The folder is the top of its own repository (not just inside a bigger one).
pub(crate) fn is_repo_root(dir: &Path) -> bool {
    dir.join(".git").exists()
}

#[derive(Serialize)]
pub struct GitInfo {
    pub installed: bool,
    pub repo: bool,
    pub branch: String,
    pub commits: u64,
    pub remote: String,
    /// Unix secs of the newest commit (0 = none yet).
    pub last: u64,
}

#[tauri::command]
pub fn git_info(app: AppHandle, project: String) -> Result<GitInfo, String> {
    let dir = project_dir(&app, &project)?;
    let mut info = GitInfo { installed: installed(), repo: false, branch: String::new(), commits: 0, remote: String::new(), last: 0 };
    if !info.installed || !dir.is_dir() || !is_repo_root(&dir) {
        return Ok(info);
    }
    info.repo = true;
    info.branch = run(&dir, &["symbolic-ref", "--short", "-q", "HEAD"])
        .or_else(|_| run(&dir, &["rev-parse", "--short", "HEAD"]))
        .unwrap_or_default()
        .trim()
        .to_string();
    info.commits = run(&dir, &["rev-list", "--count", "HEAD"]).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
    info.remote = run(&dir, &["remote", "get-url", "origin"]).unwrap_or_default().trim().to_string();
    info.last = run(&dir, &["log", "-1", "--format=%ct"]).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
    Ok(info)
}

const STARTER_IGNORE: &str = "# Kept out of git (dotMD's starter .gitignore)\n.DS_Store\nThumbs.db\n*.tmp\nnode_modules/\n";

/// `git init` in the project's folder, plus a starter `.gitignore` if it has none.
#[tauri::command]
pub fn git_init(app: AppHandle, project: String) -> Result<(), String> {
    let dir = project_dir(&app, &project)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if is_repo_root(&dir) {
        return Ok(());
    }
    run(&dir, &["init"])?;
    let ignore = dir.join(".gitignore");
    if !ignore.exists() {
        std::fs::write(&ignore, STARTER_IGNORE).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Serialize)]
pub struct Commit {
    pub hash: String,
    pub short: String,
    pub author: String,
    pub email: String,
    /// Unix secs (author date).
    pub time: u64,
    pub subject: String,
}

const US: char = '\u{1f}';
const RS: char = '\u{1e}';

fn parse_log(out: &str) -> Vec<Commit> {
    out.split(RS)
        .filter_map(|rec| {
            let rec = rec.trim_start_matches('\n');
            let f: Vec<&str> = rec.splitn(6, US).collect();
            (f.len() == 6).then(|| Commit {
                hash: f[0].into(),
                short: f[1].into(),
                author: f[2].into(),
                email: f[3].into(),
                time: f[4].parse().unwrap_or(0),
                subject: f[5].trim_end().into(),
            })
        })
        .collect()
}

/// A page of the log, newest first.
#[tauri::command]
pub fn git_log(app: AppHandle, project: String, skip: u32, limit: u32) -> Result<Vec<Commit>, String> {
    let dir = project_dir(&app, &project)?;
    if !is_repo_root(&dir) {
        return Ok(vec![]);
    }
    let skip = format!("--skip={skip}");
    let limit = format!("--max-count={}", limit.clamp(1, 500));
    match run(&dir, &["log", &skip, &limit, "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%at%x1f%s%x1e"]) {
        Ok(out) => Ok(parse_log(&out)),
        // A fresh repo with no commits yet.
        Err(e) if e.contains("does not have any commits") || e.contains("bad default revision") => Ok(vec![]),
        Err(e) => Err(e),
    }
}

#[derive(Serialize)]
pub struct ChangedFile {
    pub path: String,
    /// Before a rename or copy; "" otherwise.
    pub old_path: String,
    /// A added, M modified, D deleted, R renamed, C copied, T type change.
    pub status: String,
    pub added: u64,
    pub deleted: u64,
    pub binary: bool,
}

#[derive(Serialize)]
pub struct CommitDetail {
    pub hash: String,
    pub short: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub time: u64,
    /// The whole message.
    pub message: String,
    pub files: Vec<ChangedFile>,
    /// Unified diff of the whole commit (capped; see `truncated`).
    pub patch: String,
    pub truncated: bool,
}

/// Diff output past this size is cut (a vendored blob shouldn't freeze the page).
const PATCH_CAP: usize = 3 * 1024 * 1024;

fn clean_hash(hash: &str) -> Result<&str, String> {
    let h = hash.trim();
    if h.len() < 4 || h.len() > 64 || !h.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Not a commit".into());
    }
    Ok(h)
}

/// `--numstat -z` + `--name-status -z` → the changed files.
fn parse_files(numstat: &str, names: &str) -> Vec<ChangedFile> {
    let mut status: HashMap<String, (String, String)> = HashMap::new();
    let mut it = names.split('\0').filter(|s| !s.is_empty());
    while let Some(code) = it.next() {
        let kind = code.chars().next().unwrap_or('M').to_string();
        if kind == "R" || kind == "C" {
            let (Some(old), Some(new)) = (it.next(), it.next()) else { break };
            status.insert(new.to_string(), (kind, old.to_string()));
        } else if let Some(path) = it.next() {
            status.insert(path.to_string(), (kind, String::new()));
        }
    }
    let mut out = Vec::new();
    let mut it = numstat.split('\0');
    while let Some(head) = it.next() {
        let head = head.trim_start_matches('\n');
        if head.is_empty() {
            continue;
        }
        let mut parts = head.splitn(3, '\t');
        let (a, d, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        // A rename: the path field is empty and the next two records are old, new.
        let (old, path) = if path.is_empty() {
            let old = it.next().unwrap_or("").to_string();
            (old, it.next().unwrap_or("").to_string())
        } else {
            (String::new(), path.to_string())
        };
        let binary = a == "-" && d == "-";
        let (kind, old_path) = status.remove(&path).unwrap_or_else(|| ("M".into(), old.clone()));
        out.push(ChangedFile {
            added: a.parse().unwrap_or(0),
            deleted: d.parse().unwrap_or(0),
            binary,
            status: kind,
            old_path: if old_path.is_empty() { old } else { old_path },
            path,
        });
    }
    out
}

#[tauri::command]
pub fn git_commit(app: AppHandle, project: String, hash: String) -> Result<CommitDetail, String> {
    let dir = project_dir(&app, &project)?;
    let h = clean_hash(&hash)?;
    let head = run(&dir, &["show", "-s", "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%B", h])?;
    let f: Vec<&str> = head.splitn(7, US).collect();
    if f.len() != 7 {
        return Err("Couldn't read that commit".into());
    }
    let numstat = run(&dir, &["show", "--format=", "--numstat", "-z", "-M", "--root", h])?;
    let names = run(&dir, &["show", "--format=", "--name-status", "-z", "-M", "--root", h])?;

    // The patch, read up to the cap.
    let mut child = git()
        .current_dir(&dir)
        .args(["show", "--format=", "--patch", "-M", "--root", "--no-ext-diff", h])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    let mut truncated = false;
    if let Some(out) = child.stdout.take() {
        let mut r = BufReader::new(out).take(PATCH_CAP as u64 + 1);
        r.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        if buf.len() > PATCH_CAP {
            buf.truncate(PATCH_CAP);
            truncated = true;
            let _ = child.kill();
        }
    }
    let _ = child.wait();

    Ok(CommitDetail {
        hash: f[0].into(),
        short: f[1].into(),
        parents: f[2].split_whitespace().map(String::from).collect(),
        author: f[3].into(),
        email: f[4].into(),
        time: f[5].parse().unwrap_or(0),
        message: f[6].trim_end().into(),
        files: parse_files(&numstat, &names),
        patch: String::from_utf8_lossy(&buf).into_owned(),
        truncated,
    })
}

// Clone ------------------------------------------------------------------------

fn clones() -> &'static Mutex<HashMap<u64, std::process::Child>> {
    static C: OnceLock<Mutex<HashMap<u64, std::process::Child>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Clone ids the user cancelled. Kept apart from `clones()` so a cancel that
/// arrives before the child is registered still counts.
fn cancelled() -> &'static Mutex<std::collections::HashSet<u64>> {
    static C: OnceLock<Mutex<std::collections::HashSet<u64>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

/// Stop a clone and everything it started. On Windows `git.exe` is a
/// launcher for mingw git, git-remote-https and index-pack, so killing only
/// the direct child leaves the clone running: take down the whole tree.
fn kill_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    let _ = child.kill();
}

/// Remove a half-cloned folder; files can stay locked for a moment after
/// the processes die, so retry briefly.
fn remove_partial(dest: &Path) {
    for _ in 0..10 {
        if !dest.exists() || std::fs::remove_dir_all(dest).is_ok() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

#[derive(Serialize, Clone)]
struct CloneProgress {
    id: u64,
    line: String,
}

/// The folder name git would pick for `url`: `…/dotMD.git` → `dotMD`.
pub(crate) fn repo_name(url: &str) -> String {
    let u = url.trim().trim_end_matches('/').trim_end_matches(".git");
    u.rsplit(|c| c == '/' || c == ':' || c == '\\').next().unwrap_or("").trim().to_string()
}

/// Clone `url` into `<parent>/<name>`. Progress lines arrive as
/// `git-clone-progress` events; resolves with the new folder's path.
#[tauri::command]
pub async fn git_clone(app: AppHandle, id: u64, url: String, parent: String, name: String) -> Result<String, String> {
    let url = url.trim().to_string();
    if url.is_empty() || url.starts_with('-') {
        return Err("Enter a repository URL".into());
    }
    let name = if name.trim().is_empty() { repo_name(&url) } else { name.trim().to_string() };
    crate::storage::clean_name(&name).map_err(|_| "That folder name can't be used".to_string())?;
    let parent = PathBuf::from(parent.trim());
    if !parent.is_dir() {
        return Err("Pick a folder to clone into".into());
    }
    let dest = parent.join(&name);
    if dest.exists() && std::fs::read_dir(&dest).map(|mut d| d.next().is_some()).unwrap_or(true) {
        return Err(format!("{} already exists and isn't empty", dest.display()));
    }
    if !installed() {
        return Err("Git isn't installed".into());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let mut child = git()
            .current_dir(&parent)
            .args(["clone", "--progress", "--", &url])
            .arg(&dest)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let stderr = child.stderr.take();
        // Cancelled before it was even registered: stop it right away.
        if cancelled().lock().unwrap().contains(&id) {
            kill_tree(&mut child);
        }
        clones().lock().unwrap().insert(id, child);

        // git writes progress with \r between updates; send each one.
        let mut last = String::new();
        if let Some(mut err) = stderr {
            let mut chunk = [0u8; 4096];
            let mut line = Vec::new();
            loop {
                let n = match err.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                for &b in &chunk[..n] {
                    if b == b'\r' || b == b'\n' {
                        let text = String::from_utf8_lossy(&line).trim().to_string();
                        line.clear();
                        if !text.is_empty() {
                            let _ = app.emit("git-clone-progress", CloneProgress { id, line: text.clone() });
                            last = text;
                        }
                    } else {
                        line.push(b);
                    }
                }
            }
        }
        let child = clones().lock().unwrap().remove(&id);
        let ok = child.is_some_and(|mut c| c.wait().is_ok_and(|s| s.success()));
        if cancelled().lock().unwrap().remove(&id) {
            remove_partial(&dest);
            return Err("Clone cancelled".to_string());
        }
        if ok {
            Ok(dest.to_string_lossy().into_owned())
        } else {
            let msg = last.strip_prefix("fatal: ").unwrap_or(&last).to_string();
            Err(if msg.is_empty() { "Clone failed".into() } else { msg })
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn git_clone_cancel(id: u64) {
    cancelled().lock().unwrap().insert(id);
    // The clone thread still owns the cleanup (wait + remove the folder).
    if let Some(c) = clones().lock().unwrap().get_mut(&id) {
        kill_tree(c);
    }
}

/// Default name for a clone (the repo's own name).
#[tauri::command]
pub fn git_repo_name(url: String) -> String {
    repo_name(&url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_names() {
        assert_eq!(repo_name("https://github.com/a/dotMD.git"), "dotMD");
        assert_eq!(repo_name("git@github.com:a/b-c.git"), "b-c");
        assert_eq!(repo_name("https://example.com/x/y/"), "y");
    }

    #[test]
    fn log_parses() {
        let out = format!("abc{US}ab{US}Ann{US}a@x{US}100{US}First line\n{RS}\ndef{US}de{US}Bo{US}b@x{US}90{US}Second{RS}\n");
        let c = parse_log(&out);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].subject, "First line");
        assert_eq!(c[1].time, 90);
    }

    #[test]
    fn files_parse_with_renames() {
        let numstat = "3\t1\tsrc/a.rs\0-\t-\tlogo.png\x000\t0\t\0old.md\0new.md\0";
        let names = "M\0src/a.rs\0A\0logo.png\0R100\0old.md\0new.md\0";
        let f = parse_files(numstat, names);
        assert_eq!(f.len(), 3);
        assert_eq!((f[0].added, f[0].deleted, f[0].status.as_str()), (3, 1, "M"));
        assert!(f[1].binary);
        assert_eq!(f[1].status, "A");
        assert_eq!((f[2].path.as_str(), f[2].old_path.as_str(), f[2].status.as_str()), ("new.md", "old.md", "R"));
    }
}
