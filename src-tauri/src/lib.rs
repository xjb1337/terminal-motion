pub mod cli_catalog;
pub mod clipboard;
pub mod conpty;
pub mod env;
pub mod history;
pub mod pty;
pub mod resources;
pub mod window_state;
pub mod workspace;

use cli_catalog::{CatalogItemResponse, CLI_CATALOG};
use env::{
    encode_ps_command, find_cli, home_dir, is_directory, powershell_exe, read_cli_version,
    EnvCache, ShellSummary, ShellsResponse, CREATE_NO_WINDOW,
};
use history::{read_git_branch, scan_all_history, HistoryResponse};
use pty::{SessionManager, StartRequest};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::webview::PageLoadEvent;
use tauri::window::Color;
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, Theme, UserAttentionType, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use window_state::{
    apply_windows_styling, apply_windows_theme, read_window_state, save_window_state,
    valid_window_coord, WindowState,
};
use workspace::{branches, create_project, release_versions, switch_branch, CreateProjectArgs};

pub struct AppState {
    pub env_cache: EnvCache,
    pub sessions: SessionManager,
    pub last_normal_bounds: Mutex<WindowState>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            env_cache: EnvCache::default(),
            sessions: SessionManager::default(),
            last_normal_bounds: Mutex::new(read_window_state()),
        }
    }
}

#[tauri::command]
async fn motion_catalog(state: State<'_, AppState>) -> Result<Vec<CatalogItemResponse>, String> {
    let env = state.env_cache.terminal_environment(true).await;
    let mut handles = Vec::new();

    for item in CLI_CATALOG {
        let env = env.clone();
        handles.push(tokio::spawn(async move {
            let file = find_cli(item.command, &env);
            let version = match &file {
                Some(path) => read_cli_version(path, item.version_args, &env).await,
                None => String::new(),
            };
            CatalogItemResponse {
                id: item.id.to_string(),
                name: item.name.to_string(),
                command: item.command.to_string(),
                mark: item.mark.to_string(),
                color: item.color.to_string(),
                rgb: item.rgb,
                tagline: item.tagline.to_string(),
                install_command: item.install_command.to_string(),
                update_command: item.update_command.to_string(),
                installed: file.is_some(),
                path: file.unwrap_or_default(),
                version,
            }
        }));
    }

    let mut results = Vec::with_capacity(CLI_CATALOG.len());
    for handle in handles {
        if let Ok(entry) = handle.await {
            results.push(entry);
        }
    }
    Ok(results)
}

#[tauri::command]
async fn motion_shells(state: State<'_, AppState>) -> Result<ShellsResponse, String> {
    let detected = state.env_cache.detect_shells(true).await;
    Ok(ShellsResponse {
        home_dir: home_dir(),
        shells: detected
            .into_iter()
            .map(|s| ShellSummary {
                id: s.id,
                label: s.label,
                short_label: s.short_label,
            })
            .collect(),
    })
}

#[tauri::command]
async fn motion_history() -> Result<HistoryResponse, String> {
    let home = PathBuf::from(home_dir());
    tokio::task::spawn_blocking(move || scan_all_history(&home))
        .await
        .map_err(|_| "历史记录扫描失败。".to_string())
}

#[tauri::command]
async fn motion_git_branches(dirs: Vec<String>) -> Result<HashMap<String, String>, String> {
    let mut seen = HashSet::new();
    let unique: Vec<String> = dirs
        .into_iter()
        .filter(|d| !d.trim().is_empty())
        .filter(|d| seen.insert(d.clone()))
        .take(30)
        .collect();

    tokio::task::spawn_blocking(move || {
        unique
            .into_iter()
            .map(|dir| {
                let branch = read_git_branch(&dir);
                (dir, branch)
            })
            .collect()
    })
    .await
    .map_err(|_| "Git 分支读取失败。".to_string())
}

#[tauri::command]
async fn motion_pick_directory(app: AppHandle, default_path: String) -> Result<Value, String> {
    let start_dir = if is_directory(&default_path) {
        PathBuf::from(default_path)
    } else {
        PathBuf::from(home_dir())
    };
    let picked = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("添加项目目录")
            .set_directory(start_dir)
            .blocking_pick_folder()
    })
    .await
    .map_err(|_| "无法打开目录选择框。".to_string())?;

    match picked.and_then(|fp| fp.into_path().ok()) {
        Some(path) => Ok(json!({
            "canceled": false,
            "path": path.to_string_lossy().into_owned()
        })),
        None => Ok(json!({ "canceled": true })),
    }
}

#[tauri::command]
async fn motion_workspace(
    state: State<'_, AppState>,
    action: String,
    args: Value,
) -> Result<Value, String> {
    let outcome: Result<Value, String> = match action.as_str() {
        "resources" => {
            let cwd = args
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let cli = args
                .get("cli")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            tokio::task::spawn_blocking(move || resources::project_resources(&cwd, &cli))
                .await
                .map_err(|_| "无法读取项目资源。".to_string())
                .and_then(|res| res)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }
        "versions" => {
            let ids: Vec<String> = args
                .get("ids")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let map = release_versions(ids).await;
            serde_json::to_value(map).map_err(|e| e.to_string())
        }
        "create" => {
            let mut env = state.env_cache.terminal_environment(false).await;
            let mut git = find_cli("git", &env);
            if git.is_none() {
                env = state.env_cache.terminal_environment(true).await;
                git = find_cli("git", &env);
            }
            let parsed: CreateProjectArgs =
                serde_json::from_value(args).map_err(|_| "项目参数无效。".to_string())?;
            create_project(git.as_deref(), parsed, Some(&env))
                .await
                .map(Value::from)
        }
        "branches" => {
            let mut env = state.env_cache.terminal_environment(false).await;
            let mut git = find_cli("git", &env);
            if git.is_none() {
                env = state.env_cache.terminal_environment(true).await;
                git = find_cli("git", &env);
            }
            let cwd = args.get("cwd").and_then(Value::as_str).unwrap_or("");
            branches(git.as_deref(), cwd, Some(&env))
                .await
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }
        "switch" => {
            let mut env = state.env_cache.terminal_environment(false).await;
            let mut git = find_cli("git", &env);
            if git.is_none() {
                env = state.env_cache.terminal_environment(true).await;
                git = find_cli("git", &env);
            }
            let cwd = args.get("cwd").and_then(Value::as_str).unwrap_or("");
            let ref_spec = args.get("ref").and_then(Value::as_str).unwrap_or("");
            switch_branch(git.as_deref(), cwd, ref_spec, Some(&env))
                .await
                .map(Value::from)
        }
        _ => Err("未知操作。".to_string()),
    };

    match outcome {
        Ok(value) => Ok(json!({ "value": value })),
        Err(error) => Ok(json!({ "error": error })),
    }
}

#[tauri::command]
async fn motion_start(
    app: AppHandle,
    state: State<'_, AppState>,
    details: StartRequest,
) -> Result<Value, String> {
    Ok(state
        .sessions
        .start_session(app, &state.env_cache, details)
        .await)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotifyPayload {
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    session_id: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThemePayload {
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    bg: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    symbol_color: Option<String>,
}

fn sanitize_notification_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

fn parse_hex_color(raw: &str) -> Option<Color> {
    let hex = raw.trim().strip_prefix('#')?;
    if hex.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
    let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
    let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
    Some(Color(r, g, b, 255))
}

fn position_visible_on_monitors(
    window: &tauri::WebviewWindow,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> bool {
    if !valid_window_coord(x) || !valid_window_coord(y) {
        return false;
    }
    let Ok(monitors) = window.available_monitors() else {
        return false;
    };
    if monitors.is_empty() {
        return false;
    }
    let w = width as f64;
    let h = (height as f64).min(80.0);
    let x1 = x as f64;
    let y1 = y as f64;
    let x2 = x1 + w;
    let y2 = y1 + h;

    monitors.iter().any(|m| {
        let scale = m.scale_factor().max(0.5);
        let mp = m.position();
        let ms = m.size();
        let mx1 = (mp.x as f64) / scale;
        let my1 = (mp.y as f64) / scale;
        let mx2 = mx1 + (ms.width as f64) / scale;
        let my2 = my1 + (ms.height as f64) / scale;
        let overlap_w = (x2.min(mx2) - x1.max(mx1)).max(0.0);
        let overlap_h = (y2.min(my2) - y1.max(my1)).max(0.0);
        overlap_w >= 80.0 && overlap_h >= 24.0
    })
}

#[tauri::command]
async fn motion_input(state: State<'_, AppState>, id: u64, data: String) -> Result<(), String> {
    state.sessions.write_input(id, data);
    Ok(())
}

#[tauri::command]
async fn motion_paste_clipboard(state: State<'_, AppState>, id: u64) -> Result<Value, String> {
    Ok(state.sessions.paste_clipboard(id).await)
}

#[tauri::command]
fn motion_resize(state: State<'_, AppState>, id: u64, cols: i64, rows: i64) {
    state.sessions.resize(id, cols, rows);
}

#[tauri::command]
fn motion_close(state: State<'_, AppState>, id: u64) {
    state.sessions.close_session(id);
}

#[tauri::command]
fn motion_acknowledge_output(state: State<'_, AppState>, id: u64, bytes: usize) {
    state.sessions.acknowledge_output(id, bytes);
}

#[tauri::command]
async fn motion_notify(app: AppHandle, payload: NotifyPayload) -> Result<Value, String> {
    let title = sanitize_notification_text(&payload.title, 120);
    let body = sanitize_notification_text(&payload.body, 300);
    let title = if title.is_empty() {
        "Terminal Motion".to_string()
    } else {
        title
    };
    let session_id = payload.session_id;

    if let Some(window) = app.get_webview_window("main") {
        let focused = window.is_focused().unwrap_or(false);
        if !focused {
            let _ = window.request_user_attention(Some(UserAttentionType::Informational));
        }
    }

    #[cfg(windows)]
    {
        let app_handle = app.clone();
        tokio::spawn(async move {
            let ps_script = r#"
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$title = [System.Security.SecurityElement]::Escape($env:TM_NOTIFY_TITLE)
$body = [System.Security.SecurityElement]::Escape($env:TM_NOTIFY_BODY)
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml("<toast><visual><binding template='ToastText02'><text id='1'>$title</text><text id='2'>$body</text></binding></visual></toast>")
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$null = Register-ObjectEvent -InputObject $toast -EventName Activated -SourceIdentifier 'TmToastActivated'
$null = Register-ObjectEvent -InputObject $toast -EventName Dismissed -SourceIdentifier 'TmToastDismissed'
$aumid = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)
$ev = Wait-Event -Timeout 20
if ($ev -and $ev.SourceIdentifier -eq 'TmToastActivated') {
  [Console]::WriteLine('TM_TOAST_CLICKED')
}
"#;
            let mut cmd = tokio::process::Command::new(powershell_exe());
            cmd.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-EncodedCommand",
                &encode_ps_command(ps_script),
            ])
            .env("TM_NOTIFY_TITLE", &title)
            .env("TM_NOTIFY_BODY", &body)
            .kill_on_drop(true)
            .creation_flags(CREATE_NO_WINDOW);

            if let Ok(Ok(output)) =
                tokio::time::timeout(Duration::from_secs(25), cmd.output()).await
            {
                let stdout = String::from_utf8_lossy(&output.stdout);
                if stdout.contains("TM_TOAST_CLICKED") {
                    if let Some(window) = app_handle.get_webview_window("main") {
                        let _ = window.unminimize();
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                    if let Some(sid) = session_id {
                        let _ = app_handle.emit("motion:focus-session", json!({ "sessionId": sid }));
                    }
                }
            }
        });
    }

    Ok(json!({ "ok": true }))
}

#[tauri::command]
fn motion_set_theme(app: AppHandle, payload: ThemePayload) -> Result<Value, String> {
    if let Some(window) = app.get_webview_window("main") {
        let is_light = matches!(payload.mode.as_deref(), Some("light"));
        let _ = window.set_theme(Some(if is_light { Theme::Light } else { Theme::Dark }));
        apply_windows_theme(&window, !is_light);
        if let Some(bg) = payload.bg.as_deref().and_then(parse_hex_color) {
            let _ = window.set_background_color(Some(bg));
        }
    }
    Ok(json!({ "ok": true }))
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .on_page_load(|window, payload| {
            if matches!(payload.event(), PageLoadEvent::Started) {
                let state = window.state::<AppState>();
                state.sessions.close_all();
            }
        })
        .setup(|app| {
            std::thread::spawn(|| {
                clipboard::cleanup_stale_image_dirs(Duration::from_secs(3600));
            });

            if let Some(window) = app.get_webview_window("main") {
                let saved = read_window_state();
                let _ = window.set_size(LogicalSize::new(saved.width as f64, saved.height as f64));
                if let (Some(x), Some(y)) = (saved.x, saved.y) {
                    if position_visible_on_monitors(&window, x, y, saved.width, saved.height) {
                        let _ = window.set_position(LogicalPosition::new(x as f64, y as f64));
                    }
                }
                apply_windows_styling(&window);
                if saved.maximized {
                    let _ = window.maximize();
                }
                let _ = window.show();

                let app_handle = app.handle().clone();
                let win_clone = window.clone();
                window.on_window_event(move |event| {
                    let state = app_handle.state::<AppState>();
                    match event {
                        WindowEvent::Resized(physical) => {
                            let is_max = win_clone.is_maximized().unwrap_or(false);
                            let is_min = win_clone.is_minimized().unwrap_or(false);
                            if !is_max && !is_min {
                                let scale = win_clone.scale_factor().unwrap_or(1.0);
                                let logical = physical.to_logical::<f64>(scale);
                                let w = logical.width.round() as u32;
                                let h = logical.height.round() as u32;
                                if (820..=3840).contains(&w) && (620..=2160).contains(&h) {
                                    if let Ok(mut guard) = state.last_normal_bounds.lock() {
                                        guard.width = w;
                                        guard.height = h;
                                    }
                                }
                            }
                            if !is_min {
                                if let Ok(mut guard) = state.last_normal_bounds.lock() {
                                    guard.maximized = is_max;
                                }
                            }
                        }
                        WindowEvent::Moved(physical) => {
                            let is_max = win_clone.is_maximized().unwrap_or(false);
                            let is_min = win_clone.is_minimized().unwrap_or(false);
                            if !is_max && !is_min {
                                let scale = win_clone.scale_factor().unwrap_or(1.0);
                                let logical = physical.to_logical::<f64>(scale);
                                let x = logical.x.round() as i32;
                                let y = logical.y.round() as i32;
                                if valid_window_coord(x) && valid_window_coord(y) {
                                    if let Ok(mut guard) = state.last_normal_bounds.lock() {
                                        guard.x = Some(x);
                                        guard.y = Some(y);
                                    }
                                }
                            }
                        }
                        WindowEvent::CloseRequested { .. } => {
                            let is_max = win_clone.is_maximized().unwrap_or(false);
                            let is_min = win_clone.is_minimized().unwrap_or(false);
                            if let Ok(mut guard) = state.last_normal_bounds.lock() {
                                if !is_min {
                                    guard.maximized = is_max;
                                }
                                save_window_state(&guard);
                            }
                            state.sessions.close_all();
                        }
                        WindowEvent::Destroyed => {
                            state.sessions.close_all();
                        }
                        _ => {}
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            motion_catalog,
            motion_shells,
            motion_history,
            motion_git_branches,
            motion_pick_directory,
            motion_workspace,
            motion_start,
            motion_input,
            motion_paste_clipboard,
            motion_resize,
            motion_close,
            motion_acknowledge_output,
            motion_notify,
            motion_set_theme,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Terminal Motion");
}
