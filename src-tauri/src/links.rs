//! `[[note name]]` links between notes (optionally `[[note name|label]]`).
//! A link names a note by its name (`[[spec]]`), its path in the project
//! (`[[docs/spec]]`) or its id (`[[@Web/docs/spec]]`). Where a name or path
//! points depends on the note the link is in (same project first), so this
//! module resolves links exactly like the editor does (`editor/links.ts`
//! `resolve`): renames and moves rewrite only the links that really pointed at
//! the moved note, and `backlinks` finds only the notes that really link in.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

use tauri::AppHandle;

use crate::storage::{self, label_of, SearchHit};

/// Every `.md` that may hold links, with its note id: every live note,
/// system/ (Untitled), and deleted notes (so a restore keeps working links).
/// A deleted note's id is the one it had (decoded from its trash name).
fn link_files(app: &AppHandle) -> Result<Vec<(String, PathBuf)>, String> {
    let mut files: Vec<(String, PathBuf)> = storage::all_notes(app)?.into_iter().map(|n| (n.id, n.path)).collect();
    let trash = storage::trash_dir(app)?;
    for dir in [storage::system_dir(app)?, trash.clone()] {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("md") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else { continue };
            let id = if dir == trash { storage::original_from_trash(stem) } else { stem.to_string() };
            files.push((id, path.clone()));
        }
    }
    Ok(files)
}

/// A note's project root for link lookup: `@stem`, or "" for a loose note.
fn root_of(id: &str) -> &str {
    if id.starts_with('@') {
        id.split('/').next().unwrap_or("")
    } else {
        ""
    }
}

/// The live note ids, indexed for link lookup (case-insensitive, like the editor).
pub(crate) struct Index {
    ids: Vec<String>,
    by_lower: HashMap<String, usize>,
    by_label: HashMap<String, Vec<usize>>,
}

impl Index {
    pub(crate) fn new(ids: Vec<String>) -> Self {
        let mut by_lower = HashMap::new();
        let mut by_label: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, id) in ids.iter().enumerate() {
            by_lower.entry(id.to_lowercase()).or_insert(i);
            by_label.entry(label_of(id).to_lowercase()).or_default().push(i);
        }
        Index { ids, by_lower, by_label }
    }

    fn by_id(&self, lower: &str) -> Option<&str> {
        self.by_lower.get(lower).map(|&i| self.ids[i].as_str())
    }

    /// Where `[[target]]` written in note `from` points: its exact id, else
    /// a path in `from`'s project, else a loose note, else a note with that
    /// name in the same project, else the first note anywhere with that name.
    pub(crate) fn resolve(&self, from: &str, target: &str) -> Option<&str> {
        let t = target.trim().to_lowercase();
        if t.is_empty() {
            return None;
        }
        if t == storage::SCRATCH {
            return Some(storage::SCRATCH);
        }
        if t.starts_with('@') {
            return self.by_id(&t);
        }
        let root = root_of(from).to_lowercase();
        if !root.is_empty() {
            if let Some(id) = self.by_id(&format!("{root}/{t}")) {
                return Some(id);
            }
        }
        if let Some(id) = self.by_id(&t) {
            return Some(id);
        }
        let named = self.by_label.get(&t)?;
        if !root.is_empty() {
            let inside = format!("{root}/");
            if let Some(&i) = named.iter().find(|&&i| self.ids[i].to_lowercase().starts_with(&inside)) {
                return Some(self.ids[i].as_str());
            }
        }
        named.first().map(|&i| self.ids[i].as_str())
    }

    /// The shortest link text, written in note `from`, that resolves to `id`.
    fn link_text(&self, from: &str, id: &str) -> String {
        let root = root_of(from);
        let mut forms = vec![label_of(id).to_string()];
        if !root.is_empty() {
            if let Some(rel) = id.strip_prefix(&format!("{root}/")) {
                forms.push(rel.to_string());
            }
        }
        forms
            .into_iter()
            .find(|f| self.resolve(from, f) == Some(id))
            .unwrap_or_else(|| id.to_string())
    }
}

/// Each `[[…]]` on one line: (byte range of the target text, the target).
/// A target ends at `|` (a label follows) or `]]`.
fn links_in(content: &str) -> Vec<(usize, usize, &str)> {
    let mut out = Vec::new();
    let mut at = 0;
    while let Some(open) = content[at..].find("[[") {
        let start = at + open + 2;
        let Some(close) = content[start..].find("]]") else { break };
        let inner = &content[start..start + close];
        if inner.contains('\n') || inner.contains("[[") {
            at = start;
            continue;
        }
        let end = start + inner.find('|').unwrap_or(inner.len());
        out.push((start, end, &content[start..end]));
        at = start + close + 2;
    }
    out
}

/// Rewrite the links in one note's text after notes moved. `from_old` /
/// `from_new` = the linking note's id before / after; `moved` = old id → new
/// id. A link changes only when it pointed at a note (from where it was
/// written) and no longer reaches that same note: it then gets the shortest
/// form that does (an `@id` link stays an `@id` link). Missing targets and
/// links that still resolve are left exactly as written. None = no change.
fn retarget_text(
    content: &str,
    from_old: &str,
    from_new: &str,
    before: &Index,
    after: &Index,
    moved: &HashMap<String, String>,
) -> Option<String> {
    let mut out = String::new();
    let mut last = 0;
    let mut changed = false;
    for (start, end, target) in links_in(content) {
        let Some(was) = before.resolve(from_old, target) else { continue };
        let now = moved.get(was).map(String::as_str).unwrap_or(was);
        if after.resolve(from_new, target) == Some(now) {
            continue;
        }
        let text = if target.trim_start().starts_with('@') { now.to_string() } else { after.link_text(from_new, now) };
        out.push_str(&content[last..start]);
        out.push_str(&text);
        last = end;
        changed = true;
    }
    if !changed {
        return None;
    }
    out.push_str(&content[last..]);
    Some(out)
}

/// After notes moved or were renamed on disk (`moves` = old id → new id),
/// fix every link that pointed at them, in one pass over all notes. Also
/// fixes links *inside* a moved note that would now resolve elsewhere.
pub(crate) fn retarget(app: &AppHandle, moves: &[(String, String)]) -> Result<(), String> {
    let moves: Vec<&(String, String)> = moves.iter().filter(|(a, b)| a != b).collect();
    if moves.is_empty() {
        return Ok(());
    }
    let moved: HashMap<String, String> = moves.iter().map(|(a, b)| (a.clone(), b.clone())).collect();
    let back: HashMap<&str, &str> = moves.iter().map(|(a, b)| (b.as_str(), a.as_str())).collect();
    let files = link_files(app)?;
    let live: Vec<String> = storage::all_notes(app)?.into_iter().map(|n| n.id).collect();
    let old_ids: Vec<String> = live.iter().map(|id| back.get(id.as_str()).map(|s| s.to_string()).unwrap_or_else(|| id.clone())).collect();
    let (before, after) = (Index::new(old_ids), Index::new(live));
    for (id, path) in files {
        let Ok(content) = fs::read_to_string(&path) else { continue };
        if !content.contains("[[") {
            continue;
        }
        let from_old = back.get(id.as_str()).copied().unwrap_or(&id);
        if let Some(next) = retarget_text(&content, from_old, &id, &before, &after, &moved) {
            storage::write_atomic(&path, &next)?;
        }
    }
    Ok(())
}

/// Live notes (not deleted ones) with a link that resolves to note `name`
/// (an id); one hit per linking line, the note itself excluded.
#[tauri::command]
pub fn backlinks(app: AppHandle, name: String) -> Result<Vec<SearchHit>, String> {
    let index = Index::new(storage::all_notes(&app)?.into_iter().map(|n| n.id).collect());
    let trash = storage::trash_dir(&app)?;
    let mut hits = Vec::new();
    for (note, path) in link_files(&app)? {
        if note == name || path.starts_with(&trash) {
            continue;
        }
        let Ok(content) = fs::read_to_string(&path) else { continue };
        if !content.contains("[[") {
            continue;
        }
        for (i, line) in content.lines().enumerate() {
            if links_in(line).iter().any(|(_, _, t)| index.resolve(&note, t) == Some(name.as_str())) {
                hits.push(SearchHit {
                    name: note.clone(),
                    title: label_of(&note).to_string(),
                    line: i + 1,
                    snippet: line.trim().chars().take(140).collect(),
                });
            }
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index(ids: &[&str]) -> Index {
        Index::new(ids.iter().map(|s| s.to_string()).collect())
    }

    fn moved(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn resolves_like_the_editor() {
        let ix = index(&["README", "@A/README", "@A/docs/spec", "@B/README", "@B/notes/Plan", "Plan"]);
        assert_eq!(ix.resolve("@A/x", "README"), Some("@A/README")); // same project's path
        assert_eq!(ix.resolve("Loose", "README"), Some("README")); // loose note
        assert_eq!(ix.resolve("@A/x", "docs/spec"), Some("@A/docs/spec"));
        assert_eq!(ix.resolve("@B/x", "Plan"), Some("Plan")); // loose before same-name-in-project
        assert_eq!(ix.resolve("@A/x", "spec"), Some("@A/docs/spec")); // same name in the project
        assert_eq!(ix.resolve("Loose", "@b/readme"), Some("@B/README")); // ids, any case
        assert_eq!(ix.resolve("Loose", "Nope"), None);
    }

    #[test]
    fn rename_rewrites_only_links_to_that_note() {
        // @A/README → @A/Overview. B's [[README]] meant B's own README.
        let before = index(&["@A/README", "@B/README", "@A/x"]);
        let after = index(&["@A/Overview", "@B/README", "@A/x"]);
        let m = moved(&[("@A/README", "@A/Overview")]);
        let in_a = "see [[README]] and [[README|the readme]] and [[@A/README]]";
        assert_eq!(
            retarget_text(in_a, "@A/x", "@A/x", &before, &after, &m).unwrap(),
            "see [[Overview]] and [[Overview|the readme]] and [[@A/Overview]]"
        );
        assert!(retarget_text("see [[README]]", "@B/y", "@B/y", &before, &after, &m).is_none());
        assert!(retarget_text("no links, [[Missing]]", "@A/x", "@A/x", &before, &after, &m).is_none());
    }

    #[test]
    fn a_moved_note_keeps_its_own_links_pointing_home() {
        // @A/x moves to project B; its [[README]] meant A's README.
        let before = index(&["@A/README", "@B/README", "@A/x"]);
        let after = index(&["@A/README", "@B/README", "@B/x"]);
        let m = moved(&[("@A/x", "@B/x")]);
        assert_eq!(
            retarget_text("[[README]]", "@A/x", "@B/x", &before, &after, &m).unwrap(),
            "[[@A/README]]"
        );
    }

    #[test]
    fn parses_links_on_one_line_only() {
        let found: Vec<&str> = links_in("a [[One]] b [[Two|label]] [[broken\n]] [Old]").iter().map(|l| l.2).collect();
        assert_eq!(found, vec!["One", "Two"]);
    }
}
