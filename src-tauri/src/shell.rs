use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WebviewWindow,
};

/// The warm, always-alive main window. Summoning never cold-starts; it just
/// shows this window and focuses it.
pub fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main")
}

pub fn show_window(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

#[allow(dead_code)] // kept as part of the window-control surface
pub fn hide_window(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.hide();
    }
}

/// Global-shortcut / tray-click behavior: visible+focused → hide, otherwise
/// show. One gesture is both summon and dismiss. Returns `true` when it showed
/// the window (so callers can land the summon on the scratch note).
pub fn toggle_window(app: &AppHandle) -> bool {
    if let Some(w) = main_window(app) {
        let visible = w.is_visible().unwrap_or(false);
        let focused = w.is_focused().unwrap_or(false);
        if visible && focused {
            let _ = w.hide();
            false
        } else {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
            true
        }
    } else {
        false
    }
}

/// System tray with Open / Quit and left-click-to-toggle.
pub fn build_tray(app: &AppHandle) -> Result<(), String> {
    let open = MenuItem::with_id(app, "open", "Open dotMD", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let menu = Menu::with_items(app, &[&open, &quit]).map_err(|e| e.to_string())?;

    TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("dotMD")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                ..
            } = event
            {
                toggle_window(tray.app_handle());
            }
        })
        .build(app)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Open the system terminal in `dir`, as its own window.
/// Windows: Windows Terminal (`wt -d`) when installed, else a new cmd console.
/// Linux: `$TERMINAL`, then the common terminals, whichever exists.
pub fn open_terminal(dir: &std::path::Path) -> Result<(), String> {
    use std::process::Command;
    if !dir.is_dir() {
        return Err("Folder not found".into());
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        if Command::new("wt.exe").arg("-d").arg(dir).spawn().is_ok() {
            return Ok(());
        }
        Command::new("cmd.exe")
            .current_dir(dir)
            .creation_flags(CREATE_NEW_CONSOLE)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Couldn't open a terminal: {e}"))
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-a", "Terminal"])
            .arg(dir)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Couldn't open a terminal: {e}"))
    }

    #[cfg(target_os = "linux")]
    {
        // (program, flag that takes the folder; "" = rely on the working dir)
        let mut tries: Vec<(String, &str)> = Vec::new();
        if let Some(t) = std::env::var_os("TERMINAL").and_then(|t| t.into_string().ok()) {
            if !t.trim().is_empty() {
                tries.push((t, ""));
            }
        }
        for (prog, flag) in [
            ("x-terminal-emulator", ""),
            ("gnome-terminal", "--working-directory="),
            ("kgx", "--working-directory="),
            ("ptyxis", "--working-directory="),
            ("konsole", "--workdir"),
            ("xfce4-terminal", "--working-directory="),
            ("kitty", "--directory"),
            ("alacritty", "--working-directory"),
            ("wezterm", ""),
            ("foot", ""),
            ("xterm", ""),
        ] {
            tries.push((prog.to_string(), flag));
        }
        for (prog, flag) in tries {
            let mut cmd = Command::new(&prog);
            cmd.current_dir(dir);
            if flag.ends_with('=') {
                cmd.arg(format!("{flag}{}", dir.display()));
            } else if !flag.is_empty() {
                cmd.arg(flag).arg(dir);
            }
            // The XWayland switch in main.rs is for dotMD's own window only.
            if std::env::var_os("DOTMD_SET_GDK_BACKEND").is_some() {
                cmd.env_remove("GDK_BACKEND").env_remove("DOTMD_SET_GDK_BACKEND");
            }
            if cmd.spawn().is_ok() {
                return Ok(());
            }
        }
        Err("No terminal found. Set the TERMINAL environment variable to your terminal's command.".into())
    }
}
