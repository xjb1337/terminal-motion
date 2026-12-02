pub mod cli_catalog;
pub mod clipboard;
pub mod collab;
pub mod conpty;
pub mod context_usage;
pub mod env;
pub mod handoff;
pub mod history;
pub mod pty;
pub mod resources;
pub mod window_state;
pub mod workspace;
pub mod workspace_files;

use cli_catalog::{CatalogItemResponse, CLI_CATALOG};
use context_usage::{
    ContextUsageCache, ContextUsageRequest, ContextUsageSnapshot, ContextUsageWatcher,
};
use env::{
    encode_ps_command, find_cli, home_dir, is_batch_file, is_cmd_safe_arg, is_directory,
    powershell_exe, quote_ps, read_cli_version, system_root, EnvCache, ShellSummary,
    ShellsResponse, CREATE_NO_WINDOW,
};
use history::{read_git_branch, scan_all_history, HistoryResponse};
use pty::{SessionManager, StartRequest};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;
use tauri::webview::PageLoadEvent;
use tauri::window::Color;
use tauri::{
    AppHandle, DragDropEvent, Emitter, LogicalPosition, LogicalSize, Manager, State, Theme,
    UserAttentionType, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use window_state::{
    app_data_dir, apply_windows_backdrop, apply_windows_styling, apply_windows_theme,
    read_window_state, save_window_state, settings_file_path, valid_window_coord, WindowState,
};
use workspace::{branches, create_project, release_versions, switch_branch, CreateProjectArgs};

pub struct AppState {
    pub env_cache: EnvCache,
    pub sessions: SessionManager,
    pub context_usage_cache: ContextUsageCache,
    pub context_usage_watcher: ContextUsageWatcher,
    pub last_normal_bounds: Mutex<WindowState>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            env_cache: EnvCache::default(),
            sessions: SessionManager::default(),
            context_usage_cache: ContextUsageCache::default(),
            context_usage_watcher: ContextUsageWatcher::default(),
            last_normal_bounds: Mutex::new(read_window_state()),
        }
    }
}

#[tauri::command]
fn motion_app_info() -> Value {
    json!({
        "name": "Terminal Motion",
        "version": env!("CARGO_PKG_VERSION"),
        "arch": std::env::consts::ARCH,
        "os": std::env::consts::OS,
    })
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
async fn motion_context_usage(
    state: State<'_, AppState>,
    req: ContextUsageRequest,
) -> Result<ContextUsageSnapshot, String> {
    let home = PathBuf::from(home_dir());
    let cache = state.context_usage_cache.clone();
    tokio::task::spawn_blocking(move || cache.query(&home, &req))
        .await
        .map_err(|_| "上下文用量读取失败。".to_string())
}

#[tauri::command]
async fn motion_export_handoff(
    state: State<'_, AppState>,
    req: ContextUsageRequest,
) -> Result<handoff::HandoffFile, String> {
    let home = PathBuf::from(home_dir());
    let cache = state.context_usage_cache.clone();
    tokio::task::spawn_blocking(move || handoff::export_handoff(&cache, &home, &req))
        .await
        .map_err(|_| "对话记录导出失败。".to_string())?
}

#[tauri::command]
async fn motion_latest_answer(
    state: State<'_, AppState>,
    req: ContextUsageRequest,
) -> Result<handoff::LatestAnswerResponse, String> {
    let home = PathBuf::from(home_dir());
    let cache = state.context_usage_cache.clone();
    tokio::task::spawn_blocking(move || handoff::latest_assistant_answer(&cache, &home, &req))
        .await
        .map_err(|_| "最近回答读取失败。".to_string())?
}

async fn resolve_git_env(state: &AppState) -> (Option<String>, HashMap<String, String>) {
    let mut env = state.env_cache.terminal_environment(false).await;
    let mut git = find_cli("git", &env);
    if git.is_none() {
        env = state.env_cache.terminal_environment(true).await;
        git = find_cli("git", &env);
    }
    (git, env)
}

#[tauri::command]
async fn motion_collab_list() -> Result<Vec<collab::CollabTask>, String> {
    tokio::task::spawn_blocking(collab::list_tasks)
        .await
        .map_err(|_| "协同任务列表读取失败。".to_string())
}

#[tauri::command]
async fn motion_collab_create(
    state: State<'_, AppState>,
    req: collab::CreateTaskRequest,
) -> Result<collab::CreateTaskResponse, String> {
    let (git, env) = resolve_git_env(&state).await;
    collab::create_task(git.as_deref(), req, Some(&env)).await
}

#[tauri::command]
async fn motion_collab_sync(task_id: String) -> Result<collab::CollabTask, String> {
    tokio::task::spawn_blocking(move || collab::sync_task(&task_id))
        .await
        .map_err(|_| "协同状态同步失败。".to_string())?
}

#[tauri::command]
async fn motion_collab_update_plan(
    req: collab::UpdatePlanRequest,
) -> Result<collab::CollabTask, String> {
    tokio::task::spawn_blocking(move || collab::update_plan(req))
        .await
        .map_err(|_| "协同计划保存失败。".to_string())?
}

#[tauri::command]
async fn motion_collab_dispatch(
    state: State<'_, AppState>,
    task_id: String,
) -> Result<collab::DispatchResponse, String> {
    let (git, env) = resolve_git_env(&state).await;
    collab::dispatch_workers(git.as_deref(), &task_id, Some(&env)).await
}

#[tauri::command]
async fn motion_collab_member_launch(
    task_id: String,
    member_id: String,
) -> Result<collab::MemberLaunchSpec, String> {
    tokio::task::spawn_blocking(move || collab::build_member_launch(&task_id, &member_id))
        .await
        .map_err(|_| "构建成员启动参数失败。".to_string())?
}

#[tauri::command]
async fn motion_collab_worker_diff(
    state: State<'_, AppState>,
    task_id: String,
    member_id: String,
) -> Result<collab::WorkerDiffResponse, String> {
    let (git, env) = resolve_git_env(&state).await;
    collab::worker_diff(git.as_deref(), &task_id, &member_id, Some(&env)).await
}

#[tauri::command]
async fn motion_collab_prepare_rework(
    task_id: String,
    member_id: String,
    feedback: String,
) -> Result<collab::ReworkPromptResponse, String> {
    tokio::task::spawn_blocking(move || collab::prepare_rework(&task_id, &member_id, &feedback))
        .await
        .map_err(|_| "准备返工指令失败。".to_string())?
}

#[tauri::command]
async fn motion_collab_mark_member(
    task_id: String,
    member_id: String,
    status: String,
) -> Result<collab::CollabTask, String> {
    tokio::task::spawn_blocking(move || collab::mark_member_status(&task_id, &member_id, &status))
        .await
        .map_err(|_| "更新成员状态失败。".to_string())?
}

#[tauri::command]
async fn motion_collab_merge_worker(
    state: State<'_, AppState>,
    task_id: String,
    member_id: String,
) -> Result<collab::MergeWorkerResponse, String> {
    let (git, env) = resolve_git_env(&state).await;
    collab::merge_worker(git.as_deref(), &task_id, &member_id, Some(&env)).await
}

#[tauri::command]
async fn motion_collab_abort_merge(
    state: State<'_, AppState>,
    task_id: String,
) -> Result<collab::CollabTask, String> {
    let (git, env) = resolve_git_env(&state).await;
    collab::abort_merge(git.as_deref(), &task_id, Some(&env)).await
}

#[tauri::command]
async fn motion_collab_prepare_integrate(
    task_id: String,
    extra_note: Option<String>,
) -> Result<collab::IntegratePromptResponse, String> {
    let note = extra_note.unwrap_or_default();
    tokio::task::spawn_blocking(move || collab::prepare_integrate(&task_id, &note))
        .await
        .map_err(|_| "准备汇总验收指令失败。".to_string())?
}

#[tauri::command]
async fn motion_collab_cleanup(
    state: State<'_, AppState>,
    task_id: String,
) -> Result<collab::CollabTask, String> {
    let (git, env) = resolve_git_env(&state).await;
    collab::cleanup_worktrees(git.as_deref(), &task_id, Some(&env)).await
}

#[tauri::command]
async fn motion_collab_complete(
    state: State<'_, AppState>,
    task_id: String,
    cleanup: Option<bool>,
) -> Result<collab::CollabTask, String> {
    let (git, env) = resolve_git_env(&state).await;
    collab::complete_task(git.as_deref(), &task_id, cleanup.unwrap_or(false), Some(&env)).await
}

#[tauri::command]
async fn motion_collab_delete(
    state: State<'_, AppState>,
    task_id: String,
) -> Result<(), String> {
    let (git, env) = resolve_git_env(&state).await;
    collab::delete_task(git.as_deref(), &task_id, Some(&env)).await
}

#[tauri::command]
fn motion_watch_context_usage(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ContextUsageRequest,
) {
    let home = PathBuf::from(home_dir());
    state
        .context_usage_watcher
        .watch(app, state.context_usage_cache.clone(), home, req);
}

#[tauri::command]
fn motion_unwatch_context_usage(state: State<'_, AppState>) {
    state.context_usage_watcher.stop();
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
async fn motion_pick_files(app: AppHandle, default_path: String) -> Result<Value, String> {
    let start_dir = if is_directory(&default_path) {
        PathBuf::from(default_path)
    } else {
        PathBuf::from(home_dir())
    };
    let picked = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("添加文件到对话")
            .set_directory(start_dir)
            .blocking_pick_files()
    })
    .await
    .map_err(|_| "无法打开文件选择框。".to_string())?;

    let paths: Vec<String> = picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|fp| fp.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
        .collect();

    if paths.is_empty() {
        Ok(json!({ "canceled": true, "paths": [] }))
    } else {
        Ok(json!({ "canceled": false, "paths": paths }))
    }
}

fn drag_drop_event_payload(event: &DragDropEvent, scale: f64) -> Option<Value> {
    let safe_scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    match event {
        DragDropEvent::Enter { paths, position } => {
            let logical = position.to_logical::<f64>(safe_scale);
            let list: Vec<String> = paths
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            Some(json!({
                "type": "enter",
                "paths": list,
                "x": logical.x,
                "y": logical.y
            }))
        }
        DragDropEvent::Over { position } => {
            let logical = position.to_logical::<f64>(safe_scale);
            Some(json!({
                "type": "over",
                "x": logical.x,
                "y": logical.y
            }))
        }
        DragDropEvent::Drop { paths, position } => {
            let logical = position.to_logical::<f64>(safe_scale);
            let list: Vec<String> = paths
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            Some(json!({
                "type": "drop",
                "paths": list,
                "x": logical.x,
                "y": logical.y
            }))
        }
        DragDropEvent::Leave => Some(json!({ "type": "leave" })),
        _ => None,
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
async fn motion_list_dir(
    root_dir: String,
    rel_dir: String,
) -> Result<workspace_files::ListDirResponse, String> {
    tokio::task::spawn_blocking(move || workspace_files::list_dir(&root_dir, &rel_dir))
        .await
        .map_err(|_| "读取工作区目录失败。".to_string())
}

#[tauri::command]
async fn motion_search_files(
    root_dir: String,
    query: String,
    limit: Option<usize>,
) -> Result<workspace_files::SearchFilesResponse, String> {
    tokio::task::spawn_blocking(move || workspace_files::search_files(&root_dir, &query, limit))
        .await
        .map_err(|_| "搜索工作区文件失败。".to_string())
}

#[tauri::command]
async fn motion_read_file_preview(
    root_dir: String,
    rel_path: String,
) -> Result<workspace_files::FilePreviewResponse, String> {
    tokio::task::spawn_blocking(move || workspace_files::read_file_preview(&root_dir, &rel_path))
        .await
        .map_err(|_| "读取文件预览失败。".to_string())
}

#[tauri::command]
async fn motion_git_changes(
    state: State<'_, AppState>,
    root_dir: String,
) -> Result<workspace_files::GitChangesResponse, String> {
    let (git, env) = resolve_git_env(&state).await;
    Ok(workspace_files::git_changes(git.as_deref(), &root_dir, Some(&env)).await)
}

#[tauri::command]
async fn motion_git_diff(
    state: State<'_, AppState>,
    root_dir: String,
    rel_path: String,
    scope: String,
) -> Result<workspace_files::GitDiffResponse, String> {
    let (git, env) = resolve_git_env(&state).await;
    Ok(workspace_files::git_diff(git.as_deref(), &root_dir, &rel_path, &scope, Some(&env)).await)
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
    material: Option<String>,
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
    // Byte slicing below is only valid when all six bytes are ASCII hex digits.
    if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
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
    state.context_usage_watcher.stop_if_session(id);
    state.context_usage_cache.evict_session(id);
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
    let mut native_backdrop = "none";
    if let Some(window) = app.get_webview_window("main") {
        let is_light = matches!(payload.mode.as_deref(), Some("light"));
        let _ = window.set_theme(Some(if is_light { Theme::Light } else { Theme::Dark }));
        apply_windows_theme(&window, !is_light);
        let requested_material = payload.material.as_deref().unwrap_or("acrylic");
        native_backdrop = apply_windows_backdrop(&window, requested_material);
        if native_backdrop != "none" {
            let _ = window.set_background_color(Some(Color(0, 0, 0, 0)));
        } else {
            let bg = payload
                .bg
                .as_deref()
                .and_then(parse_hex_color)
                .unwrap_or(if is_light {
                    Color(246, 246, 247, 255)
                } else {
                    Color(11, 12, 14, 255)
                });
            let _ = window.set_background_color(Some(bg));
        }
    }
    let has_native_backdrop = native_backdrop != "none";
    Ok(json!({
        "ok": true,
        "nativeMica": has_native_backdrop,
        "nativeBackdrop": native_backdrop
    }))
}

fn is_valid_http_url(candidate: &str) -> bool {
    let lower = candidate.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return false;
    }
    if candidate
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '"' | '<' | '>' | '`' | '|'))
    {
        return false;
    }
    let after_scheme = candidate.split_once("://").map(|(_, rest)| rest).unwrap_or("");
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    !authority.is_empty()
}

fn normalize_local_path(path: PathBuf) -> PathBuf {
    match std::fs::canonicalize(&path) {
        Ok(canon) => {
            let text = canon.to_string_lossy();
            if let Some(stripped) = text.strip_prefix(r"\\?\UNC\") {
                PathBuf::from(format!(r"\\{stripped}"))
            } else if let Some(stripped) = text.strip_prefix(r"\\?\") {
                PathBuf::from(stripped)
            } else {
                canon
            }
        }
        Err(_) => path,
    }
}

fn decode_percent_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                let val = ((h << 4) | l) as u8;
                if val == 0 {
                    return None;
                }
                out.push(val);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

fn decode_file_uri(raw: &str) -> Option<String> {
    let prefix = raw.get(..7)?;
    if !prefix.eq_ignore_ascii_case("file://") {
        return None;
    }
    let rest = &raw[7..];
    // Strip URL fragment (#L10-L20) and query (?...)
    let without_frag = rest.split(['#', '?']).next().unwrap_or("");
    if without_frag.is_empty() {
        return None;
    }
    let decoded = decode_percent_utf8(without_frag)?;
    if decoded.chars().any(|c| c.is_control()) {
        return None;
    }

    // file:///E:/foo/bar or file://localhost/E:/foo/bar or file://server/share/file
    let path_str = if let Some(after_slash) = decoded.strip_prefix('/') {
        // Windows drive letter path: /E:/... -> E:/...
        let b = after_slash.as_bytes();
        if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
            after_slash.to_string()
        } else {
            decoded
        }
    } else if decoded.len() >= 10 && decoded[..10].eq_ignore_ascii_case("localhost/") {
        let after_host = &decoded[10..];
        let b = after_host.as_bytes();
        if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
            after_host.to_string()
        } else {
            format!("/{after_host}")
        }
    } else {
        // UNC path: file://server/share/path -> \\server\share\path
        format!(r"\\{}", decoded.replace('/', r"\"))
    };

    if path_str.trim().is_empty() {
        None
    } else {
        Some(path_str)
    }
}

fn resolve_target_path(raw: &str, cwd: Option<&str>) -> Option<PathBuf> {
    let cleaned_raw = raw.trim().trim_matches(|c| c == '"' || c == '\'').trim();
    if cleaned_raw.is_empty() || cleaned_raw.chars().any(|c| c.is_control()) {
        return None;
    }

    let decoded_storage: String;
    let cleaned = if cleaned_raw
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("file://"))
    {
        decoded_storage = decode_file_uri(cleaned_raw)?;
        decoded_storage.trim()
    } else {
        cleaned_raw
    };

    if cleaned.is_empty() || cleaned.chars().any(|c| c.is_control()) {
        return None;
    }

    if cleaned == "~" {
        return Some(PathBuf::from(home_dir()));
    }
    if let Some(rest) = cleaned.strip_prefix("~/").or_else(|| cleaned.strip_prefix("~\\")) {
        return Some(PathBuf::from(home_dir()).join(rest));
    }

    let candidate = PathBuf::from(cleaned);
    if candidate.is_absolute() {
        Some(candidate)
    } else {
        let base = cwd
            .map(str::trim)
            .filter(|dir| is_directory(dir))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(home_dir()));
        Some(base.join(candidate))
    }
}

fn format_editor_location(path: &str, line: Option<u32>, col: Option<u32>) -> String {
    match (line.filter(|&l| l > 0), col.filter(|&c| c > 0)) {
        (Some(l), Some(c)) => format!("{path}:{l}:{c}"),
        (Some(l), None) => format!("{path}:{l}"),
        _ => path.to_string(),
    }
}

#[cfg(windows)]
fn shell_open_target(target: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let op: Vec<u16> = OsStr::new("open")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let file: Vec<u16> = OsStr::new(target)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if (result as isize) <= 32 {
        return Err("系统无法打开目标".to_string());
    }
    Ok(())
}

#[cfg(not(windows))]
fn shell_open_target(_target: &str) -> Result<(), String> {
    Err("当前系统暂不支持此操作".to_string())
}

/// Binary executable/package types that should always be revealed in Explorer
/// instead of being opened in a code editor or executed directly.
fn is_binary_executable(path: &Path) -> bool {
    const BINARY_EXES: &[&str] = &[
        "exe", "com", "scr", "pif", "cpl", "msi", "msp", "msc", "lnk",
        "application", "appref-ms", "appx", "appxbundle", "msix", "msixbundle",
    ];
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| BINARY_EXES.iter().any(|b| ext.eq_ignore_ascii_case(b)))
}

/// File types that Windows runs (or hands to a script host) instead of just displaying.
/// Paths printed by terminal programs are untrusted, so these are only revealed in Explorer.
fn is_executable_like(path: &Path) -> bool {
    const RISKY: &[&str] = &[
        "exe", "com", "scr", "pif", "cpl", "msi", "msp", "msc", "bat", "cmd", "ps1", "psm1",
        "vbs", "vbe", "js", "jse", "wsf", "wsh", "hta", "lnk", "url", "reg", "inf", "jar",
        "scf", "application", "appref-ms", "settingcontent-ms", "library-ms", "search-ms",
        "diagcab", "appx", "appxbundle", "msix", "msixbundle",
    ];
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| RISKY.iter().any(|risky| ext.eq_ignore_ascii_case(risky)))
}

#[cfg(windows)]
fn explorer_command() -> std::process::Command {
    let explorer = PathBuf::from(system_root()).join("explorer.exe");
    let program = if explorer.is_file() {
        explorer.to_string_lossy().into_owned()
    } else {
        "explorer.exe".to_string()
    };
    let mut cmd = std::process::Command::new(program);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[cfg(windows)]
fn open_in_explorer(path: &Path) -> Result<(), String> {
    let mut cmd = explorer_command();
    cmd.arg(path);
    cmd.spawn()
        .map(|_| ())
        .map_err(|_| "无法在资源管理器中打开目录".to_string())
}

/// Opens Explorer with `path` selected, without running it.
#[cfg(windows)]
fn reveal_in_explorer(path: &Path) -> Result<(), String> {
    let text = path.to_string_lossy();
    if text.contains('"') {
        return Err("路径无效".to_string());
    }
    let mut cmd = explorer_command();
    // Explorer parses `/select,"path"` itself; std's quoting would wrap the whole switch.
    cmd.raw_arg(format!("/select,\"{text}\""));
    cmd.spawn()
        .map(|_| ())
        .map_err(|_| "无法在资源管理器中定位文件".to_string())
}

#[cfg(not(windows))]
fn open_in_explorer(_path: &Path) -> Result<(), String> {
    Err("当前系统暂不支持此操作".to_string())
}

#[cfg(not(windows))]
fn reveal_in_explorer(_path: &Path) -> Result<(), String> {
    Err("当前系统暂不支持此操作".to_string())
}

fn open_in_editor(
    editor_path: &str,
    location: &str,
    env: &HashMap<String, String>,
) -> Result<(), String> {
    let is_exe = editor_path.to_ascii_lowercase().ends_with(".exe");
    if is_batch_file(editor_path) && !is_cmd_safe_arg(location) {
        // cursor.cmd / code.cmd go through cmd.exe, which would interpret `&`, `%` etc. in the path.
        return Err("路径包含 cmd 特殊字符".to_string());
    }
    let mut cmd = if is_exe {
        let mut c = std::process::Command::new(editor_path);
        c.args(["-g", location]);
        c
    } else {
        let script = format!("& {} '-g' {}", quote_ps(editor_path), quote_ps(location));
        let mut c = std::process::Command::new(powershell_exe());
        c.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            &encode_ps_command(&script),
        ]);
        c
    };

    cmd.env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd.spawn()
        .map(|_| ())
        .map_err(|_| "无法启动编辑器".to_string())
}

#[tauri::command]
async fn motion_open_target(
    state: State<'_, AppState>,
    target: String,
    cwd: Option<String>,
    line: Option<u32>,
    col: Option<u32>,
) -> Result<Value, String> {
    let trimmed = target.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.chars().any(|c| c.is_control()) {
        return Ok(json!({ "ok": false, "error": "目标地址无效" }));
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        if !is_valid_http_url(trimmed) {
            return Ok(json!({ "ok": false, "error": "链接格式无效" }));
        }
        let url = trimmed.to_string();
        let opened = tokio::task::spawn_blocking(move || shell_open_target(&url))
            .await
            .map_err(|_| "无法打开链接".to_string())?;
        return match opened {
            Ok(()) => Ok(json!({ "ok": true, "openedWith": "browser" })),
            Err(error) => Ok(json!({ "ok": false, "error": error })),
        };
    }

    let Some(candidate) = resolve_target_path(trimmed, cwd.as_deref()) else {
        return Ok(json!({ "ok": false, "error": "路径无效" }));
    };

    if !candidate.exists() {
        return Ok(json!({ "ok": false, "error": "路径不存在" }));
    }

    let resolved = normalize_local_path(candidate);
    let resolved_str = resolved.to_string_lossy().into_owned();

    if resolved.is_dir() {
        let dir = resolved.clone();
        let opened = tokio::task::spawn_blocking(move || open_in_explorer(&dir))
            .await
            .map_err(|_| "无法打开目录".to_string())?;
        return match opened {
            Ok(()) => Ok(json!({
                "ok": true,
                "openedWith": "explorer",
                "path": resolved_str
            })),
            Err(error) => Ok(json!({ "ok": false, "error": error })),
        };
    }

    if resolved.is_file() {
        if is_binary_executable(&resolved) {
            let target_file = resolved.clone();
            let opened = tokio::task::spawn_blocking(move || reveal_in_explorer(&target_file))
                .await
                .map_err(|_| "无法在资源管理器中定位文件".to_string())?;
            return match opened {
                Ok(()) => Ok(json!({
                    "ok": true,
                    "openedWith": "explorer",
                    "revealed": true,
                    "path": resolved_str
                })),
                Err(error) => Ok(json!({ "ok": false, "error": error })),
            };
        }

        let env = state.env_cache.terminal_environment(false).await;
        let editor = find_cli("cursor", &env)
            .map(|p| ("cursor", p))
            .or_else(|| find_cli("code", &env).map(|p| ("code", p)));

        if let Some((editor_name, editor_path)) = editor {
            let location = format_editor_location(&resolved_str, line, col);
            let env_clone = env.clone();
            let opened = tokio::task::spawn_blocking(move || {
                open_in_editor(&editor_path, &location, &env_clone)
            })
            .await
            .map_err(|_| "无法启动编辑器".to_string())?;
            if opened.is_ok() {
                return Ok(json!({
                    "ok": true,
                    "openedWith": editor_name,
                    "path": resolved_str
                }));
            }
        }

        let target_file = resolved.clone();
        let reveal_only = is_executable_like(&resolved);
        let opened = tokio::task::spawn_blocking(move || {
            if reveal_only {
                reveal_in_explorer(&target_file)
            } else {
                shell_open_target(&target_file.to_string_lossy())
            }
        })
        .await
        .map_err(|_| "无法打开文件".to_string())?;
        return match opened {
            Ok(()) => Ok(json!({
                "ok": true,
                "openedWith": if reveal_only { "explorer" } else { "system" },
                "revealed": reveal_only,
                "path": resolved_str
            })),
            Err(error) => Ok(json!({ "ok": false, "error": error })),
        };
    }

    Ok(json!({ "ok": false, "error": "路径不存在" }))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EditorInfo {
    id: String,
    name: String,
    command: String,
    path: String,
}

const KNOWN_EDITORS: &[(&str, &str, &str)] = &[
    ("cursor", "Cursor", "cursor"),
    ("code", "VS Code", "code"),
    ("windsurf", "Windsurf", "windsurf"),
    ("antigravity", "Antigravity", "antigravity"),
    ("trae", "Trae", "trae"),
];

fn detect_editors(env: &HashMap<String, String>) -> Vec<EditorInfo> {
    let mut found = Vec::new();
    for &(id, name, cmd) in KNOWN_EDITORS {
        if let Some(path) = find_cli(cmd, env) {
            found.push(EditorInfo {
                id: id.to_string(),
                name: name.to_string(),
                command: cmd.to_string(),
                path,
            });
        }
    }
    found
}

fn open_dir_in_editor_exe(
    editor_path: &str,
    dir_path: &str,
    env: &HashMap<String, String>,
) -> Result<(), String> {
    let is_exe = editor_path.to_ascii_lowercase().ends_with(".exe");
    if is_batch_file(editor_path) && !is_cmd_safe_arg(dir_path) {
        return Err("目录路径包含 cmd 特殊字符，无法通过批处理启动编辑器".to_string());
    }
    let mut cmd = if is_exe {
        let mut c = std::process::Command::new(editor_path);
        c.arg(dir_path);
        c
    } else {
        let script = format!("& {} {}", quote_ps(editor_path), quote_ps(dir_path));
        let mut c = std::process::Command::new(powershell_exe());
        c.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            &encode_ps_command(&script),
        ]);
        c
    };

    cmd.env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd.spawn()
        .map(|_| ())
        .map_err(|_| "无法启动编辑器".to_string())
}

#[tauri::command]
async fn motion_read_settings() -> Result<Value, String> {
    tokio::task::spawn_blocking(|| {
        let path = settings_file_path();
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return Ok(Value::Null);
        };
        let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
        match serde_json::from_str::<Value>(cleaned) {
            Ok(v) if v.is_object() => Ok(v),
            _ => Ok(Value::Null),
        }
    })
    .await
    .map_err(|_| "读取配置文件失败".to_string())?
}

#[tauri::command]
async fn motion_write_settings(data: Value) -> Result<Value, String> {
    if !data.is_object() {
        return Ok(json!({ "ok": false, "error": "配置格式无效" }));
    }
    let serialized = serde_json::to_string_pretty(&data)
        .map_err(|_| "配置序列化失败".to_string())?;
    if serialized.len() > 512 * 1024 {
        return Ok(json!({ "ok": false, "error": "配置文件超出大小上限" }));
    }
    tokio::task::spawn_blocking(move || {
        let path = settings_file_path();
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serialized.as_bytes())
            .map_err(|e| format!("写入配置失败：{e}"))?;
        if std::fs::rename(&tmp, &path).is_err() {
            std::fs::write(&path, serialized.as_bytes())
                .map_err(|e| format!("保存配置失败：{e}"))?;
            let _ = std::fs::remove_file(&tmp);
        }
        Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
    })
    .await
    .map_err(|_| "保存配置失败".to_string())?
}

#[tauri::command]
async fn motion_open_data_dir() -> Result<Value, String> {
    tokio::task::spawn_blocking(|| {
        let dir = app_data_dir();
        let _ = std::fs::create_dir_all(&dir);
        match open_in_explorer(&dir) {
            Ok(()) => Ok(json!({ "ok": true, "path": dir.to_string_lossy() })),
            Err(error) => Ok(json!({ "ok": false, "error": error })),
        }
    })
    .await
    .map_err(|_| "打开数据目录失败".to_string())?
}

#[tauri::command]
async fn motion_editors(state: State<'_, AppState>) -> Result<Value, String> {
    let env = state.env_cache.terminal_environment(false).await;
    let editors = tokio::task::spawn_blocking(move || detect_editors(&env))
        .await
        .map_err(|_| "检测编辑器失败".to_string())?;
    Ok(json!({ "editors": editors }))
}

#[tauri::command]
async fn motion_open_dir_in_explorer(path: String) -> Result<Value, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.chars().any(char::is_control) {
        return Ok(json!({ "ok": false, "error": "目录路径无效" }));
    }
    tokio::task::spawn_blocking(move || {
        let p = PathBuf::from(&trimmed);
        if !p.is_dir() {
            return Ok(json!({ "ok": false, "error": "目录不存在" }));
        }
        match open_in_explorer(&p) {
            Ok(()) => Ok(json!({ "ok": true })),
            Err(error) => Ok(json!({ "ok": false, "error": error })),
        }
    })
    .await
    .map_err(|_| "打开资源管理器失败".to_string())?
}

#[tauri::command]
async fn motion_open_dir_in_editor(
    state: State<'_, AppState>,
    path: String,
    editor_id: Option<String>,
) -> Result<Value, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.chars().any(char::is_control) {
        return Ok(json!({ "ok": false, "error": "目录路径无效" }));
    }
    let env = state.env_cache.terminal_environment(false).await;
    tokio::task::spawn_blocking(move || {
        let p = PathBuf::from(&trimmed);
        if !p.is_dir() {
            return Ok(json!({ "ok": false, "error": "目录不存在" }));
        }
        let editors = detect_editors(&env);
        let chosen = editor_id
            .as_deref()
            .filter(|id| !id.is_empty() && *id != "auto")
            .and_then(|id| editors.iter().find(|e| e.id == id))
            .or_else(|| editors.first());
        let Some(editor) = chosen else {
            return Ok(json!({ "ok": false, "error": "未检测到已支持的外部编辑器（Cursor / VS Code / Windsurf / Antigravity / Trae）" }));
        };
        let norm = normalize_local_path(p);
        let dir_str = norm.to_string_lossy().into_owned();
        match open_dir_in_editor_exe(&editor.path, &dir_str, &env) {
            Ok(()) => Ok(json!({ "ok": true, "editor": editor.name })),
            Err(error) => Ok(json!({ "ok": false, "error": error })),
        }
    })
    .await
    .map_err(|_| "启动编辑器失败".to_string())?
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .on_page_load(|window, payload| {
            if matches!(payload.event(), PageLoadEvent::Started) {
                let state = window.state::<AppState>();
                state.context_usage_watcher.stop();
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
                        WindowEvent::DragDrop(drag_event) => {
                            let scale = win_clone.scale_factor().unwrap_or(1.0);
                            if let Some(payload) = drag_drop_event_payload(drag_event, scale) {
                                let _ = win_clone.emit("motion:drag-drop", payload);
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
                            state.context_usage_watcher.stop();
                            state.sessions.close_all();
                        }
                        WindowEvent::Destroyed => {
                            state.context_usage_watcher.stop();
                            state.sessions.close_all();
                        }
                        _ => {}
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            motion_app_info,
            motion_catalog,
            motion_shells,
            motion_history,
            motion_context_usage,
            motion_export_handoff,
            motion_latest_answer,
            motion_collab_list,
            motion_collab_create,
            motion_collab_sync,
            motion_collab_update_plan,
            motion_collab_dispatch,
            motion_collab_member_launch,
            motion_collab_worker_diff,
            motion_collab_prepare_rework,
            motion_collab_mark_member,
            motion_collab_merge_worker,
            motion_collab_abort_merge,
            motion_collab_prepare_integrate,
            motion_collab_cleanup,
            motion_collab_complete,
            motion_collab_delete,
            motion_watch_context_usage,
            motion_unwatch_context_usage,
            motion_git_branches,
            motion_pick_directory,
            motion_pick_files,
            motion_workspace,
            motion_start,
            motion_input,
            motion_paste_clipboard,
            motion_resize,
            motion_close,
            motion_acknowledge_output,
            motion_notify,
            motion_set_theme,
            motion_open_target,
            motion_read_settings,
            motion_write_settings,
            motion_open_data_dir,
            motion_editors,
            motion_open_dir_in_explorer,
            motion_open_dir_in_editor,
            motion_list_dir,
            motion_search_files,
            motion_read_file_preview,
            motion_git_changes,
            motion_git_diff,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Terminal Motion");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags_executable_like_files() {
        for risky in ["a.exe", "b.CMD", "c.bat", "d.ps1", "e.lnk", "f.hta", "g.vbs", "h.url", "i.msi"] {
            assert!(is_executable_like(Path::new(risky)), "{risky}");
        }
        for safe in ["lib.rs", "README.md", "image.png", "data.json", "noext"] {
            assert!(!is_executable_like(Path::new(safe)), "{safe}");
        }
    }

    #[test]
    fn hex_colors_reject_non_ascii_bytes_before_slicing() {
        assert_eq!(parse_hex_color("#1a2b3c"), Some(Color(0x1a, 0x2b, 0x3c, 255)));
        assert_eq!(parse_hex_color(" #FFFFFF\n"), Some(Color(255, 255, 255, 255)));
        // Six bytes but not six characters: slicing on byte offsets would split the é.
        assert_eq!(parse_hex_color("#a\u{e9}bcd"), None);
        assert_eq!(parse_hex_color("#zzzzzz"), None);
        assert_eq!(parse_hex_color("1a2b3c"), None);
        assert_eq!(parse_hex_color("#1a2b3cdd"), None);
    }

    #[test]
    fn editor_cmd_shim_rejects_metacharacter_paths() {
        let env = HashMap::new();
        assert!(open_in_editor(r"C:\bin\code.cmd", r"C:\R&D\a.rs:1", &env).is_err());
    }

    #[test]
    fn validates_http_urls_strictly() {
        assert!(is_valid_http_url("https://example.com/path?a=1&b=2#top"));
        assert!(is_valid_http_url("HTTP://localhost:3000/test"));
        assert!(!is_valid_http_url("https://"));
        assert!(!is_valid_http_url("javascript:alert(1)"));
        assert!(!is_valid_http_url("file:///C:/Windows/System32/cmd.exe"));
        assert!(!is_valid_http_url("https://example.com/foo bar"));
        assert!(!is_valid_http_url("https://example.com/\"bad\""));
        assert!(!is_valid_http_url("https://example.com/\nfoo"));
    }

    #[test]
    fn resolves_relative_and_quoted_paths() {
        let base = std::env::temp_dir();
        let base_str = base.to_string_lossy().into_owned();
        let resolved = resolve_target_path("\"sub/file.rs\"", Some(&base_str)).unwrap();
        assert_eq!(resolved, base.join("sub/file.rs"));
        assert!(resolve_target_path("   ", Some(&base_str)).is_none());
        assert!(resolve_target_path("bad\x00path", Some(&base_str)).is_none());

        let file_uri = resolve_target_path(
            "file:///E:/terminal/dist/tauri/Terminal%20Motion-win32-x64/TerminalMotion.exe",
            Some(&base_str),
        )
        .unwrap();
        assert_eq!(
            file_uri,
            PathBuf::from("E:/terminal/dist/tauri/Terminal Motion-win32-x64/TerminalMotion.exe")
        );

        let with_frag = resolve_target_path(
            "file:///E:/terminal/src/renderer.js#L10-L20",
            Some(&base_str),
        )
        .unwrap();
        assert_eq!(with_frag, PathBuf::from("E:/terminal/src/renderer.js"));

        let cjk_uri = resolve_target_path(
            "file://localhost/E:/%E6%B5%8B%E8%AF%95%20%E7%9B%AE%E5%BD%95/a.md",
            Some(&base_str),
        )
        .unwrap();
        assert_eq!(cjk_uri, PathBuf::from("E:/测试 目录/a.md"));

        assert!(resolve_target_path("file:///E:/bad%00path.txt", Some(&base_str)).is_none());
        assert!(is_binary_executable(Path::new(r"E:\a\TerminalMotion.exe")));
        assert!(!is_binary_executable(Path::new(r"E:\a\script.ps1")));
    }

    #[test]
    fn extra_args_rejects_metacharacters_and_controls() {
        let ok = pty::validate_extra_args(&[
            "--verbose".to_string(),
            "--max-turns".to_string(),
            "10".to_string(),
        ])
        .unwrap();
        assert_eq!(ok, vec!["--verbose", "--max-turns", "10"]);
        assert!(pty::validate_extra_args(&["foo&bar".to_string()]).is_err());
        assert!(pty::validate_extra_args(&["foo|bar".to_string()]).is_err());
        assert!(pty::validate_extra_args(&["bad\narg".to_string()]).is_err());
        assert!(pty::validate_extra_args(&vec!["--a".to_string(); 17]).is_err());
    }

    #[test]
    fn resources_discovers_claude_and_codex_project_files() {
        let root = std::env::temp_dir().join(format!("tm-res-ext-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join(".claude").join("skills").join("review")).unwrap();
        std::fs::write(
            root.join(".claude").join("skills").join("review").join("SKILL.md"),
            "# Review",
        )
        .unwrap();
        std::fs::write(root.join("CLAUDE.md"), "# Rules").unwrap();
        std::fs::write(
            root.join(".mcp.json"),
            r#"{"mcpServers":{"context7":{}}}"#,
        )
        .unwrap();
        std::fs::write(root.join("AGENTS.md"), "# Agents").unwrap();

        let claude = resources::project_resources(root.to_str().unwrap(), "claude").unwrap();
        assert_eq!(claude.groups.get("Skills").unwrap().as_array().unwrap().len(), 1);
        assert!(claude.groups.get("Commands & Rules").unwrap().as_array().unwrap().iter().any(|v| v == "CLAUDE.md"));
        assert_eq!(claude.groups.get("MCP").unwrap().as_array().unwrap().len(), 1);

        let codex = resources::project_resources(root.to_str().unwrap(), "codex").unwrap();
        assert!(codex.groups.get("Instructions & Config").unwrap().as_array().unwrap().iter().any(|v| v == "AGENTS.md"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn converts_drag_drop_events_with_logical_coordinates() {
        let enter = DragDropEvent::Enter {
            paths: vec![PathBuf::from(r"E:\terminal\src\renderer.js")],
            position: tauri::PhysicalPosition::new(300.0, 150.0),
        };
        let payload = drag_drop_event_payload(&enter, 1.5).expect("enter payload");
        assert_eq!(payload["type"], "enter");
        assert_eq!(payload["paths"][0], r"E:\terminal\src\renderer.js");
        assert!((payload["x"].as_f64().unwrap() - 200.0).abs() < 1e-6);
        assert!((payload["y"].as_f64().unwrap() - 100.0).abs() < 1e-6);

        let drop_ev = DragDropEvent::Drop {
            paths: vec![
                PathBuf::from(r"E:\a.png"),
                PathBuf::from(r"E:\with space\b.md"),
            ],
            position: tauri::PhysicalPosition::new(400.0, 200.0),
        };
        let drop_payload = drag_drop_event_payload(&drop_ev, 0.0).expect("drop payload");
        assert_eq!(drop_payload["type"], "drop");
        assert_eq!(drop_payload["paths"].as_array().unwrap().len(), 2);
        assert!((drop_payload["x"].as_f64().unwrap() - 400.0).abs() < 1e-6);

        let leave_payload = drag_drop_event_payload(&DragDropEvent::Leave, 1.0).expect("leave");
        assert_eq!(leave_payload["type"], "leave");
    }
}
