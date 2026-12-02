//! To-dos. Loose tasks live in `todo.md`; a project's tasks live in its own
//! folder's `TASKS.md` (so an AI tool working in that folder can read them
//! and tick them off). The frontend sees one list: `load_todos` merges them
//! (a TASKS.md task's subject is its project), `save_todos` splits them again.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

#[derive(Serialize, Deserialize, Clone)]
pub struct Todo {
    pub text: String,
    pub done: bool,
    /// ISO timestamp when the item was added.
    #[serde(default)]
    pub created: String,
    /// Optional deadline (YYYY-MM-DD) used for ordering.
    #[serde(default)]
    pub deadline: String,
    /// Optional subject, shown inline as `[subject]` and used to group the board.
    #[serde(default)]
    pub subject: String,
    /// Optional longer note. Hidden in the list; shown on the board.
    #[serde(default)]
    pub description: String,
}

fn todo_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::storage::data_dir(app)?.join("todo.md"))
}

/// Parse `todo.md`. Lines that aren't checkbox items are ignored (not lost —
/// they just aren't shown as to-dos), so a hand-edited file never crashes us.
pub(crate) fn parse(content: &str) -> Vec<Todo> {
    let mut todos = Vec::new();
    for line in content.lines() {
        let t = line.trim();
        let rest = t
            .strip_prefix("- [ ] ")
            .map(|r| (false, r))
            .or_else(|| t.strip_prefix("- [x] ").map(|r| (true, r)))
            .or_else(|| t.strip_prefix("- [X] ").map(|r| (true, r)));
        if let Some((done, body)) = rest {
            let (text_part, created, deadline, description) = split_meta(body.trim());
            let (subject, text) = split_subject(&text_part);
            todos.push(Todo {
                text,
                done,
                created,
                deadline,
                subject,
                description,
            });
        }
    }
    todos
}

/// Split a trailing `<!--created|deadline|description-->` marker off the item
/// text. Older markers with fewer fields degrade gracefully.
fn split_meta(body: &str) -> (String, String, String, String) {
    if let Some(start) = body.rfind("<!--") {
        if let Some(end) = body[start..].find("-->") {
            let meta = body[start + 4..start + end].trim();
            let text = body[..start].trim().to_string();
            // splitn(3): description is the remainder, so it may contain '|'.
            let mut parts = meta.splitn(3, '|');
            let created = parts.next().unwrap_or("").trim().to_string();
            let deadline = parts.next().unwrap_or("").trim().to_string();
            let description = decode(parts.next().unwrap_or("").trim());
            return (text, created, deadline, description);
        }
    }
    (body.to_string(), String::new(), String::new(), String::new())
}

/// Pull a leading `[subject]` off the visible text.
fn split_subject(text: &str) -> (String, String) {
    let t = text.trim();
    if t.starts_with('[') {
        if let Some(end) = t.find(']') {
            let subject = t[1..end].trim().to_string();
            let name = t[end + 1..].trim().to_string();
            return (subject, name);
        }
    }
    (String::new(), t.to_string())
}

// Keep the description safe inside an HTML comment (no newlines, no `-->`).
fn encode(s: &str) -> String {
    s.replace('\n', "\\n").replace("-->", "--&gt;")
}
fn decode(s: &str) -> String {
    s.replace("--&gt;", "-->").replace("\\n", "\n")
}

pub(crate) fn render(todos: &[Todo]) -> String {
    let mut out = String::new();
    for t in todos {
        let box_ = if t.done { "x" } else { " " };
        let text = if t.subject.is_empty() {
            t.text.clone()
        } else {
            format!("[{}] {}", t.subject, t.text)
        };
        if t.created.is_empty() && t.deadline.is_empty() && t.description.is_empty() {
            out.push_str(&format!("- [{}] {}\n", box_, text));
        } else {
            out.push_str(&format!(
                "- [{}] {} <!--{}|{}|{}-->\n",
                box_,
                text,
                t.created,
                t.deadline,
                encode(&t.description)
            ));
        }
    }
    out
}

/// A project's TASKS.md: a heading, a one-line explanation, then the same
/// checkbox lines as todo.md minus the `[subject]` (the file says which
/// project it is).
pub(crate) fn render_project(name: &str, todos: &[Todo]) -> String {
    let plain: Vec<Todo> = todos.iter().cloned().map(|t| Todo { subject: String::new(), ..t }).collect();
    format!(
        "# Tasks · {name}\n\n<!-- Kept in sync by dotMD (To-do, Board, Calendar). One task per line: \"- [ ] title\", ticked with [x]. The comment at the end of a line holds created|due date|notes. -->\n\n{}",
        render(&plain)
    )
}

/// Tasks in a project's TASKS.md; the text is taken as written (no
/// `[subject]` split: "[WIP] fix" stays a title) and the subject is the project.
pub(crate) fn parse_project(content: &str, project: &str) -> Vec<Todo> {
    let mut out = Vec::new();
    for line in content.lines() {
        let t = line.trim();
        let rest = t
            .strip_prefix("- [ ] ")
            .map(|r| (false, r))
            .or_else(|| t.strip_prefix("- [x] ").map(|r| (true, r)))
            .or_else(|| t.strip_prefix("- [X] ").map(|r| (true, r)));
        if let Some((done, body)) = rest {
            let (text, created, deadline, description) = split_meta(body.trim());
            out.push(Todo { text, done, created, deadline, subject: project.to_string(), description });
        }
    }
    out
}

fn write_if_changed(path: &std::path::Path, text: &str) -> Result<(), String> {
    if fs::read_to_string(path).map(|old| old == text).unwrap_or(false) {
        return Ok(()); // unchanged: don't wake the watcher
    }
    let mut tmp = path.to_path_buf();
    tmp.set_extension("md.tmp");
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn load_todos(app: AppHandle) -> Result<Vec<Todo>, String> {
    let path = todo_path(&app)?;
    let mut todos = if path.exists() {
        parse(&fs::read_to_string(&path).map_err(|e| e.to_string())?)
    } else {
        Vec::new()
    };
    for d in crate::projects::dirs(&app)? {
        let file = d.dir.join(crate::storage::TASKS_FILE);
        if let Ok(text) = fs::read_to_string(&file) {
            todos.extend(parse_project(&text, &d.name));
        }
    }
    Ok(todos)
}

/// Split the list: each project's tasks into its folder's TASKS.md, the rest
/// into todo.md. A linked folder that's missing (unplugged drive) keeps its
/// tasks in todo.md until it's back.
#[tauri::command]
pub fn save_todos(app: AppHandle, todos: Vec<Todo>) -> Result<(), String> {
    let dirs = crate::projects::dirs(&app)?;
    let homes: HashMap<&str, &crate::projects::ProjectDir> = dirs
        .iter()
        .filter(|d| !d.external || d.dir.is_dir())
        .map(|d| (d.name.as_str(), d))
        .collect();
    let mut loose = Vec::new();
    let mut by: HashMap<&str, Vec<Todo>> = HashMap::new();
    for t in &todos {
        match homes.get(t.subject.as_str()) {
            Some(d) => by.entry(d.name.as_str()).or_default().push(t.clone()),
            None => loose.push(t.clone()),
        }
    }
    write_if_changed(&todo_path(&app)?, &render(&loose))?;
    for d in homes.values() {
        let tasks = by.remove(d.name.as_str()).unwrap_or_default();
        let file = d.dir.join(crate::storage::TASKS_FILE);
        if tasks.is_empty() && !file.exists() {
            continue; // no tasks, no file
        }
        fs::create_dir_all(&d.dir).map_err(|e| e.to_string())?;
        write_if_changed(&file, &render_project(&d.name, &tasks))?;
    }
    Ok(())
}

/// Re-split the tasks after projects change (created, renamed, linked…), so
/// each lands in the right file. Also the one-time move of older builds'
/// project tasks out of todo.md.
pub fn resync(app: &AppHandle) -> Result<(), String> {
    let todos = load_todos(app.clone())?;
    save_todos(app.clone(), todos)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips() {
        let todos = vec![
            Todo {
                text: "write plan".into(),
                done: false,
                created: "2026-10-23T10:00:00Z".into(),
                deadline: "2026-10-30".into(),
                subject: "Project 1".into(),
                description: "the cheap .dev one".into(),
            },
            Todo {
                text: "ship it".into(),
                done: true,
                created: String::new(),
                deadline: String::new(),
                subject: String::new(),
                description: String::new(),
            },
        ];
        let parsed = parse(&render(&todos));
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].text, "write plan");
        assert_eq!(parsed[0].subject, "Project 1");
        assert_eq!(parsed[0].description, "the cheap .dev one");
        assert_eq!(parsed[0].deadline, "2026-10-30");
        assert!(!parsed[0].done);
        assert!(parsed[1].done);
        assert_eq!(parsed[1].subject, "");
    }

    #[test]
    fn description_survives_special_chars() {
        let todos = vec![Todo {
            text: "x".into(),
            done: false,
            created: String::new(),
            deadline: String::new(),
            subject: String::new(),
            description: "a | b\nsecond line -->".into(),
        }];
        let parsed = parse(&render(&todos));
        assert_eq!(parsed[0].description, "a | b\nsecond line -->");
    }

    #[test]
    fn tolerates_junk_lines() {
        let input = "- [ ] a\n\nrandom text\n- [X] b\n## heading\n";
        let todos = parse(input);
        assert_eq!(todos.len(), 2);
        assert!(todos[1].done);
    }

    #[test]
    fn splits_subject_prefix() {
        let (subject, name) = split_subject("[Project 1] Buy domain");
        assert_eq!(subject, "Project 1");
        assert_eq!(name, "Buy domain");

        let (subject, name) = split_subject("No subject here");
        assert_eq!(subject, "");
        assert_eq!(name, "No subject here");
    }

    #[test]
    fn project_file_round_trips_without_subject_prefix() {
        let todos = vec![Todo {
            text: "[WIP] write spec".into(),
            done: true,
            created: "2026-11-16T10:00:00Z".into(),
            deadline: "2026-11-20".into(),
            subject: "Web".into(),
            description: "see docs/".into(),
        }];
        let text = render_project("Web", &todos);
        assert!(text.starts_with("# Tasks · Web"));
        assert!(text.contains("- [x] [WIP] write spec <!--"));
        let back = parse_project(&text, "Web");
        assert_eq!(back.len(), 1);
        assert_eq!(back[0].text, "[WIP] write spec");
        assert_eq!(back[0].subject, "Web");
        assert_eq!(back[0].deadline, "2026-11-20");
        assert!(back[0].done);
    }

    #[test]
    fn legacy_two_field_marker() {
        let todos = parse("- [ ] old <!--2026-10-23T10:00:00Z|2026-11-01-->\n");
        assert_eq!(todos[0].created, "2026-10-23T10:00:00Z");
        assert_eq!(todos[0].deadline, "2026-11-01");
        assert_eq!(todos[0].description, "");
    }
}
