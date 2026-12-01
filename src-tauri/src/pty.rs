use crate::cli_catalog::{build_launch_args, find_cli_def, validate_resume_id};
use crate::clipboard::{read_clipboard_into_session, SessionImageState};
use crate::collab::{collab_launch_args, validate_collab_prompt_path};
use crate::conpty::{spawn_conpty, ConPtyKiller, PseudoConsoleHandle};
use crate::env::{
    encode_ps_command, find_cli, home_dir, is_batch_file, is_cmd_safe_arg, is_directory,
    powershell_exe, quote_ps, EnvCache,
};
use crate::handoff::{handoff_launch_args, validate_handoff_path};
use crate::history::read_git_branch;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

pub const OUTPUT_HIGH_WATERMARK: usize = 512 * 1024;
pub const OUTPUT_LOW_WATERMARK: usize = 128 * 1024;
pub const MAX_SESSIONS: usize = 16;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRequest {
    pub id: i64,
    #[serde(default)]
    pub target: String,
    pub shell_id: Option<String>,
    pub mode: Option<String>,
    pub resume_id: Option<String>,
    pub cwd: Option<String>,
    pub cols: i64,
    pub rows: i64,
    pub model: Option<String>,
    pub effort: Option<String>,
    #[serde(default)]
    pub extra_args: Option<Vec<String>>,
    pub cli_id: Option<String>,
    pub operation: Option<String>,
    /// Handoff file from `motion_export_handoff`; only used when starting a new session.
    pub handoff_path: Option<String>,
    /// Collaboration prompt file created by `collab`; only used when starting a new session.
    pub collab_prompt_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct DataEvent {
    id: u64,
    data: String,
    bytes: usize,
}

#[derive(Debug, Clone, Serialize)]
struct ExitEvent {
    id: u64,
    code: i32,
}

#[derive(Default)]
pub struct FlowState {
    pub sent_output: usize,
    pub acknowledged_output: usize,
    pub paused: bool,
    pub exited: bool,
    pub closed: bool,
}

pub struct FlowControl {
    state: Mutex<FlowState>,
    condvar: Condvar,
}

impl FlowControl {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(FlowState::default()),
            condvar: Condvar::new(),
        }
    }

    pub fn record_sent(&self, bytes: usize) -> bool {
        let mut st = self.state.lock().unwrap();
        if st.closed {
            return false;
        }
        st.sent_output = st.sent_output.saturating_add(bytes);
        if !st.paused
            && !st.exited
            && st.sent_output.saturating_sub(st.acknowledged_output) >= OUTPUT_HIGH_WATERMARK
        {
            st.paused = true;
        }
        true
    }

    pub fn wait_if_paused(&self) -> bool {
        let mut st = self.state.lock().unwrap();
        while st.paused && !st.closed && !st.exited {
            st = self.condvar.wait(st).unwrap();
        }
        !st.closed
    }

    pub fn acknowledge(&self, bytes: usize) {
        let mut st = self.state.lock().unwrap();
        if bytes > st.sent_output {
            return;
        }
        if bytes > st.acknowledged_output {
            st.acknowledged_output = bytes;
        }
        if st.paused && st.sent_output.saturating_sub(st.acknowledged_output) <= OUTPUT_LOW_WATERMARK
        {
            st.paused = false;
            self.condvar.notify_all();
        }
    }

    pub fn mark_exited(&self) {
        let mut st = self.state.lock().unwrap();
        st.exited = true;
        st.paused = false;
        self.condvar.notify_all();
    }

    pub fn mark_closed(&self) {
        let mut st = self.state.lock().unwrap();
        st.closed = true;
        st.paused = false;
        self.condvar.notify_all();
    }
}

struct SessionEntry {
    pty: Arc<Mutex<Option<PseudoConsoleHandle>>>,
    input_tx: mpsc::Sender<Vec<u8>>,
    killer: ConPtyKiller,
    flow: Arc<FlowControl>,
    managing: Option<String>,
    image_state: Arc<Mutex<SessionImageState>>,
}

#[derive(Default)]
pub struct SessionManager {
    sessions: Arc<Mutex<HashMap<u64, SessionEntry>>>,
}

fn model_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$").expect("valid model regex"))
}

pub fn validate_extra_args(raw: &[String]) -> Result<Vec<String>, String> {
    if raw.len() > 16 {
        return Err("额外启动参数最多支持 16 项。".to_string());
    }
    let mut cleaned = Vec::with_capacity(raw.len());
    for item in raw {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.len() > 256 || trimmed.chars().any(char::is_control) {
            return Err("额外启动参数长度超限或包含非法控制字符。".to_string());
        }
        if !crate::env::is_cmd_safe_arg(trimmed) {
            return Err(format!("额外启动参数包含不安全字符：{trimmed}"));
        }
        cleaned.push(trimmed.to_string());
    }
    Ok(cleaned)
}

pub fn valid_dimensions(cols: i64, rows: i64) -> bool {
    (2..=500).contains(&cols) && (2..=300).contains(&rows)
}

fn cleanup_image_dir(dir: Option<PathBuf>) {
    if let Some(path) = dir {
        let _ = fs::remove_dir_all(path);
    }
}

fn cleanup_session_images(image_state: &Arc<Mutex<SessionImageState>>) {
    let dir = if let Ok(mut st) = image_state.lock() {
        st.closed = true;
        st.directory.take()
    } else {
        None
    };
    cleanup_image_dir(dir);
}

/// Takes the pseudoconsole out of its slot without holding the lock while it closes.
///
/// `ClosePseudoConsole` can block until the output pipe is drained (Windows 10 and Windows 11
/// before 24H2), so callers must never run it under the `pty` mutex or on the Tauri main thread.
fn take_pty(pty: &Mutex<Option<PseudoConsoleHandle>>) -> Option<PseudoConsoleHandle> {
    match pty.lock() {
        Ok(mut guard) => guard.take(),
        Err(poisoned) => poisoned.into_inner().take(),
    }
}

/// Tears down a session off the calling thread: closes the pseudoconsole and removes temporary
/// clipboard images. The reader thread keeps draining output meanwhile, so the close cannot stall.
fn release_session_resources(entry: SessionEntry) {
    entry.flow.mark_closed();
    entry.killer.kill();
    let handle = take_pty(&entry.pty);
    let image_state = Arc::clone(&entry.image_state);
    std::thread::spawn(move || {
        drop(handle);
        cleanup_session_images(&image_state);
        drop(entry);
    });
}

/// Decodes valid UTF-8 prefix from `pending`, retaining incomplete trailing multi-byte sequence.
/// Invalid sequences are replaced with U+FFFD. Iterative on purpose: binary output can make every
/// byte invalid, and recursing once per byte would exhaust the reader thread's stack.
pub fn drain_utf8_chunk(pending: &mut Vec<u8>) -> String {
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(valid) => {
                out.push_str(valid);
                pending.clear();
                return out;
            }
            Err(err) => {
                let valid_up_to = err.valid_up_to();
                if valid_up_to > 0 {
                    out.push_str(std::str::from_utf8(&pending[..valid_up_to]).unwrap_or_default());
                    pending.drain(..valid_up_to);
                }
                match err.error_len() {
                    Some(error_len) => {
                        out.push('\u{FFFD}');
                        let drop_len = error_len.min(pending.len());
                        pending.drain(..drop_len);
                    }
                    // Incomplete trailing sequence: keep it for the next chunk.
                    None => return out,
                }
            }
        }
    }
}

impl SessionManager {
    pub async fn start_session(
        &self,
        app: AppHandle,
        env_cache: &EnvCache,
        req: StartRequest,
    ) -> Value {
        if req.id < 1 || !valid_dimensions(req.cols, req.rows) {
            return json!({ "error": "终端参数无效。" });
        }
        let id = req.id as u64;
        let management = req.target == "maintenance";
        if management {
            let cli_ok = req.cli_id.as_deref().and_then(find_cli_def).is_some();
            let op_ok = matches!(req.operation.as_deref(), Some("install" | "update"));
            if !cli_ok || !op_ok {
                return json!({ "error": "未知的 CLI 安装或更新操作。" });
            }
        } else if req.target != "shell" && find_cli_def(&req.target).is_none() {
            return json!({ "error": "未知的终端应用。" });
        }

        let resolved_cwd = if management {
            home_dir()
        } else {
            req.cwd
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(home_dir)
        };
        if !is_directory(&resolved_cwd) {
            return json!({
                "error": format!("项目目录不可用：{resolved_cwd}"),
                "code": "INVALID_CWD"
            });
        }

        let mut env = env_cache.terminal_environment(false).await;
        let ps = powershell_exe();
        let mut executable = ps.clone();
        let mut args: Vec<String> = vec!["-NoLogo".to_string(), "-NoProfile".to_string()];

        if management {
            let cli_id = req.cli_id.as_deref().unwrap_or("");
            let operation = req.operation.as_deref().unwrap_or("");
            let cli = find_cli_def(cli_id).unwrap();
            let mut installed = find_cli(cli.command, &env);
            if operation == "update" && installed.is_none() {
                env = env_cache.terminal_environment(true).await;
                installed = find_cli(cli.command, &env);
            }
            if operation == "install" && installed.is_some() {
                return json!({ "error": "此 CLI 已安装，请回启动台刷新后选择更新。" });
            }
            if operation == "update" && installed.is_none() {
                return json!({ "error": "此 CLI 已移除，请回启动台刷新后选择安装。" });
            }
            let command = if operation == "install" {
                cli.install_command
            } else {
                cli.update_command
            };
            let script = if cli_id == "antigravity" && operation == "install" {
                format!(
                    "{command}; if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {{ exit $LASTEXITCODE }}; exit 0"
                )
            } else {
                let mut parts = command.split(' ');
                let name = parts.next().unwrap_or("");
                let argv: Vec<&str> = parts.collect();
                let file = if name == cli.command {
                    installed
                } else {
                    match find_cli(name, &env) {
                        Some(found) => Some(found),
                        None => {
                            env = env_cache.terminal_environment(true).await;
                            find_cli(name, &env)
                        }
                    }
                };
                let Some(file) = file else {
                    return json!({ "error": format!("未找到 {name}，请安装后重试。") });
                };
                let mut quoted = vec![quote_ps(&file)];
                for a in argv {
                    quoted.push(quote_ps(a));
                }
                format!("& {}; exit $LASTEXITCODE", quoted.join(" "))
            };
            let body = format!(
                "$ErrorActionPreference = 'Stop'; try {{ {script} }} catch {{ [Console]::Error.WriteLine($_.Exception.Message); exit 1 }}"
            );
            args = vec![
                "-NoLogo".to_string(),
                "-NoProfile".to_string(),
                "-EncodedCommand".to_string(),
                encode_ps_command(&body),
            ];
        } else if req.target == "shell" {
            let detected = env_cache.detect_shells(false).await;
            let chosen = req
                .shell_id
                .as_deref()
                .and_then(|sid| detected.iter().find(|item| item.id == sid))
                .or_else(|| detected.first());
            if let Some(shell) = chosen {
                executable = shell.executable.clone();
                args = shell.args.clone();
            }
        } else {
            let cli = find_cli_def(&req.target).unwrap();
            let file = match find_cli(cli.command, &env) {
                Some(found) => Some(found),
                None => {
                    env = env_cache.terminal_environment(true).await;
                    find_cli(cli.command, &env)
                }
            };
            let Some(file) = file else {
                return json!({
                    "error": format!("未检测到 {}，可在启动台查看安装信息。", cli.command)
                });
            };
            let resume_id = match req.resume_id.as_deref().map(str::trim) {
                Some(raw) if !raw.is_empty() && req.mode.as_deref() == Some("resume") => {
                    match validate_resume_id(&req.target, raw, std::path::Path::new(&home_dir())) {
                        Some(valid) => Some(valid),
                        None => return json!({ "error": "会话记录无效或已删除，请刷新历史记录后重试。" }),
                    }
                }
                _ => None,
            };
            let mut cli_args = build_launch_args(
                &req.target,
                req.mode.as_deref(),
                resume_id.as_deref(),
            );
            if let Some(model) = req.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if !model_re().is_match(model) {
                    return json!({ "error": "模型 ID 格式无效。" });
                }
                let flag = match req.target.as_str() {
                    "pi" | "antigravity" | "claude" => Some("--model"),
                    "codex" | "gemini" | "opencode" => Some("-m"),
                    _ => None,
                };
                if let Some(flag) = flag {
                    cli_args.push(flag.to_string());
                    cli_args.push(model.to_string());
                }
            }
            if let Some(effort) = req.effort.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                match req.target.as_str() {
                    "pi" => {
                        let levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
                        if !levels.contains(&effort) {
                            return json!({ "error": "不支持的推理强度。" });
                        }
                        cli_args.push("--thinking".to_string());
                        cli_args.push(effort.to_string());
                    }
                    "antigravity" => {
                        let levels = ["low", "medium", "high", "xhigh", "max"];
                        if !levels.contains(&effort) {
                            return json!({ "error": "不支持的推理强度。" });
                        }
                        cli_args.push("--effort".to_string());
                        cli_args.push(effort.to_string());
                    }
                    "codex" => {
                        let levels = ["low", "medium", "high", "xhigh"];
                        if !levels.contains(&effort) {
                            return json!({ "error": "不支持的推理强度。" });
                        }
                        cli_args.push("-c".to_string());
                        cli_args.push(format!("model_reasoning_effort={effort}"));
                    }
                    _ => {}
                }
            }
            if let Some(extra) = req.extra_args.as_deref() {
                match validate_extra_args(extra) {
                    Ok(valid_args) => cli_args.extend(valid_args),
                    Err(msg) => return json!({ "error": msg }),
                }
            }

            let handoff = req.handoff_path.as_deref().filter(|path| !path.trim().is_empty());
            let collab_prompt = req
                .collab_prompt_path
                .as_deref()
                .filter(|path| !path.trim().is_empty());
            if let Some(raw) = collab_prompt.filter(|_| req.mode.as_deref().unwrap_or("new") == "new") {
                let Some(path) = validate_collab_prompt_path(raw) else {
                    return json!({ "error": "协同任务提示词文件不存在或无效。" });
                };
                cli_args.extend(collab_launch_args(&req.target, &path));
            } else if let Some(raw) = handoff.filter(|_| req.mode.as_deref().unwrap_or("new") == "new") {
                let Some(path) = validate_handoff_path(raw) else {
                    return json!({ "error": "接力记录不存在或已被清理，请重新发起接力。" });
                };
                cli_args.extend(handoff_launch_args(&req.target, &path));
            }

            if req.target == "pi" {
                // ConPTY drops cursor-only moves while the cursor is hidden, so Pi's IME cursor
                // positioning never reaches xterm.js and the composition box jumps to wherever
                // the last redraw ended. Showing the hardware cursor keeps those moves.
                // An explicit `showHardwareCursor` in Pi settings still takes precedence.
                env.entry("PI_HARDWARE_CURSOR".to_string())
                    .or_insert_with(|| "1".to_string());
            }

            if file.to_ascii_lowercase().ends_with(".exe") {
                executable = file;
                args = cli_args;
            } else {
                if is_batch_file(&file) && !cli_args.iter().all(|a| is_cmd_safe_arg(a)) {
                    return json!({ "error": "启动参数包含 cmd 特殊字符，已拒绝启动。" });
                }
                let arg_part = if cli_args.is_empty() {
                    String::new()
                } else {
                    let quoted: Vec<String> = cli_args.iter().map(|a| quote_ps(a)).collect();
                    format!(" {}", quoted.join(" "))
                };
                let script = format!("& {}{}; exit $LASTEXITCODE", quote_ps(&file), arg_part);
                args = vec![
                    "-NoLogo".to_string(),
                    "-NoProfile".to_string(),
                    "-EncodedCommand".to_string(),
                    encode_ps_command(&script),
                ];
            }
        }

        {
            let map = self.sessions.lock().unwrap();
            if map.contains_key(&id) || map.len() >= MAX_SESSIONS {
                return json!({ "error": format!("最多可同时运行 {MAX_SESSIONS} 个终端。") });
            }
            if management {
                if let Some(cid) = req.cli_id.as_deref() {
                    if map.values().any(|s| s.managing.as_deref() == Some(cid)) {
                        return json!({ "error": "此 CLI 已有安装或更新任务在运行。" });
                    }
                }
            }
        }

        let Ok(spawned) = spawn_conpty(
            &executable,
            &args,
            &resolved_cwd,
            req.cols as u16,
            req.rows as u16,
            &env,
        ) else {
            return json!({ "error": "无法启动 Windows 伪终端，请确认当前系统支持 ConPTY。" });
        };

        let killer = spawned.process.clone_killer();
        let flow = Arc::new(FlowControl::new());
        let pty = spawned.pty;
        let mut reader = spawned.reader;
        let mut writer = spawned.writer;
        let process = spawned.process;
        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>();
        let image_state = Arc::new(Mutex::new(SessionImageState::default()));

        {
            let mut map = self.sessions.lock().unwrap();
            if map.contains_key(&id) || map.len() >= MAX_SESSIONS {
                killer.kill();
                let handle = take_pty(&pty);
                drop(map);
                drop(handle);
                return json!({ "error": format!("最多可同时运行 {MAX_SESSIONS} 个终端。") });
            }
            map.insert(
                id,
                SessionEntry {
                    pty: Arc::clone(&pty),
                    input_tx,
                    killer,
                    flow: Arc::clone(&flow),
                    managing: management.then(|| req.cli_id.clone().unwrap_or_default()),
                    image_state,
                },
            );
        }

        // Dedicated per-session writer thread preserves strict FIFO input order without holding
        // the global sessions mutex or blocking the Tauri main thread.
        std::thread::spawn(move || {
            while let Ok(chunk) = input_rx.recv() {
                if writer.write_all(&chunk).is_err() {
                    break;
                }
                let _ = writer.flush();
            }
        });

        // Watch child exit on a dedicated thread, drop PseudoConsoleHandle (ClosePseudoConsole)
        // to flush remaining output & signal EOF to the reader thread, wake paused flow control,
        // then forward exit code.
        let (exit_tx, exit_rx) = mpsc::channel::<i32>();
        let pty_for_waiter = Arc::clone(&pty);
        let flow_for_waiter = Arc::clone(&flow);
        std::thread::spawn(move || {
            let code = process.wait();
            drop(take_pty(&pty_for_waiter));
            let _ = exit_tx.send(code);
            flow_for_waiter.mark_exited();
        });

        let sessions_ref = Arc::clone(&self.sessions);
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let mut pending = Vec::new();
            // Once the session is closed, keep reading and discard output until EOF. ConPTY only
            // finishes closing after its output pipe drains; stopping early would stall it.
            let mut discarding = false;
            loop {
                if !discarding && !flow.wait_if_paused() {
                    discarding = true;
                }
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(_) if discarding => {}
                    Ok(n) => {
                        pending.extend_from_slice(&buf[..n]);
                        let text = drain_utf8_chunk(&mut pending);
                        if !text.is_empty() {
                            let bytes = text.len();
                            if !flow.record_sent(bytes) {
                                discarding = true;
                                continue;
                            }
                            let _ = app.emit("motion:data", DataEvent { id, data: text, bytes });
                        }
                    }
                    Err(_) => break,
                }
            }
            drop(reader);
            if !discarding && !pending.is_empty() {
                let tail = String::from_utf8_lossy(&pending).into_owned();
                let bytes = tail.len();
                if flow.record_sent(bytes) {
                    let _ = app.emit("motion:data", DataEvent { id, data: tail, bytes });
                }
            }

            let exit_code = match exit_rx.recv_timeout(std::time::Duration::from_secs(10)) {
                Ok(code) => code,
                Err(_) => -1,
            };

            // A closed session's reader can outlive its map entry, and the renderer may have reused
            // the id for a new session meanwhile: only remove the entry this reader created.
            let removed = {
                let mut map = sessions_ref.lock().unwrap();
                match map.get(&id) {
                    Some(entry) if Arc::ptr_eq(&entry.flow, &flow) => map.remove(&id),
                    _ => None,
                }
            };
            if let Some(entry) = removed {
                entry.flow.mark_closed();
                drop(take_pty(&entry.pty));
                cleanup_session_images(&entry.image_state);
                let _ = app.emit("motion:exit", ExitEvent { id, code: exit_code });
            }
        });

        let cwd_clone = resolved_cwd.clone();
        let git_branch = tokio::task::spawn_blocking(move || read_git_branch(&cwd_clone))
            .await
            .unwrap_or_default();

        json!({
            "ok": true,
            "cwd": resolved_cwd,
            "gitBranch": git_branch
        })
    }

    pub fn write_input(&self, id: u64, data: String) {
        if data.len() > 1024 * 1024 {
            return;
        }
        let tx = {
            let map = self.sessions.lock().unwrap();
            map.get(&id).map(|session| session.input_tx.clone())
        };
        if let Some(sender) = tx {
            let _ = sender.send(data.into_bytes());
        }
    }

    pub fn acknowledge_output(&self, id: u64, bytes: usize) {
        let flow = {
            let map = self.sessions.lock().unwrap();
            map.get(&id).map(|session| Arc::clone(&session.flow))
        };
        if let Some(flow) = flow {
            flow.acknowledge(bytes);
        }
    }

    pub fn resize(&self, id: u64, cols: i64, rows: i64) {
        if !valid_dimensions(cols, rows) {
            return;
        }
        let pty_arc = {
            let map = self.sessions.lock().unwrap();
            map.get(&id).map(|session| Arc::clone(&session.pty))
        };
        if let Some(pty_arc) = pty_arc {
            if let Some(pty) = pty_arc.lock().unwrap().as_ref() {
                let _ = pty.resize(cols as u16, rows as u16);
            }
        }
    }

    pub async fn paste_clipboard(&self, id: u64) -> Value {
        let image_state = {
            let map = self.sessions.lock().unwrap();
            map.get(&id).map(|session| Arc::clone(&session.image_state))
        };
        let Some(image_state) = image_state else {
            return json!({ "error": "终端已关闭。" });
        };
        tokio::task::spawn_blocking(move || read_clipboard_into_session(&image_state))
            .await
            .unwrap_or_else(|_| json!({ "error": "无法读取剪贴板或保存临时截图。" }))
    }

    pub fn close_session(&self, id: u64) {
        let removed = {
            let mut map = self.sessions.lock().unwrap();
            map.remove(&id)
        };
        if let Some(entry) = removed {
            release_session_resources(entry);
        }
    }

    pub fn close_all(&self) {
        let entries: Vec<SessionEntry> = {
            let mut map = self.sessions.lock().unwrap();
            map.drain().map(|(_, v)| v).collect()
        };
        for entry in entries {
            release_session_resources(entry);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drains_split_utf8_without_corrupting_cjk() {
        let chinese = "中文测试";
        let raw = chinese.as_bytes();
        let mut pending = raw[..5].to_vec(); // "中" (3 bytes) + first 2 bytes of "文"
        let first = drain_utf8_chunk(&mut pending);
        assert_eq!(first, "中");
        assert_eq!(pending.len(), 2);

        pending.extend_from_slice(&raw[5..]);
        let second = drain_utf8_chunk(&mut pending);
        assert_eq!(second, "文测试");
        assert!(pending.is_empty());
    }

    #[test]
    fn drains_fully_invalid_chunk_without_recursing() {
        // A full read buffer of stray continuation bytes must not overflow the reader stack.
        let mut pending = vec![0x80u8; 8192];
        let text = drain_utf8_chunk(&mut pending);
        assert_eq!(text.chars().count(), 8192);
        assert!(text.chars().all(|c| c == '\u{FFFD}'));
        assert!(pending.is_empty());

        // Invalid bytes interleaved with valid text keep the text and one U+FFFD per bad byte.
        let mut mixed = b"a\xFFb\xFEc".to_vec();
        assert_eq!(drain_utf8_chunk(&mut mixed), "a\u{FFFD}b\u{FFFD}c");
        assert!(mixed.is_empty());

        // An invalid byte followed by an incomplete sequence: replace the former, keep the latter.
        let mut tail = b"\xFF\xe4\xb8".to_vec();
        assert_eq!(drain_utf8_chunk(&mut tail), "\u{FFFD}");
        assert_eq!(tail, b"\xe4\xb8");
    }

    #[test]
    fn flow_control_watermarks_pause_and_resume() {
        let flow = FlowControl::new();
        assert!(flow.record_sent(OUTPUT_HIGH_WATERMARK));
        {
            let st = flow.state.lock().unwrap();
            assert!(st.paused);
        }
        flow.acknowledge(OUTPUT_HIGH_WATERMARK - OUTPUT_LOW_WATERMARK);
        {
            let st = flow.state.lock().unwrap();
            assert!(!st.paused);
        }

        assert!(flow.record_sent(OUTPUT_HIGH_WATERMARK));
        flow.mark_exited();
        assert!(flow.wait_if_paused());
    }

    #[test]
    fn conpty_runs_cmd_and_reads_output() {
        let env = crate::env::build_terminal_environment();
        let cwd = crate::env::home_dir();
        let spawned = spawn_conpty(
            &crate::env::cmd_exe(),
            &["/C".to_string(), "echo CONPTY_OK".to_string()],
            &cwd,
            80,
            24,
            &env,
        )
        .expect("spawn ConPTY");

        let pty = spawned.pty;
        let process = spawned.process;
        let mut reader = spawned.reader;
        let _writer = spawned.writer;

        let waiter = std::thread::spawn(move || {
            let code = process.wait();
            drop(pty.lock().unwrap().take());
            code
        });

        let mut collected = String::new();
        let mut buf = [0u8; 4096];
        let mut pending = Vec::new();
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            pending.extend_from_slice(&buf[..n]);
            collected.push_str(&drain_utf8_chunk(&mut pending));
        }
        let exit_code = waiter.join().expect("join waiter");
        assert_eq!(exit_code, 0);
        assert!(
            collected.contains("CONPTY_OK"),
            "expected CONPTY_OK in output, got: {collected:?}"
        );
    }
}
