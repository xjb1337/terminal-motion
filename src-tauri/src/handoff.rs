//! Hands a conversation over to another CLI: exports the user and assistant text of a session
//! log to a Markdown file and builds the launch arguments that make the next CLI read it.

use crate::cli_catalog::find_cli_def;
use crate::context_usage::{line_head, ContextUsageCache, ContextUsageRequest};
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

/// Longest single message kept, in characters.
const MAX_MESSAGE_CHARS: usize = 4_000;
/// Size budget for all messages. Pi inlines the file into its first prompt, so this also caps
/// that prompt (about 40k Chinese characters).
const MAX_TOTAL_BYTES: usize = 120_000;
const KEEP_FILES_FOR: Duration = Duration::from_secs(7 * 24 * 60 * 60);

#[derive(Debug, Clone, Copy, PartialEq)]
enum Role {
    User,
    Assistant,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffFile {
    pub path: String,
    pub message_count: usize,
    pub omitted_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LatestAnswerResponse {
    pub cli_id: String,
    pub cli_name: String,
    pub content: String,
    pub source: String,
}

fn latest_assistant_from_messages(messages: &[(Role, String)]) -> Option<String> {
    messages
        .iter()
        .rev()
        .find(|(role, text)| *role == Role::Assistant && !text.trim().is_empty())
        .map(|(_, text)| text.trim().to_string())
}

pub fn latest_assistant_answer(
    cache: &ContextUsageCache,
    home_dir: &Path,
    req: &ContextUsageRequest,
) -> Result<LatestAnswerResponse, String> {
    let cli_id = req.cli_id.trim().to_ascii_lowercase();
    let cli = find_cli_def(&cli_id)
        .filter(|_| matches!(cli_id.as_str(), "codex" | "claude" | "pi" | "antigravity"))
        .ok_or_else(|| "当前会话不支持结构化对话读取。".to_string())?;
    let transcript = cache
        .transcript_path(home_dir, req)
        .ok_or_else(|| "尚未找到结构化对话记录。".to_string())?;
    let messages = read_messages(&cli_id, &transcript);
    let content = latest_assistant_from_messages(&messages)
        .ok_or_else(|| "对话记录中暂无助手回答。".to_string())?;
    Ok(LatestAnswerResponse {
        cli_id,
        cli_name: cli.name.to_string(),
        content,
        source: "transcript".to_string(),
    })
}

pub fn handoff_dir() -> PathBuf {
    std::env::temp_dir().join("terminal-motion-handoff")
}

pub fn export_handoff(
    cache: &ContextUsageCache,
    home_dir: &Path,
    req: &ContextUsageRequest,
) -> Result<HandoffFile, String> {
    let cli_id = req.cli_id.trim().to_ascii_lowercase();
    let cli = find_cli_def(&cli_id)
        .filter(|_| matches!(cli_id.as_str(), "codex" | "claude" | "pi" | "antigravity"))
        .ok_or_else(|| "这个 CLI 的对话记录暂不支持接力。".to_string())?;
    let transcript = cache
        .transcript_path(home_dir, req)
        .ok_or_else(|| "还没找到这个会话的对话记录，先完成一轮对话再试。".to_string())?;
    let messages = read_messages(&cli_id, &transcript);
    if messages.is_empty() {
        return Err("这个会话里还没有可以交接的对话内容。".to_string());
    }

    let (body, omitted_count) = render_messages(&messages);
    let header = format!(
        "# 对话接力记录\n\n- 来源：{}\n- 原始记录：{}\n- 项目目录：{}\n\n\
         以下整理了这次对话中的用户消息和助手的文字回复，工具调用和命令输出没有收录。\
         代码和文件的当前状态以项目目录为准。\n\n",
        cli.name,
        transcript.to_string_lossy(),
        req.cwd,
    );

    let dir = handoff_dir();
    fs::create_dir_all(&dir).map_err(|_| "无法创建接力记录目录。".to_string())?;
    prune_old_files(&dir);
    let file_name = format!("handoff-{cli_id}-{}.md", uuid::Uuid::new_v4().simple());
    let path = dir.join(file_name);
    fs::write(&path, header + &body).map_err(|_| "无法写入接力记录。".to_string())?;

    Ok(HandoffFile {
        path: path.to_string_lossy().into_owned(),
        message_count: messages.len() - omitted_count,
        omitted_count,
    })
}

/// Accepts only Markdown files this module wrote, so the renderer cannot make a CLI read an
/// arbitrary path through the launch prompt.
pub fn validate_handoff_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let root = fs::canonicalize(handoff_dir()).ok()?;
    let path = fs::canonicalize(trimmed).ok()?;
    let is_markdown = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"));
    (path.starts_with(&root) && is_markdown && path.is_file()).then(|| trimmed.to_string())
}

/// Arguments that start `target` with a first prompt pointing at the handoff file.
/// The prompt avoids cmd.exe metacharacters because most CLIs are `.cmd` shims.
pub fn handoff_launch_args(target: &str, path: &str) -> Vec<String> {
    let read_prompt = format!(
        "这是从其他 CLI 接力过来的对话。请先阅读 {path} 中的对话记录，\
         弄清目标、已完成的工作和未完成的事项，然后用几句话说明你的理解，等我给出下一步指示。"
    );
    match target {
        // Pi inlines `@file` into the first prompt itself.
        "pi" => vec![
            format!("@{path}"),
            "上面附带的是从其他 CLI 接力过来的对话记录。请弄清目标、已完成的工作和未完成的事项，\
             然后用几句话说明你的理解，等我给出下一步指示。"
                .to_string(),
        ],
        "antigravity" | "gemini" => vec!["--prompt-interactive".to_string(), read_prompt],
        "opencode" => vec!["--prompt".to_string(), read_prompt],
        _ => vec![read_prompt],
    }
}

fn read_messages(cli_id: &str, path: &Path) -> Vec<(Role, String)> {
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    let mut messages: Vec<(Role, String)> = Vec::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let line = line.trim();
        // Codex and Antigravity name the entry type near the start of the line; checking it
        // first skips parsing large tool-output lines.
        let head = line_head(line, 400);
        let candidate = match cli_id {
            "codex" => {
                head.contains("\"type\":\"response_item\"") && head.contains("\"type\":\"message\"")
            }
            "antigravity" => {
                head.contains("\"USER_INPUT\"") || head.contains("\"PLANNER_RESPONSE\"")
            }
            _ => !line.is_empty(),
        };
        if !candidate {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let message = match cli_id {
            "codex" => codex_message(&obj),
            "claude" => claude_message(&obj),
            "pi" => pi_message(&obj),
            _ => antigravity_message(&obj),
        };
        let Some((role, text)) = message else {
            continue;
        };
        match messages.last_mut() {
            Some((last_role, last_text)) if *last_role == role => {
                last_text.push_str("\n\n");
                last_text.push_str(&text);
            }
            _ => messages.push((role, text)),
        }
    }
    messages
}

/// Context the CLIs inject as user messages (AGENTS.md, environment, command echoes) starts
/// with one of these markers; real requests rarely do.
fn is_injected(text: &str) -> bool {
    let trimmed = text.trim_start();
    trimmed.starts_with("# AGENTS.md")
        || trimmed.starts_with("<environment_context>")
        || trimmed.starts_with("<INSTRUCTIONS>")
        || trimmed.starts_with("<user_instructions>")
        || trimmed.starts_with("<system-reminder>")
        || trimmed.starts_with("<command-message>")
        || trimmed.starts_with("<local-command-")
}

/// Text parts of a message content block. Injected context is dropped from user messages only:
/// an assistant answer is free to start with `<` (HTML, JSX, SVG) and must be kept.
fn joined_text(content: &Value, role: Role) -> String {
    let parts: Vec<&str> = match content {
        Value::String(text) => vec![text.as_str()],
        Value::Array(items) => items
            .iter()
            .filter(|item| {
                matches!(
                    item.get("type").and_then(Value::as_str),
                    Some("text" | "input_text" | "output_text")
                )
            })
            .filter_map(|item| item.get("text").and_then(Value::as_str))
            .collect(),
        _ => Vec::new(),
    };
    parts
        .into_iter()
        .map(str::trim)
        .filter(|text| !text.is_empty() && (role == Role::Assistant || !is_injected(text)))
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn non_empty(role: Role, text: String) -> Option<(Role, String)> {
    (!text.is_empty()).then_some((role, text))
}

fn codex_message(obj: &Value) -> Option<(Role, String)> {
    let payload = obj.get("payload")?;
    let role = match payload.get("role").and_then(Value::as_str)? {
        "user" => Role::User,
        // Progress notes between tool calls add little once the final answer is there.
        "assistant" if payload.get("phase").and_then(Value::as_str) != Some("commentary") => {
            Role::Assistant
        }
        _ => return None,
    };
    non_empty(role, joined_text(payload.get("content")?, role))
}

fn claude_message(obj: &Value) -> Option<(Role, String)> {
    let skipped = obj.get("isSidechain").and_then(Value::as_bool).unwrap_or(false)
        || obj.get("isMeta").and_then(Value::as_bool).unwrap_or(false);
    if skipped {
        return None;
    }
    let role = match obj.get("type").and_then(Value::as_str)? {
        "user" => Role::User,
        "assistant" => Role::Assistant,
        _ => return None,
    };
    non_empty(role, joined_text(obj.get("message")?.get("content")?, role))
}

fn pi_message(obj: &Value) -> Option<(Role, String)> {
    if obj.get("type").and_then(Value::as_str) != Some("message") {
        return None;
    }
    let msg = obj.get("message")?;
    let role = match msg.get("role").and_then(Value::as_str)? {
        "user" => Role::User,
        "assistant"
            if !matches!(
                msg.get("stopReason").and_then(Value::as_str),
                Some("aborted" | "error")
            ) =>
        {
            Role::Assistant
        }
        _ => return None,
    };
    non_empty(role, joined_text(msg.get("content")?, role))
}

fn antigravity_message(obj: &Value) -> Option<(Role, String)> {
    let content = obj.get("content").and_then(Value::as_str)?;
    match obj.get("type").and_then(Value::as_str)? {
        "USER_INPUT" => {
            let request = content
                .split_once("<USER_REQUEST>")
                .map(|(_, rest)| rest.split("</USER_REQUEST>").next().unwrap_or(rest))
                .unwrap_or(content)
                .trim();
            (!is_injected(request)).then(|| non_empty(Role::User, request.to_string()))?
        }
        // Responses that call tools only narrate the next step.
        "PLANNER_RESPONSE"
            if !obj
                .get("tool_calls")
                .and_then(Value::as_array)
                .is_some_and(|calls| !calls.is_empty()) =>
        {
            non_empty(Role::Assistant, content.trim().to_string())
        }
        _ => None,
    }
}

/// Values that look like credentials. The handoff file is handed to another vendor's model,
/// so keys pasted into the chat must not travel with it.
fn secret_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(concat!(
            r#"(?i)(?P<name>[A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD)[A-Z0-9_]*)"#,
            r#"(?P<sep>"?\s*[:=]\s*["']?)[^\s"'`;,]{6,}"#,
            r#"|sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9]{30,}"#,
            r#"|xox[abpr]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._~+/=-]{20,}"#,
        ))
        .expect("valid secret regex")
    })
}

fn markdown_heading_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?m)^#{1,6}\s+(.+?)\s*#*\s*$").expect("valid heading regex"))
}

/// Masks credentials and turns headings inside a message into bold lines, so they cannot be
/// mistaken for the 用户 / 助手 section headings.
fn clean_message(text: &str) -> String {
    let masked = secret_re().replace_all(text, |caps: &regex::Captures| match caps.name("name") {
        Some(name) => format!("{}{}***", name.as_str(), &caps["sep"]),
        None => "***".to_string(),
    });
    markdown_heading_re().replace_all(&masked, "**$1**").into_owned()
}

/// Renders messages as Markdown. The first user message (usually the goal) is always kept;
/// the rest are filled in from the newest backwards until the size budget runs out.
fn render_messages(messages: &[(Role, String)]) -> (String, usize) {
    let blocks: Vec<String> = messages
        .iter()
        .map(|(role, text)| {
            let label = match role {
                Role::User => "用户",
                Role::Assistant => "助手",
            };
            let text = clean_message(text);
            let body = if text.chars().count() > MAX_MESSAGE_CHARS {
                let head: String = text.chars().take(MAX_MESSAGE_CHARS).collect();
                format!("{head}\n\n（这条消息过长，后面的内容已省略）")
            } else {
                text
            };
            format!("## {label}\n\n{body}\n\n")
        })
        .collect();

    let mut used = blocks[0].len();
    let mut recent = Vec::new();
    for block in blocks[1..].iter().rev() {
        if used + block.len() > MAX_TOTAL_BYTES {
            break;
        }
        used += block.len();
        recent.push(block.as_str());
    }
    let omitted = blocks.len() - 1 - recent.len();

    let mut out = blocks[0].clone();
    if omitted > 0 {
        out.push_str(&format!("> 中间省略了 {omitted} 条消息，完整内容见原始记录。\n\n"));
    }
    out.extend(recent.into_iter().rev().map(str::to_string));
    (out, omitted)
}

fn prune_old_files(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let is_handoff = entry.file_name().to_string_lossy().starts_with("handoff-");
        let expired = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .is_some_and(|age| age > KEEP_FILES_FOR);
        if is_handoff && expired {
            let _ = fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_lines(name: &str, lines: &[Value]) -> PathBuf {
        let path = std::env::temp_dir().join(format!("tm-handoff-{name}-{}.jsonl", uuid::Uuid::new_v4()));
        let text: Vec<String> = lines.iter().map(Value::to_string).collect();
        fs::write(&path, text.join("\n") + "\n").unwrap();
        path
    }

    fn texts(cli: &str, lines: &[Value]) -> Vec<(Role, String)> {
        let path = write_lines(cli, lines);
        let messages = read_messages(cli, &path);
        let _ = fs::remove_file(path);
        messages
    }

    #[test]
    fn masks_secrets_and_demotes_headings() {
        let fake = "Q".repeat(24);
        let text = format!(
            "$env:GEMINI_API_KEY=\"{fake}\"; agy --model x\n\"apiKey\": \"{fake}\"\n\
             key sk-{fake} and ghp_{fake}{fake}\n## 高优先级\nTOKEN_LIMIT 不是密钥 = 12"
        );
        let cleaned = clean_message(&text);
        assert!(!cleaned.contains(&fake), "{cleaned}");
        assert!(cleaned.contains("$env:GEMINI_API_KEY=\"***\"; agy --model x"));
        assert!(cleaned.contains("\"apiKey\": \"***"));
        assert!(cleaned.contains("**高优先级**"));
        assert!(cleaned.contains("TOKEN_LIMIT 不是密钥 = 12"));
    }

    #[test]
    fn extracts_user_and_assistant_text_from_each_cli() {
        let codex = texts("codex", &[
            json!({"type": "response_item", "payload": {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "system"}]}}),
            json!({"type": "response_item", "payload": {"type": "message", "role": "user", "content": [
                {"type": "input_text", "text": "# AGENTS.md instructions"},
                {"type": "input_text", "text": "<environment_context>x</environment_context>"}]}}),
            json!({"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "修复登录"}]}}),
            json!({"type": "response_item", "payload": {"type": "message", "role": "assistant", "phase": "commentary", "content": [{"type": "output_text", "text": "先看代码"}]}}),
            json!({"type": "response_item", "payload": {"type": "function_call_output", "output": "big"}}),
            json!({"type": "response_item", "payload": {"type": "message", "role": "assistant", "phase": "final_answer", "content": [{"type": "output_text", "text": "已修复"}]}}),
        ]);
        assert_eq!(codex, vec![(Role::User, "修复登录".into()), (Role::Assistant, "已修复".into())]);

        let claude = texts("claude", &[
            json!({"type": "user", "isMeta": true, "message": {"content": "Caveat"}}),
            json!({"type": "user", "message": {"content": "加个测试"}}),
            json!({"type": "assistant", "message": {"id": "m1", "content": [{"type": "text", "text": "好的"}]}}),
            json!({"type": "assistant", "message": {"id": "m1", "content": [{"type": "tool_use", "name": "Bash"}]}}),
            json!({"type": "user", "message": {"content": [{"type": "tool_result", "content": "ok"}]}}),
            json!({"type": "assistant", "isSidechain": true, "message": {"content": [{"type": "text", "text": "子代理"}]}}),
            json!({"type": "assistant", "message": {"id": "m2", "content": [{"type": "text", "text": "测试已加"}]}}),
        ]);
        assert_eq!(claude, vec![(Role::User, "加个测试".into()), (Role::Assistant, "好的\n\n测试已加".into())]);

        let pi = texts("pi", &[
            json!({"type": "session", "cwd": "E:\\p"}),
            json!({"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": "审查项目"}]}}),
            json!({"type": "message", "message": {"role": "assistant", "stopReason": "aborted", "content": [{"type": "text", "text": "中断"}]}}),
            json!({"type": "message", "message": {"role": "toolResult", "content": [{"type": "text", "text": "out"}]}}),
            json!({"type": "message", "message": {"role": "assistant", "content": [{"type": "text", "text": "发现两个问题"}, {"type": "toolCall"}]}}),
        ]);
        assert_eq!(pi, vec![(Role::User, "审查项目".into()), (Role::Assistant, "发现两个问题".into())]);

        let agy = texts("antigravity", &[
            json!({"type": "USER_INPUT", "content": "<USER_REQUEST>\n优化启动速度\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>x</USER_SETTINGS_CHANGE>"}),
            json!({"type": "PLANNER_RESPONSE", "content": "先测一下", "tool_calls": [{"name": "run"}]}),
            json!({"type": "GENERIC", "content": "tool output"}),
            json!({"type": "PLANNER_RESPONSE", "content": "启动快了 40%"}),
        ]);
        assert_eq!(agy, vec![(Role::User, "优化启动速度".into()), (Role::Assistant, "启动快了 40%".into())]);
    }

    #[test]
    fn keeps_first_request_and_newest_messages_within_budget() {
        let filler = "长".repeat(3_000);
        let mut messages = vec![(Role::User, "最初的目标".to_string())];
        for index in 0..30 {
            let role = if index % 2 == 0 { Role::Assistant } else { Role::User };
            messages.push((role, format!("第{index}条 {filler}")));
        }
        messages.push((Role::Assistant, "x".repeat(MAX_MESSAGE_CHARS + 10)));

        let (text, omitted) = render_messages(&messages);
        assert!(text.starts_with("## 用户\n\n最初的目标"));
        assert!(omitted > 0 && text.contains(&format!("中间省略了 {omitted} 条消息")));
        assert!(text.contains("第29条") && !text.contains("第0条"));
        assert!(text.contains("（这条消息过长，后面的内容已省略）"));
        assert!(text.len() <= MAX_TOTAL_BYTES + 200);
    }

    #[test]
    fn validates_handoff_paths_and_builds_prompts() {
        let dir = handoff_dir();
        fs::create_dir_all(&dir).unwrap();
        let inside = dir.join(format!("handoff-test-{}.md", uuid::Uuid::new_v4().simple()));
        fs::write(&inside, "# x").unwrap();
        let outside = std::env::temp_dir().join(format!("tm-outside-{}.md", uuid::Uuid::new_v4().simple()));
        fs::write(&outside, "# x").unwrap();

        let inside_str = inside.to_string_lossy().into_owned();
        assert_eq!(validate_handoff_path(&inside_str), Some(inside_str.clone()));
        assert!(validate_handoff_path(&outside.to_string_lossy()).is_none());
        assert!(validate_handoff_path(&dir.join("missing.md").to_string_lossy()).is_none());
        assert!(validate_handoff_path(&dir.join("..").join(outside.file_name().unwrap()).to_string_lossy()).is_none());

        assert_eq!(handoff_launch_args("pi", &inside_str)[0], format!("@{inside_str}"));
        assert_eq!(handoff_launch_args("antigravity", &inside_str)[0], "--prompt-interactive");
        let codex = handoff_launch_args("codex", &inside_str);
        assert_eq!(codex.len(), 1);
        assert!(codex[0].contains(&inside_str));
        for target in ["pi", "codex", "claude", "antigravity", "gemini", "opencode"] {
            for arg in handoff_launch_args(target, &inside_str) {
                assert!(crate::env::is_cmd_safe_arg(&arg), "{target}: {arg}");
            }
        }

        let _ = fs::remove_file(inside);
        let _ = fs::remove_file(outside);
    }

    #[test]
    fn extracts_latest_non_empty_assistant_answer() {
        let messages = vec![
            (Role::User, "hi".to_string()),
            (Role::Assistant, "# First\n\n$E=mc^2$".to_string()),
            (Role::User, "more".to_string()),
            (Role::Assistant, "  ## Final Answer\n\n```rs\nfn main() {}\n```  ".to_string()),
            (Role::Assistant, "   ".to_string()),
        ];
        assert_eq!(
            latest_assistant_from_messages(&messages).as_deref(),
            Some("## Final Answer\n\n```rs\nfn main() {}\n```")
        );
        assert!(latest_assistant_from_messages(&[(Role::User, "only user".to_string())]).is_none());
    }

    #[test]
    fn keeps_markup_answers_and_only_drops_injected_user_context() {
        let claude = |kind: &str, text: &str| {
            serde_json::json!({
                "type": kind,
                "message": { "role": kind, "content": [{ "type": "text", "text": text }] }
            })
        };
        // Assistant answers may legitimately start with markup.
        assert_eq!(
            claude_message(&claude("assistant", "<div class=\"x\">done</div>")).map(|(_, t)| t),
            Some("<div class=\"x\">done</div>".to_string())
        );
        // Injected context is dropped from user rows only.
        assert!(claude_message(&claude("user", "<system-reminder>be brief</system-reminder>")).is_none());
        assert_eq!(
            claude_message(&claude("user", "<svg>broken</svg> 请修复")).map(|(_, t)| t),
            Some("<svg>broken</svg> 请修复".to_string())
        );
        let codex = serde_json::json!({
            "type": "response_item",
            "payload": { "role": "assistant", "content": [{ "type": "output_text", "text": "<Button />" }] }
        });
        assert_eq!(codex_message(&codex).map(|(_, t)| t), Some("<Button />".to_string()));

        // Antigravity: an empty or absent tool_calls list is a final answer, a populated one is not.
        let planner = |calls: serde_json::Value| {
            serde_json::json!({ "type": "PLANNER_RESPONSE", "content": "All done", "tool_calls": calls })
        };
        let done = Some("All done".to_string());
        assert_eq!(antigravity_message(&planner(serde_json::json!([]))).map(|(_, t)| t), done.clone());
        assert_eq!(antigravity_message(&planner(serde_json::Value::Null)).map(|(_, t)| t), done);
        assert!(antigravity_message(&planner(serde_json::json!([{ "name": "run_command" }]))).is_none());
    }
}
