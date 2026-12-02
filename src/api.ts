import { invoke } from "@tauri-apps/api/core";

export const SCRATCH = "scratch";

/** A note. `name` is its **id**: `Plan` (loose, notes/Plan.md),
 *  `Folder/Plan` (a folder in notes/), `@<project stem>/docs/spec` (inside a
 *  project's directory), or `scratch`. Show it with `noteLabel`. */
export type NoteMeta = {
  name: string;
  title: string;
  modified: number;
  /** First body line after the title ("" if none). */
  preview: string;
  /** Owning project's name ("" = loose). */
  project: string;
  /** Path inside its root without `.md` ("docs/spec"). */
  path: string;
};

/** Display name of a note id: its last segment. */
export const noteLabel = (id: string) => id.slice(id.lastIndexOf("/") + 1);
/** The folder part of an id ("@Web/docs" for "@Web/docs/spec"; "" for "Plan"). */
export const noteFolder = (id: string) => (id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "");
/** `@<stem>` prefix of a project note id, or "". */
export const noteRoot = (id: string) => (id.startsWith("@") ? id.split("/")[0] : "");

export type SearchHit = {
  name: string;
  title: string;
  line: number;
  snippet: string;
};

export type TagCount = {
  tag: string;
  notes: string[];
};

export type Todo = {
  text: string;
  done: boolean;
  created: string; // ISO timestamp (when added)
  deadline: string; // YYYY-MM-DD, optional; used for ordering
  subject: string; // optional grouping label
  description: string; // optional note (hidden in list, shown on board)
};

export type Settings = {
  autosave_ms: number;
  global_shortcut: string;
  hide_on_blur: boolean;
  last_note: string;
  close_to_tray: boolean;
  styled_default: boolean;
  keybindings: Record<string, string>;
  subject_colors: Record<string, string>; // subject -> swatch name (subjects.ts)
  focus_mode: boolean; // fade paragraphs other than the current one
  typewriter: boolean; // keep the typing line vertically centred
  open_tabs: string[]; // editor tabs, in order (restored on launch)
  view_only_notes: string[]; // notes locked in Viewing (read-only) mode
  zoom: number; // page zoom, 1 = 100%
};

// Notes ------------------------------------------------------------------
export const listNotes = () => invoke<NoteMeta[]>("list_notes");
export const readNote = (name: string) => invoke<string>("read_note", { name });
export const noteModified = (name: string) => invoke<number>("note_modified", { name });
export const saveNote = (name: string, content: string) =>
  invoke<void>("save_note", { name, content });
export const createNote = (name: string) => invoke<void>("create_note", { name });
export const deleteNote = (name: string) => invoke<string>("delete_note", { name });
export const duplicateNote = (name: string) => invoke<string>("duplicate_note", { name });
export const revealNote = (name: string) => invoke<void>("reveal_note", { name });

/** A finished backup: where it went, how many files, total bytes before zipping. */
export type BackupSummary = { path: string; files: number; bytes: number };
/** Zip every note, project, task, image and config file into `path`. */
export const exportBackup = (path: string, includeTrash: boolean) =>
  invoke<BackupSummary>("export_backup", { path, includeTrash });

/** What's inside a backup zip (for the confirm step). */
export type BackupInfo = {
  exported: string; // RFC 3339
  version: string;
  notes: number;
  projects: number;
  images: number;
  tasks: number;
  has_settings: boolean;
  files: number;
};
export type ImportSummary = {
  added: number;
  skipped: number;
  renamed: number;
  kept: number;
  tasks_added: number;
  snapshot: string; // zip of your data from just before the import
};
export const inspectBackup = (path: string) => invoke<BackupInfo>("inspect_backup", { path });
export const importBackup = (path: string, mode: "merge" | "replace") =>
  invoke<ImportSummary>("import_backup", { path, mode });
/** Show a file (e.g. an exported backup) in the OS file manager. */
export const revealFile = (path: string) => invoke<void>("reveal_file", { path });
/** Rename in place (`to` = new name, not a path); returns the new id. */
export const renameNote = (from: string, to: string) =>
  invoke<string>("rename_note", { from, to });
/** Create a folder (`@Web/docs`, or `Folder` in notes/). */
export const createFolder = (path: string) => invoke<void>("create_folder", { path });
/** Move a note into `dest` ("" = loose, `@Web`, `@Web/docs`); returns its new id. */
export const moveNote = (name: string, dest: string) => invoke<string>("move_note", { name, dest });
/** A folder inside a project (empty ones too); `id` = `@stem/docs`. */
export type FolderMeta = { id: string; project: string; path: string };
export const listFolders = () => invoke<FolderMeta[]>("list_folders");
/** Notes, tags and project folders in one pass (what `refreshNotes` needs). */
export const listAll = () => invoke<{ notes: NoteMeta[]; tags: TagCount[]; folders: FolderMeta[] }>("list_all");
/** Rename a folder in place; returns its new id. Notes inside follow. */
export const renameFolder = (id: string, to: string) => invoke<string>("rename_folder", { id, to });
/** Move a folder and everything in it to the trash; returns the restore id. */
export const deleteFolder = (id: string) => invoke<string>("delete_folder", { id });
/** Put a trashed folder back; returns its id. */
export const restoreFolder = (stem: string) => invoke<string>("restore_folder", { stem });
/** Absolute folder of a note (resolves its relative image links). */
export const noteDir = (name: string) => invoke<string>("note_dir", { name });
export const searchNotes = (query: string) =>
  invoke<SearchHit[]>("search_notes", { query });
export const fileText = (content: string) => invoke<string>("file_text", { content });
export const scanTags = () => invoke<TagCount[]>("scan_tags");
/** Notes linking to `name` via [[name]], one hit per linking line. */
export const backlinks = (name: string) => invoke<SearchHit[]>("backlinks", { name });
export const listTrash = () => invoke<NoteMeta[]>("list_trash");
export const restoreNote = (name: string) => invoke<string>("restore_note", { name });

// Images -----------------------------------------------------------------
export const assetsPath = () => invoke<string>("assets_path");
/** Save pasted bytes next to note `note` (its project's assets/, or the shared
 *  one); returns the link path, relative to the note. */
export const saveImage = (bytes: Uint8Array, ext: string, note = "") =>
  invoke<string>("save_image", bytes, { headers: { ext, note: encodeURIComponent(note) } });
/** Copy a picked image in; with `note`, beside that note (see saveImage), else
 *  the shared assets/ (project logos). */
export const importImage = (path: string, note?: string) =>
  invoke<string>("import_image", { path, note: note ?? null });
// Project gallery: screenshots in <project dir>/gallery/ ----------------------
export type GalleryImage = { file: string; path: string; bytes: number; modified: number };
/** The project's gallery pictures, newest first. */
export const listGallery = (project: string) => invoke<GalleryImage[]>("list_gallery", { project });
/** Save pasted image bytes into the project's gallery. */
export const saveGalleryImage = (project: string, bytes: Uint8Array, ext: string) =>
  invoke<GalleryImage>("save_gallery_image", bytes, { headers: { ext, project: encodeURIComponent(project) } });
/** Copy pictures picked from disk into the project's gallery. */
export const importGalleryImages = (project: string, paths: string[]) =>
  invoke<GalleryImage[]>("import_gallery_images", { project, paths });
/** Trash one gallery picture; returns its trash id (undo = restoreImage). */
export const trashGalleryImage = (project: string, file: string) =>
  invoke<string>("trash_gallery_image", { project, file });
export const unusedImages = () => invoke<number>("unused_images");
export const cleanUnusedImages = () => invoke<number>("clean_unused_images");

// Storage organizer --------------------------------------------------------
export type NoteInfo = {
  name: string;
  title: string;
  bytes: number;
  words: number;
  images: number;
  modified: number;
  protected: boolean;
};
export type ImageInfo = {
  file: string;
  bytes: number;
  modified: number;
  used_by: string[]; // live notes linking it
  used_in_trash: number; // deleted notes linking it
  used_by_projects: string[]; // projects using it as their logo
};
/** A live project's footprint: its file + logo + linked notes. */
export type ProjectInfo = { name: string; bytes: number; modified: number };
export type TrashItem = {
  kind: "note" | "image" | "project" | "folder" | "task";
  id: string; // restore id: note stem / image file / project folder / folder trash name / "<stamp>#<n>" task
  title: string;
  detail: string; // project: "3 tasks"; task: its subject
  bytes: number;
  modified: number;
};
export type StorageReport = { notes: NoteInfo[]; images: ImageInfo[]; projects: ProjectInfo[]; trash: TrashItem[] };
export type NoteText = { name: string; content: string };

export const storageReport = () => invoke<StorageReport>("storage_report");
/** Move images into assets/.trash; returns their trash names (for undo). */
export const trashImages = (files: string[]) => invoke<string[]>("trash_images", { files });
export const restoreImage = (id: string) => invoke<string>("restore_image", { id });
/** Permanently delete trashed items; returns bytes freed. */
export const deleteForever = (items: { kind: string; id: string }[]) =>
  invoke<number>("delete_forever", { items });
export const emptyTrash = () => invoke<number>("empty_trash");
/** Strip #tag from every note; returns each changed note's previous text. */
export const removeTag = (tag: string) => invoke<NoteText[]>("remove_tag", { tag });

// Projects ---------------------------------------------------------------
/** A to-do subject promoted with a page (projects/<slug>.md) and a directory:
 *  its own notes/<stem>/ or a linked folder on disk. Its notes are the .md
 *  files in that directory; its tasks (subject = `name`) live in its TASKS.md. */
export type Project = {
  name: string;
  logo: string; // ../assets/<file>, or ""
  created: string; // YYYY-MM-DD
  goal: string;
  description: string;
  notes: string[]; // legacy, migrated into the folder; always [] now
  /** Linked folder on disk; "" = its own folder in dotMD's data. */
  folder: string;
  modified: number; // file mtime, unix secs (read-only)
  stem: string; // file stem: its notes' ids start with `@<stem>/` (read-only)
  dir: string; // absolute directory (read-only)
};
export const listProjects = () => invoke<Project[]>("list_projects");
/** `folder` links an existing folder; omitted = a new folder in dotMD. */
export const createProject = (name: string, folder = "") =>
  invoke<Project>("create_project", { name, folder: folder || null });
/** Link the project to a folder on disk (its notes move there). */
export const linkProjectFolder = (name: string, folder: string) =>
  invoke<void>("link_project_folder", { name, folder });
/** Go back to a folder in dotMD's data (the linked folder stays as it is). */
export const unlinkProjectFolder = (name: string) => invoke<void>("unlink_project_folder", { name });
export const updateProject = (project: Project) => invoke<void>("update_project", { project });
/** Returns the trash stem of a merged-away project file ("" if none). */
export const renameProject = (from: string, to: string) =>
  invoke<string>("rename_project", { from, to });
/** Trash a project (trash/projects/<folder>/) with its tasks and colour; returns the folder. */
export const deleteProject = (name: string, tasks: Todo[] = [], colour = "") =>
  invoke<string>("delete_project", { name, tasks, colour });
/** Restore a trashed project; hands back the tasks + colour that were deleted with it. */
export const restoreProject = (stem: string) =>
  invoke<{ tasks: Todo[]; colour: string }>("restore_project", { stem });
/** Keep deleted tasks in trash/tasks.md; returns the group stamp (for Undo). */
export const trashTasks = (tasks: Todo[]) => invoke<string>("trash_tasks", { tasks });
export const untrashTasks = (stamp: string) => invoke<void>("untrash_tasks", { stamp });
/** Take tasks out of the trash ("<stamp>#<n>" ids); the caller appends them. */
export const restoreTasks = (ids: string[]) => invoke<Todo[]>("restore_tasks", { ids });
/** The project's directory (created if needed). */
export const projectFolder = (name: string) => invoke<string>("project_folder", { name });
export const openProjectFolder = (name: string) => invoke<void>("open_project_folder", { name });
/** Open the system terminal (Windows Terminal / cmd, or the Linux desktop's) in the project's folder. */
export const openProjectTerminal = (name: string) => invoke<void>("open_project_terminal", { name });
/** Re-match project folders and front matter; true if anything moved or was linked. */
export const syncProjectFolders = () => invoke<boolean>("sync_project_folders");

// To-dos -----------------------------------------------------------------
export const loadTodos = () => invoke<Todo[]>("load_todos");
export const saveTodos = (todos: Todo[]) => invoke<void>("save_todos", { todos });

// Config -----------------------------------------------------------------
export const loadSettings = () => invoke<Settings>("load_settings");
export const saveSettings = (settings: Settings) =>
  invoke<void>("save_settings", { settings });
export const loadTheme = () => invoke<string>("load_theme");
export const saveTheme = (css: string) => invoke<void>("save_theme", { css });

// Project files (Overview → Files "All files", README, previews) ----------
export type FileEntry = { name: string; rel: string; dir: boolean; bytes: number; modified: number };
/** One folder of the project (`rel` "" = its top), .gitignore respected in a repo. */
export const listProjectDir = (project: string, rel: string) =>
  invoke<FileEntry[]>("list_project_dir", { project, rel });
export type TextFile = { text: string; bytes: number; truncated: boolean; binary: boolean; path: string };
export const readProjectFile = (project: string, rel: string) =>
  invoke<TextFile>("read_project_file", { project, rel });
export type Readme = { name: string; path: string; dir: string; text: string };
export const projectReadme = (project: string) => invoke<Readme | null>("project_readme", { project });
/** Writes a starter README.md; returns its note id. */
export const createReadme = (project: string) => invoke<string>("create_readme", { project });
export const projectFilePath = (project: string, rel: string) =>
  invoke<string>("project_file_path", { project, rel });
export const openProjectFile = (project: string, rel: string) =>
  invoke<void>("open_project_file", { project, rel });
/** Windows' "Open with" app chooser. */
export const openProjectFileWith = (project: string, rel: string) =>
  invoke<void>("open_project_file_with", { project, rel });
export const revealProjectFile = (project: string, rel: string) =>
  invoke<void>("reveal_project_file", { project, rel });
/** http(s) / mailto links, in the browser. */
export const openUrl = (url: string) => invoke<void>("open_url", { url });

// Git (system git; only clone touches the network) ------------------------
export type GitInfo = { installed: boolean; repo: boolean; branch: string; commits: number; remote: string; last: number };
export type GitCommit = { hash: string; short: string; author: string; email: string; time: number; subject: string };
export type ChangedFile = { path: string; old_path: string; status: string; added: number; deleted: number; binary: boolean };
export type CommitDetail = GitCommit & {
  parents: string[];
  message: string;
  files: ChangedFile[];
  patch: string;
  truncated: boolean;
};
export const gitInfo = (project: string) => invoke<GitInfo>("git_info", { project });
export const gitInit = (project: string) => invoke<void>("git_init", { project });
export const gitLog = (project: string, skip: number, limit: number) =>
  invoke<GitCommit[]>("git_log", { project, skip, limit });
export const gitCommit = (project: string, hash: string) => invoke<CommitDetail>("git_commit", { project, hash });
/** Clone into `<parent>/<name>`; progress arrives as `git-clone-progress` {id, line}. Resolves with the folder. */
export const gitClone = (id: number, url: string, parent: string, name: string) =>
  invoke<string>("git_clone", { id, url, parent, name });
export const gitCloneCancel = (id: number) => invoke<void>("git_clone_cancel", { id });
export const gitRepoName = (url: string) => invoke<string>("git_repo_name", { url });
