use crate::env::system_root;
use chrono::DateTime;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationItem {
    pub id: String,
    pub cli_id: String,
    pub cwd: String,
    pub title: String,
    pub summary: String,
    pub first_prompt: String,
    pub last_prompt: String,
    pub last_reply: String,
    pub turn_count: u32,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredProject {
    pub path: String,
    pub last_active: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryResponse {
    pub conversations: Vec<ConversationItem>,
    pub discovered_projects: Vec<DiscoveredProject>,
}

fn tag_pair_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?s)<[^>]+>.*?</[^>]+>").expect("valid tag_pair regex"))
}

fn tag_single_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"<[^>]+>").expect("valid tag_single regex"))
}

fn whitespace_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\s+").expect("valid whitespace regex"))
}

fn fenced_code_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?s)```.*?```").expect("valid fenced_code regex"))
}

fn md_link_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\[([^\]]+)\]\([^)]+\)").expect("valid md_link regex"))
}

fn md_decor_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?m)(^\s*#{1,6}\s+|^\s*[-*+>]\s+|^\s*\d+\.\s+|\s#{1,6}\s+|[*_`~]+)")
            .expect("valid md_decor regex")
    })
}

fn slash_cmd_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(?:/[A-Za-z0-9_-]+\s*)+").expect("valid slash_cmd regex"))
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() > max_chars {
        let head: String = text.chars().take(max_chars).collect();
        format!("{head}…")
    } else {
        text.to_string()
    }
}

fn clean_text_limit(raw: &str, max_chars: usize) -> String {
    let step1 = tag_pair_re().replace_all(raw, " ");
    let step2 = tag_single_re().replace_all(&step1, " ");
    let stripped = whitespace_re().replace_all(&step2, " ").trim().to_string();
    if stripped.is_empty() {
        return String::new();
    }
    truncate_chars(&stripped, max_chars)
}

fn clean_user_prompt(raw: &str, max_chars: usize) -> String {
    let base = clean_text_limit(raw, max_chars + 48);
    if base.is_empty() {
        return String::new();
    }
    let without_slash = slash_cmd_re().replace(&base, "").trim().to_string();
    let chosen = if without_slash.is_empty() { base } else { without_slash };
    truncate_chars(&chosen, max_chars)
}

fn is_injected_prompt(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.is_empty()
        || trimmed.starts_with("# AGENTS.md")
        || trimmed.starts_with("<environment_context>")
        || trimmed.starts_with("<INSTRUCTIONS>")
        || trimmed.starts_with("<user_instructions>")
}

fn is_trivial_opener(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed
        .trim_matches(|c: char| matches!(c, '。' | '，' | '！' | '？' | '.' | ',' | '!' | '?' | ' '))
        .to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "继续" | "开始" | "好" | "好的" | "行" | "可以" | "确认" | "收到" | "明白" | "谢谢"
            | "你好" | "嗯" | "对" | "是的" | "ok" | "okay" | "yes" | "go" | "continue"
            | "start" | "hi" | "hello" | "thanks" | "1" | "2" | "3"
    ) {
        return true;
    }
    trimmed.chars().count() <= 3 && !trimmed.contains('/')
}

fn strip_politeness_lead(text: &str) -> &str {
    const PREFIXES: &[&str] = &[
        "好的，", "好的,", "好的！", "好的!", "好的 ", "收到，", "收到,", "收到！", "收到!",
        "明白，", "明白,", "当然，", "当然,", "没问题，", "没问题,", "太好了，", "太好了！",
        "Sure,", "Sure!", "Certainly,", "Got it,", "Got it!", "Okay,", "OK,",
    ];
    let mut cur = text.trim();
    for _ in 0..2 {
        let mut stripped = false;
        for prefix in PREFIXES {
            if let Some(rest) = cur.strip_prefix(prefix) {
                cur = rest.trim();
                stripped = true;
                break;
            }
        }
        if !stripped {
            break;
        }
    }
    cur
}

fn clean_assistant_summary(raw: &str, max_chars: usize) -> String {
    let no_code = fenced_code_re().replace_all(raw, " [代码] ");
    let no_tag_pair = tag_pair_re().replace_all(&no_code, " ");
    let no_tag = tag_single_re().replace_all(&no_tag_pair, " ");
    let no_links = md_link_re().replace_all(&no_tag, "$1");
    let lead_stripped = strip_politeness_lead(&no_links);
    let no_decor = md_decor_re().replace_all(lead_stripped, " ");
    let collapsed = whitespace_re().replace_all(&no_decor, " ");
    let trimmed = strip_politeness_lead(&collapsed);
    if trimmed.is_empty() {
        return String::new();
    }
    truncate_chars(trimmed, max_chars)
}

fn extract_raw_user_request(raw: &str) -> String {
    if let Some(start) = raw.find("<USER_REQUEST>") {
        let after = &raw[start + "<USER_REQUEST>".len()..];
        let body = if let Some(end) = after.find("</USER_REQUEST>") {
            &after[..end]
        } else {
            after
        };
        let trimmed = body.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    raw.trim().to_string()
}

fn extract_raw_text_from_content(content: &Value) -> String {
    match content {
        Value::String(s) => s.trim().to_string(),
        Value::Array(items) => {
            let mut parts = Vec::new();
            for part in items {
                match part {
                    Value::String(s) => {
                        let t = s.trim();
                        if !t.is_empty() {
                            parts.push(t);
                        }
                    }
                    Value::Object(map) => {
                        let kind = map.get("type").and_then(Value::as_str);
                        if matches!(kind, None | Some("text" | "input_text" | "output_text")) {
                            if let Some(s) = map.get("text").and_then(Value::as_str) {
                                let t = s.trim();
                                if !t.is_empty() {
                                    parts.push(t);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            parts.join("\n")
        }
        _ => String::new(),
    }
}

/// Last lines of the file within `max_bytes`. The window never reaches back before `head_end`
/// (the offset just past the last complete line the head scan already read), so the two scans
/// cannot count the same turn twice.
fn read_tail_lines(file_path: &Path, max_bytes: u64, head_end: usize) -> Vec<String> {
    let Ok(mut file) = File::open(file_path) else {
        return Vec::new();
    };
    let Ok(meta) = file.metadata() else {
        return Vec::new();
    };
    let len = meta.len();
    if len == 0 {
        return Vec::new();
    }
    let head_end = head_end as u64;
    let start = len.saturating_sub(max_bytes).max(head_end);
    if start >= len {
        return Vec::new();
    }
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::with_capacity((len - start).min(max_bytes) as usize);
    if file.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines = text.lines();
    if start > head_end {
        // The window begins mid-file at a byte that is not a line start: drop the partial line.
        lines.next();
    }
    lines.map(str::to_string).collect()
}

#[derive(Default)]
struct DigestAcc {
    first_prompt_raw: String,
    first_substantive_prompt: String,
    last_prompt: String,
    last_reply: String,
    turn_count: u32,
    last_user_message: String,
    reply_since_last_user: bool,
}

/// Codex writes every prompt twice (as an `event_msg` and as a `response_item` whose content may
/// also carry appended context parts). True when `a` and `b` are the same prompt, give or take
/// such appended context.
fn is_same_user_prompt(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let (prompt, extended) = if b.starts_with(a) {
        (a, b)
    } else if a.starts_with(b) {
        (b, a)
    } else {
        return false;
    };
    let rest = &extended[prompt.len()..];
    rest.starts_with('\n') || rest.starts_with('<')
}

impl DigestAcc {
    fn record_user(&mut self, raw: &str) {
        if is_injected_prompt(raw) {
            return;
        }
        let cleaned = clean_user_prompt(raw, 200);
        if cleaned.is_empty() {
            return;
        }
        // The same prompt logged again before any reply is the duplicate record, not a new turn.
        let trimmed = raw.trim();
        if !self.reply_since_last_user && is_same_user_prompt(&self.last_user_message, trimmed) {
            return;
        }
        self.turn_count = self.turn_count.saturating_add(1);
        self.last_user_message = trimmed.to_string();
        self.reply_since_last_user = false;
        if self.first_prompt_raw.is_empty() {
            self.first_prompt_raw = cleaned.clone();
        }
        if self.first_substantive_prompt.is_empty() && !is_trivial_opener(&cleaned) {
            self.first_substantive_prompt = cleaned.clone();
        }
        if !is_trivial_opener(&cleaned) || self.last_prompt.is_empty() {
            self.last_prompt = cleaned;
        }
    }

    fn record_assistant(&mut self, raw: &str) {
        let cleaned = clean_assistant_summary(raw, 260);
        if !cleaned.is_empty() {
            self.last_reply = cleaned;
            self.reply_since_last_user = true;
        }
    }

    fn finalize(self, fallback_title: &str) -> (String, String, String, String, String, u32) {
        let chosen_first = if !self.first_substantive_prompt.is_empty() {
            self.first_substantive_prompt
        } else {
            self.first_prompt_raw
        };
        let title = if chosen_first.is_empty() {
            fallback_title.to_string()
        } else {
            truncate_chars(&chosen_first, 64)
        };
        let first_prompt = chosen_first;
        let last_prompt = truncate_chars(&self.last_prompt, 180);
        let last_reply = self.last_reply;

        let summary = if !last_reply.is_empty() {
            truncate_chars(&last_reply, 88)
        } else if !last_prompt.is_empty() && last_prompt != first_prompt && last_prompt != title {
            truncate_chars(&last_prompt, 88)
        } else {
            String::new()
        };

        (title, summary, first_prompt, last_prompt, last_reply, self.turn_count)
    }
}

fn parse_timestamp_ms(raw: Option<&str>) -> Option<i64> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/// First `max_bytes` of the file (its last line may be cut short), together with the offset just
/// past its last complete line so a tail scan can start exactly where this one stopped.
fn read_head(file_path: &Path, max_bytes: usize) -> (String, usize) {
    let Ok(mut file) = File::open(file_path) else {
        return (String::new(), 0);
    };
    let mut buf = vec![0u8; max_bytes];
    let Ok(n) = file.read(&mut buf) else {
        return (String::new(), 0);
    };
    buf.truncate(n);
    let complete_end = buf.iter().rposition(|&b| b == b'\n').map_or(0, |pos| pos + 1);
    (String::from_utf8_lossy(&buf).into_owned(), complete_end)
}

fn collect_recent_jsonl(
    root_dir: &Path,
    max_depth: usize,
    limit: usize,
    skip_dirs: &[&str],
) -> Vec<(PathBuf, i64)> {
    fn walk(
        dir: &Path,
        depth: usize,
        max_depth: usize,
        skip_dirs: &[&str],
        found: &mut Vec<(PathBuf, i64)>,
    ) {
        if depth > max_depth {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if skip_dirs.iter().any(|skip| name.eq_ignore_ascii_case(skip)) {
                        continue;
                    }
                }
                walk(&path, depth + 1, max_depth, skip_dirs, found);
            } else if ft.is_file()
                && path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.ends_with(".jsonl"))
                    .unwrap_or(false)
            {
                if let Ok(meta) = fs::metadata(&path) {
                    if meta.len() > 0 {
                        let mtime_ms = meta
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                            .map(|d| d.as_millis() as i64)
                            .unwrap_or(0);
                        found.push((path, mtime_ms));
                    }
                }
            }
        }
    }

    let mut found = Vec::new();
    walk(root_dir, 0, max_depth, skip_dirs, &mut found);
    found.sort_by(|a, b| b.1.cmp(&a.1));
    found.truncate(limit);
    found
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn resolve_path(dir_path: &str) -> PathBuf {
    let cleaned = dir_path
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
        .trim();
    let stripped = cleaned
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .or_else(|| cleaned.strip_prefix(r"\\?\").map(str::to_string))
        .or_else(|| cleaned.strip_prefix("//?/").map(str::to_string))
        .unwrap_or_else(|| cleaned.to_string());
    #[cfg(windows)]
    let unified = stripped.replace('/', "\\");
    #[cfg(not(windows))]
    let unified = stripped;

    let p = PathBuf::from(&unified);
    if p.is_absolute() {
        normalize_path(&p)
    } else if let Ok(cwd) = std::env::current_dir() {
        normalize_path(&cwd.join(p))
    } else {
        p
    }
}

fn normalize_cwd_display(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut out = resolve_path(trimmed).to_string_lossy().into_owned();
    while out.len() > 3 && (out.ends_with('\\') || out.ends_with('/')) {
        out.pop();
    }
    if out.len() > 1 && (out.ends_with('\\') || out.ends_with('/')) && !out.ends_with(":\\") {
        out.pop();
    }
    out
}

pub fn read_git_branch(dir_path: &str) -> String {
    if dir_path.trim().is_empty() {
        return String::new();
    }
    let mut current = resolve_path(dir_path);
    for _ in 0..5 {
        let git_entry = current.join(".git");
        if let Ok(meta) = fs::metadata(&git_entry) {
            let mut head_path = git_entry.join("HEAD");
            if meta.is_file() {
                if let Ok(pointer) = fs::read_to_string(&git_entry) {
                    for line in pointer.lines() {
                        let trimmed = line.trim();
                        if let Some(rest) = trimmed.strip_prefix("gitdir:")
                            .or_else(|| {
                                let lower = trimmed.to_ascii_lowercase();
                                lower.starts_with("gitdir:").then(|| &trimmed[7..])
                            })
                        {
                            let gitdir = rest.trim();
                            let resolved = if Path::new(gitdir).is_absolute() {
                                PathBuf::from(gitdir)
                            } else {
                                normalize_path(&current.join(gitdir))
                            };
                            head_path = resolved.join("HEAD");
                            break;
                        }
                    }
                }
            }
            let head = fs::read_to_string(&head_path)
                .unwrap_or_default()
                .trim()
                .to_string();
            if head.is_empty() {
                return String::new();
            }
            if let Some(rest) = head.strip_prefix("ref:") {
                let trimmed = rest.trim();
                return trimmed
                    .strip_prefix("refs/heads/")
                    .unwrap_or(trimmed)
                    .trim()
                    .to_string();
            }
            return head.chars().take(7).collect();
        }
        let Some(parent) = current.parent() else {
            break;
        };
        if parent == current {
            break;
        }
        current = parent.to_path_buf();
    }
    String::new()
}

/// Read the entire first line (session_meta can hold full instructions),
/// then read at most 256 KiB of subsequent lines searching for a title.
/// First line (unlimited) plus the following lines within 256 KiB, with the offset just past the
/// last complete line read so the tail scan can start there.
fn read_codex_lines(file_path: &Path) -> (Vec<String>, usize) {
    let Ok(file) = File::open(file_path) else {
        return (Vec::new(), 0);
    };
    let mut reader = BufReader::new(file);
    let mut lines = Vec::new();
    let mut consumed;
    let mut complete_end = 0usize;

    let mut first = Vec::new();
    match reader.read_until(b'\n', &mut first) {
        Ok(0) | Err(_) => return (lines, 0),
        Ok(_) => {
            consumed = first.len();
            if first.last() == Some(&b'\n') {
                complete_end = consumed;
            }
            while matches!(first.last(), Some(b'\n' | b'\r')) {
                first.pop();
            }
            lines.push(String::from_utf8_lossy(&first).into_owned());
        }
    }

    let mut remaining: usize = 256 * 1024;
    while remaining > 0 {
        let mut buf = Vec::new();
        let mut limited = (&mut reader).take(remaining as u64);
        match limited.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                remaining = remaining.saturating_sub(n);
                consumed += n;
                if buf.last() == Some(&b'\n') {
                    complete_end = consumed;
                }
                while matches!(buf.last(), Some(b'\n' | b'\r')) {
                    buf.pop();
                }
                lines.push(String::from_utf8_lossy(&buf).into_owned());
            }
        }
    }
    (lines, complete_end)
}

fn process_codex_obj(obj: &Value, id: &mut String, cwd: &mut String, updated_at: &mut i64, acc: &mut DigestAcc) {
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
    let payload = obj.get("payload");
    if let Some(ts) = parse_timestamp_ms(
        payload
            .and_then(|p| p.get("timestamp"))
            .and_then(Value::as_str)
            .or_else(|| obj.get("timestamp").and_then(Value::as_str)),
    ) {
        *updated_at = (*updated_at).max(ts);
    }
    if kind == "session_meta" {
        if let Some(p) = payload {
            if id.is_empty() {
                if let Some(s) = p
                    .get("id")
                    .and_then(Value::as_str)
                    .or_else(|| p.get("session_id").and_then(Value::as_str))
                {
                    if !s.is_empty() {
                        *id = s.to_string();
                    }
                }
            }
            if cwd.is_empty() {
                if let Some(s) = p.get("cwd").and_then(Value::as_str) {
                    if !s.is_empty() {
                        *cwd = normalize_cwd_display(s);
                    }
                }
            }
        }
    } else if kind == "event_msg"
        && payload
            .and_then(|p| p.get("type"))
            .and_then(Value::as_str)
            == Some("user_message")
    {
        if let Some(p) = payload {
            let msg = p
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| p.get("text").and_then(Value::as_str))
                .unwrap_or("");
            acc.record_user(msg);
        }
    } else if kind == "response_item" {
        if let Some(p) = payload {
            let role = p.get("role").and_then(Value::as_str).unwrap_or("");
            if role == "user" {
                if let Some(content) = p.get("content") {
                    acc.record_user(&extract_raw_text_from_content(content));
                }
            } else if role == "assistant"
                && p.get("phase").and_then(Value::as_str) != Some("commentary")
            {
                if let Some(content) = p.get("content") {
                    acc.record_assistant(&extract_raw_text_from_content(content));
                }
            }
        }
    }
}

fn scan_codex_history(home_dir: &Path) -> Vec<ConversationItem> {
    let root = home_dir.join(".codex").join("sessions");
    let files = collect_recent_jsonl(&root, 4, 400, &[]);
    let mut items = Vec::new();

    for (file, mtime_ms) in files {
        let mut id = String::new();
        let mut cwd = String::new();
        let mut updated_at = mtime_ms;
        let mut acc = DigestAcc::default();

        let (head_lines, head_end) = read_codex_lines(&file);
        for line in &head_lines {
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            process_codex_obj(&obj, &mut id, &mut cwd, &mut updated_at, &mut acc);
        }

        let file_len = fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
        if file_len > 256 * 1024 {
            let mut tail_acc = DigestAcc::default();
            for line in read_tail_lines(&file, 96 * 1024, head_end) {
                let Ok(obj) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                process_codex_obj(&obj, &mut id, &mut cwd, &mut updated_at, &mut tail_acc);
            }
            if !tail_acc.last_reply.is_empty() {
                acc.last_reply = tail_acc.last_reply;
            }
            if !tail_acc.last_prompt.is_empty() {
                acc.last_prompt = tail_acc.last_prompt;
            }
            acc.turn_count = acc.turn_count.saturating_add(tail_acc.turn_count);
        }

        if !id.is_empty() {
            let (title, summary, first_prompt, last_prompt, last_reply, turn_count) =
                acc.finalize("Codex 对话");
            items.push(ConversationItem {
                id,
                cli_id: "codex".to_string(),
                cwd,
                title,
                summary,
                first_prompt,
                last_prompt,
                last_reply,
                turn_count,
                updated_at,
            });
        }
    }
    items
}

fn process_claude_obj(obj: &Value, id: &mut String, cwd: &mut String, updated_at: &mut i64, acc: &mut DigestAcc) {
    if obj.get("isSidechain").and_then(Value::as_bool).unwrap_or(false)
        || obj.get("isMeta").and_then(Value::as_bool).unwrap_or(false)
    {
        return;
    }
    if id.is_empty() {
        if let Some(s) = obj.get("sessionId").and_then(Value::as_str) {
            if !s.is_empty() {
                *id = s.to_string();
            }
        }
    }
    if cwd.is_empty() {
        if let Some(s) = obj.get("cwd").and_then(Value::as_str) {
            if !s.is_empty() {
                *cwd = normalize_cwd_display(s);
            }
        }
    }
    if let Some(ts) = parse_timestamp_ms(obj.get("timestamp").and_then(Value::as_str)) {
        *updated_at = (*updated_at).max(ts);
    }
    match obj.get("type").and_then(Value::as_str) {
        Some("user") => {
            if let Some(content) = obj.get("message").and_then(|m| m.get("content")) {
                acc.record_user(&extract_raw_text_from_content(content));
            }
        }
        Some("assistant") => {
            if let Some(content) = obj.get("message").and_then(|m| m.get("content")) {
                acc.record_assistant(&extract_raw_text_from_content(content));
            }
        }
        _ => {}
    }
}

fn scan_claude_history(home_dir: &Path) -> Vec<ConversationItem> {
    let root = home_dir.join(".claude").join("projects");
    let files = collect_recent_jsonl(&root, 3, 300, &["subagents"]);
    let mut items = Vec::new();

    for (file, mtime_ms) in files {
        let (head, head_end) = read_head(&file, 48 * 1024);
        if head.is_empty() {
            continue;
        }
        let mut id = String::new();
        let mut cwd = String::new();
        let mut updated_at = mtime_ms;
        let mut acc = DigestAcc::default();

        for line in head.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            process_claude_obj(&obj, &mut id, &mut cwd, &mut updated_at, &mut acc);
        }

        let file_len = fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
        if file_len > 48 * 1024 {
            let mut tail_acc = DigestAcc::default();
            for line in read_tail_lines(&file, 96 * 1024, head_end) {
                let Ok(obj) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                process_claude_obj(&obj, &mut id, &mut cwd, &mut updated_at, &mut tail_acc);
            }
            if !tail_acc.last_reply.is_empty() {
                acc.last_reply = tail_acc.last_reply;
            }
            if !tail_acc.last_prompt.is_empty() {
                acc.last_prompt = tail_acc.last_prompt;
            }
            acc.turn_count = acc.turn_count.saturating_add(tail_acc.turn_count);
        }

        if !id.is_empty() {
            let (title, summary, first_prompt, last_prompt, last_reply, turn_count) =
                acc.finalize("Claude Code 对话");
            items.push(ConversationItem {
                id,
                cli_id: "claude".to_string(),
                cwd,
                title,
                summary,
                first_prompt,
                last_prompt,
                last_reply,
                turn_count,
                updated_at,
            });
        }
    }
    items
}

fn process_pi_obj(obj: &Value, cwd: &mut String, updated_at: &mut i64, acc: &mut DigestAcc) {
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
    let role = obj.get("role").and_then(Value::as_str).unwrap_or("");
    if let Some(ts) = parse_timestamp_ms(obj.get("timestamp").and_then(Value::as_str)) {
        *updated_at = (*updated_at).max(ts);
    }
    if kind == "session" {
        if cwd.is_empty() {
            if let Some(s) = obj.get("cwd").and_then(Value::as_str) {
                if !s.is_empty() {
                    *cwd = normalize_cwd_display(s);
                }
            }
        }
    } else if kind == "message" || role == "user" || role == "assistant" {
        let msg = obj.get("message").unwrap_or(obj);
        match msg.get("role").and_then(Value::as_str) {
            Some("user") => {
                if let Some(content) = msg.get("content") {
                    acc.record_user(&extract_raw_text_from_content(content));
                }
            }
            Some("assistant") => {
                if !matches!(
                    msg.get("stopReason").and_then(Value::as_str),
                    Some("aborted" | "error")
                ) {
                    if let Some(content) = msg.get("content") {
                        acc.record_assistant(&extract_raw_text_from_content(content));
                    }
                }
            }
            _ => {}
        }
    }
}

fn scan_pi_history(home_dir: &Path) -> Vec<ConversationItem> {
    let root = home_dir.join(".pi").join("agent").join("sessions");
    let files = collect_recent_jsonl(&root, 3, 200, &[]);
    let mut items = Vec::new();

    for (file, mtime_ms) in files {
        let (head, head_end) = read_head(&file, 32 * 1024);
        if head.is_empty() {
            continue;
        }
        let id = file.to_string_lossy().into_owned();
        let mut cwd = String::new();
        let mut updated_at = mtime_ms;
        let mut acc = DigestAcc::default();

        for line in head.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            process_pi_obj(&obj, &mut cwd, &mut updated_at, &mut acc);
        }

        let file_len = fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
        if file_len > 32 * 1024 {
            let mut tail_acc = DigestAcc::default();
            for line in read_tail_lines(&file, 96 * 1024, head_end) {
                let Ok(obj) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                process_pi_obj(&obj, &mut cwd, &mut updated_at, &mut tail_acc);
            }
            if !tail_acc.last_reply.is_empty() {
                acc.last_reply = tail_acc.last_reply;
            }
            if !tail_acc.last_prompt.is_empty() {
                acc.last_prompt = tail_acc.last_prompt;
            }
            acc.turn_count = acc.turn_count.saturating_add(tail_acc.turn_count);
        }

        let (title, summary, first_prompt, last_prompt, last_reply, turn_count) =
            acc.finalize("Pi 对话");
        items.push(ConversationItem {
            id,
            cli_id: "pi".to_string(),
            cwd,
            title,
            summary,
            first_prompt,
            last_prompt,
            last_reply,
            turn_count,
            updated_at,
        });
    }
    items
}

fn extract_antigravity_workspace(text: &str) -> Option<String> {
    let mut in_active_workspaces = false;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.starts_with("Active Workspaces:") {
            in_active_workspaces = true;
            let rest = line.trim_start_matches("Active Workspaces:").trim();
            if !rest.is_empty() && !rest.eq_ignore_ascii_case("none") {
                let candidate = rest.trim_start_matches('-').trim();
                let normalized = normalize_cwd_display(candidate);
                if !normalized.is_empty() {
                    return Some(normalized);
                }
            }
            continue;
        }
        if in_active_workspaces {
            if let Some(item) = line.strip_prefix("- ") {
                let candidate = item.split(['（', '(', '\t']).next().unwrap_or(item).trim();
                let normalized = normalize_cwd_display(candidate);
                if !normalized.is_empty() {
                    return Some(normalized);
                }
                continue;
            } else {
                in_active_workspaces = false;
            }
        }
        if let Some(rest) = line.strip_prefix("Command Working Directory:") {
            let candidate = rest.split(['（', '(', '\t']).next().unwrap_or(rest).trim();
            let normalized = normalize_cwd_display(candidate);
            if !normalized.is_empty() {
                return Some(normalized);
            }
            continue;
        }
        for marker in ["工作区状态：", "工作区状态:"] {
            if let Some(idx) = line.find(marker) {
                let after = &line[idx + marker.len()..];
                let candidate = after
                    .split(['（', '(', '。', '，', ',', '\t', '\r', '\n'])
                    .next()
                    .unwrap_or("")
                    .trim();
                if !candidate.is_empty() && !candidate.contains("无活动项目工作区") {
                    let normalized = normalize_cwd_display(candidate);
                    if !normalized.is_empty() {
                        return Some(normalized);
                    }
                }
            }
        }
    }
    None
}

fn process_antigravity_obj(
    obj: &Value,
    has_user_input: &mut bool,
    cwd: &mut String,
    updated_at: &mut i64,
    acc: &mut DigestAcc,
) {
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
    if let Some(ts) = parse_timestamp_ms(
        obj.get("created_at")
            .and_then(Value::as_str)
            .or_else(|| obj.get("timestamp").and_then(Value::as_str)),
    ) {
        *updated_at = (*updated_at).max(ts);
    }
    let content = obj.get("content").and_then(Value::as_str).unwrap_or("");
    if kind == "USER_INPUT" {
        *has_user_input = true;
        acc.record_user(&extract_raw_user_request(content));
    } else if kind == "PLANNER_RESPONSE"
        // Tool-calling responses only narrate the next step; an empty list is a final answer.
        && !obj
            .get("tool_calls")
            .and_then(Value::as_array)
            .is_some_and(|calls| !calls.is_empty())
    {
        acc.record_assistant(content);
    }
    if cwd.is_empty() && !content.is_empty() {
        if let Some(ws) = extract_antigravity_workspace(content) {
            *cwd = ws;
        }
    }
}

fn scan_antigravity_history(home_dir: &Path) -> Vec<ConversationItem> {
    let brain_dir = home_dir.join(".gemini").join("antigravity-cli").join("brain");
    let Ok(entries) = fs::read_dir(&brain_dir) else {
        return Vec::new();
    };

    let mut candidates: Vec<(String, PathBuf, i64)> = Vec::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let Some(id) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if id.trim().is_empty() {
            continue;
        }
        let transcript = entry
            .path()
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        if let Ok(meta) = fs::metadata(&transcript) {
            if meta.len() > 0 {
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                candidates.push((id, transcript, mtime_ms));
            }
        }
    }

    candidates.sort_by(|a, b| b.2.cmp(&a.2));
    candidates.truncate(300);

    let mut items = Vec::new();
    for (id, transcript, mtime_ms) in candidates {
        let (head, head_end) = read_head(&transcript, 64 * 1024);
        if head.is_empty() {
            continue;
        }

        let mut has_user_input = false;
        let mut cwd = String::new();
        let mut updated_at = mtime_ms;
        let mut acc = DigestAcc::default();

        for line in head.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            process_antigravity_obj(&obj, &mut has_user_input, &mut cwd, &mut updated_at, &mut acc);
        }

        let file_len = fs::metadata(&transcript).map(|m| m.len()).unwrap_or(0);
        if file_len > 64 * 1024 {
            let mut tail_acc = DigestAcc::default();
            for line in read_tail_lines(&transcript, 96 * 1024, head_end) {
                let Ok(obj) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                process_antigravity_obj(
                    &obj,
                    &mut has_user_input,
                    &mut cwd,
                    &mut updated_at,
                    &mut tail_acc,
                );
            }
            if !tail_acc.last_reply.is_empty() {
                acc.last_reply = tail_acc.last_reply;
            }
            if !tail_acc.last_prompt.is_empty() {
                acc.last_prompt = tail_acc.last_prompt;
            }
            acc.turn_count = acc.turn_count.saturating_add(tail_acc.turn_count);
        }

        // Skip internal subagent transcripts that have no USER_INPUT entry.
        if !has_user_input {
            continue;
        }

        let (title, summary, first_prompt, last_prompt, last_reply, turn_count) =
            acc.finalize("Antigravity 对话");
        items.push(ConversationItem {
            id,
            cli_id: "antigravity".to_string(),
            cwd,
            title,
            summary,
            first_prompt,
            last_prompt,
            last_reply,
            turn_count,
            updated_at,
        });
    }

    items
}

pub fn scan_all_history(home_dir: &Path) -> HistoryResponse {
    let mut raw = Vec::new();
    raw.extend(scan_codex_history(home_dir));
    raw.extend(scan_claude_history(home_dir));
    raw.extend(scan_pi_history(home_dir));
    raw.extend(scan_antigravity_history(home_dir));
    raw.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

    // Deduplicate by (cli_id, id) and enforce fair per-project caps so active projects
    // never push out history belonging to other projects.
    let mut seen_ids: HashSet<(String, String)> = HashSet::new();
    let mut per_project_counts: HashMap<String, usize> = HashMap::new();
    let mut conversations = Vec::new();
    for item in raw {
        if !seen_ids.insert((item.cli_id.clone(), item.id.clone())) {
            continue;
        }
        let bucket_key = if item.cwd.trim().is_empty() {
            "__unscoped__".to_string()
        } else {
            item.cwd.to_ascii_lowercase()
        };
        let count = per_project_counts.entry(bucket_key).or_insert(0);
        if *count >= 30 {
            continue;
        }
        *count += 1;
        conversations.push(item);
        if conversations.len() >= 500 {
            break;
        }
    }

    let mut project_last_active: HashMap<String, DiscoveredProject> = HashMap::new();
    for item in &conversations {
        if item.cwd.trim().is_empty() {
            continue;
        }
        let normalized = normalize_cwd_display(&item.cwd);
        let key = normalized.to_ascii_lowercase();
        project_last_active
            .entry(key)
            .and_modify(|prev| {
                if item.updated_at > prev.last_active {
                    prev.path = normalized.clone();
                    prev.last_active = item.updated_at;
                }
            })
            .or_insert(DiscoveredProject {
                path: normalized,
                last_active: item.updated_at,
            });
    }

    let sys_lower = system_root().to_ascii_lowercase();
    let sys_prefix = format!("{sys_lower}\\");
    let mut discovered_projects: Vec<DiscoveredProject> = project_last_active
        .into_values()
        .filter(|entry| {
            let lower = entry.path.to_ascii_lowercase();
            if lower == sys_lower || lower.starts_with(&sys_prefix) {
                return false;
            }
            Path::new(&entry.path).is_dir()
        })
        .collect();
    discovered_projects.sort_by(|a, b| b.last_active.cmp(&a.last_active));
    discovered_projects.truncate(40);

    HistoryResponse {
        conversations,
        discovered_projects,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_git_branch_from_dir_and_worktree_file() {
        let base = std::env::temp_dir().join(format!("tm-git-head-{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::write(repo.join(".git").join("HEAD"), "ref: refs/heads/feat/rust\n").unwrap();
        assert_eq!(read_git_branch(repo.to_str().unwrap()), "feat/rust");

        let wt = base.join("wt");
        let real_gitdir = base.join("realgit");
        fs::create_dir_all(&wt).unwrap();
        fs::create_dir_all(&real_gitdir).unwrap();
        fs::write(real_gitdir.join("HEAD"), "abcdef1234567890\n").unwrap();
        fs::write(wt.join(".git"), "gitdir: ../realgit\n").unwrap();
        assert_eq!(read_git_branch(wt.to_str().unwrap()), "abcdef1");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn scans_codex_claude_and_pi_histories() {
        let base = std::env::temp_dir().join(format!("tm-hist-{}", uuid::Uuid::new_v4()));
        let proj = base.join("demo-proj");
        fs::create_dir_all(&proj).unwrap();

        let codex_dir = base.join(".codex").join("sessions");
        fs::create_dir_all(&codex_dir).unwrap();
        fs::write(
            codex_dir.join("s1.jsonl"),
            format!(
                "{}\n{}\n",
                serde_json::json!({
                    "type": "session_meta",
                    "payload": { "id": "cx-1", "cwd": proj, "timestamp": "2026-11-29T10:00:00Z" }
                }),
                serde_json::json!({
                    "type": "event_msg",
                    "payload": { "type": "user_message", "message": "Fix build error" }
                })
            ),
        )
        .unwrap();

        let claude_dir = base.join(".claude").join("projects").join("p1");
        fs::create_dir_all(&claude_dir).unwrap();
        fs::write(
            claude_dir.join("c1.jsonl"),
            format!(
                "{}\n",
                serde_json::json!({
                    "sessionId": "cl-1",
                    "cwd": proj,
                    "type": "user",
                    "timestamp": "2026-11-29T11:00:00Z",
                    "message": { "content": [{ "text": "Refactor parser" }] }
                })
            ),
        )
        .unwrap();

        let pi_dir = base.join(".pi").join("agent").join("sessions");
        fs::create_dir_all(&pi_dir).unwrap();
        fs::write(
            pi_dir.join("p1.jsonl"),
            format!(
                "{}\n{}\n",
                serde_json::json!({
                    "type": "session",
                    "cwd": proj,
                    "timestamp": "2026-11-29T12:00:00Z"
                }),
                serde_json::json!({
                    "type": "message",
                    "message": { "role": "user", "content": "Hello Pi" }
                })
            ),
        )
        .unwrap();

        let res = scan_all_history(&base);
        assert_eq!(res.conversations.len(), 3);
        assert_eq!(res.conversations[0].cli_id, "pi");
        assert_eq!(res.conversations[0].title, "Hello Pi");
        assert_eq!(res.conversations[1].cli_id, "claude");
        assert_eq!(res.conversations[2].cli_id, "codex");
        assert_eq!(res.discovered_projects.len(), 1);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn scans_antigravity_cli_history_and_skips_subagents() {
        let base = std::env::temp_dir().join(format!("tm-agy-hist-{}", uuid::Uuid::new_v4()));
        let proj = base.join("my-app");
        fs::create_dir_all(&proj).unwrap();

        let user_conv = base
            .join(".gemini")
            .join("antigravity-cli")
            .join("brain")
            .join("conv-user-1")
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&user_conv).unwrap();
        fs::write(
            user_conv.join("transcript.jsonl"),
            format!(
                "{}\n{}\n",
                serde_json::json!({
                    "type": "USER_INPUT",
                    "created_at": "2026-11-30T03:00:00Z",
                    "content": "<USER_REQUEST>\n修复历史对话找不到的问题\n</USER_REQUEST>"
                }),
                serde_json::json!({
                    "type": "SYSTEM_MESSAGE",
                    "created_at": "2026-11-30T03:00:01Z",
                    "content": format!("CodeGraph 状态：工作区状态：{}（已存在索引）", proj.display())
                })
            ),
        )
        .unwrap();

        let subagent_conv = base
            .join(".gemini")
            .join("antigravity-cli")
            .join("brain")
            .join("conv-subagent-1")
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&subagent_conv).unwrap();
        fs::write(
            subagent_conv.join("transcript.jsonl"),
            format!(
                "{}\n",
                serde_json::json!({
                    "type": "SYSTEM_MESSAGE",
                    "created_at": "2026-11-30T03:05:00Z",
                    "content": "Internal subagent prompt"
                })
            ),
        )
        .unwrap();

        let res = scan_all_history(&base);
        assert_eq!(res.conversations.len(), 1);
        assert_eq!(res.conversations[0].cli_id, "antigravity");
        assert_eq!(res.conversations[0].id, "conv-user-1");
        assert_eq!(res.conversations[0].title, "修复历史对话找不到的问题");
        assert_eq!(
            res.conversations[0].cwd.to_ascii_lowercase(),
            normalize_cwd_display(&proj.to_string_lossy()).to_ascii_lowercase()
        );
        assert_eq!(res.discovered_projects.len(), 1);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn builds_clean_summary_skipping_trivial_opener_and_markdown_noise() {
        let base = std::env::temp_dir().join(format!("tm-sum-hist-{}", uuid::Uuid::new_v4()));
        let proj = base.join("summary-app");
        fs::create_dir_all(&proj).unwrap();

        let claude_dir = base.join(".claude").join("projects").join("p1");
        fs::create_dir_all(&claude_dir).unwrap();
        fs::write(
            claude_dir.join("c-sum.jsonl"),
            format!(
                "{}\n{}\n{}\n",
                serde_json::json!({
                    "sessionId": "cl-sum",
                    "cwd": proj,
                    "type": "user",
                    "timestamp": "2026-11-30T10:00:00Z",
                    "message": { "content": "/grill-me 继续" }
                }),
                serde_json::json!({
                    "sessionId": "cl-sum",
                    "cwd": proj,
                    "type": "user",
                    "timestamp": "2026-11-30T10:01:00Z",
                    "message": { "content": "/plan 给侧栏项目对话列表增加内容概括与悬停预览" }
                }),
                serde_json::json!({
                    "sessionId": "cl-sum",
                    "cwd": proj,
                    "type": "assistant",
                    "timestamp": "2026-11-30T10:02:00Z",
                    "message": { "content": [{ "type": "text", "text": "好的，### 已完成\n\n- 实现双端扫描与 **悬停玻璃预览卡**，详见 [history.rs](file:///a.rs)\n```rust\nfn x() {}\n```" }] }
                }),
            ),
        )
        .unwrap();

        let res = scan_all_history(&base);
        assert_eq!(res.conversations.len(), 1);
        let item = &res.conversations[0];
        assert_eq!(item.title, "给侧栏项目对话列表增加内容概括与悬停预览");
        assert!(item.summary.contains("已完成"));
        assert!(item.summary.contains("悬停玻璃预览卡"));
        assert!(!item.summary.contains("好的，"));
        assert!(!item.summary.contains("###"));
        assert_eq!(item.turn_count, 2);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn counts_each_turn_once_across_head_tail_and_codex_duplicates() {
        let base = std::env::temp_dir().join(format!("tm-hist-turns-{}", uuid::Uuid::new_v4()));
        let proj = base.join("turns-app");
        fs::create_dir_all(&proj).unwrap();

        // Claude: the big assistant line pushes the file past the 48 KiB head window, so the tail
        // scan runs too. Its turns must still be counted once each.
        let claude_dir = base.join(".claude").join("projects").join("p-turns");
        fs::create_dir_all(&claude_dir).unwrap();
        let user = |text: &str, ts: &str| {
            serde_json::json!({
                "sessionId": "cl-turns", "cwd": proj, "type": "user", "timestamp": ts,
                "message": { "role": "user", "content": [{ "type": "text", "text": text }] }
            })
        };
        let assistant = |text: &str, ts: &str| {
            serde_json::json!({
                "sessionId": "cl-turns", "cwd": proj, "type": "assistant", "timestamp": ts,
                "message": { "role": "assistant", "content": [{ "type": "text", "text": text }] }
            })
        };
        let padding = "x".repeat(50 * 1024);
        let claude_lines = [
            user("first prompt", "2026-11-30T10:00:00Z").to_string(),
            assistant(&padding, "2026-11-30T10:00:05Z").to_string(),
            user("second prompt", "2026-11-30T10:01:00Z").to_string(),
            assistant("second reply", "2026-11-30T10:01:05Z").to_string(),
            user("third prompt", "2026-11-30T10:02:00Z").to_string(),
            assistant("third reply", "2026-11-30T10:02:05Z").to_string(),
        ];
        fs::write(
            claude_dir.join("c-turns.jsonl"),
            claude_lines.join("\n") + "\n",
        )
        .unwrap();

        // Codex: every prompt is logged twice, the second copy possibly with appended context.
        let codex_dir = base.join(".codex").join("sessions");
        fs::create_dir_all(&codex_dir).unwrap();
        let codex_lines = [
            serde_json::json!({
                "type": "session_meta",
                "payload": { "id": "cx-turns", "cwd": proj, "timestamp": "2026-11-29T10:00:00Z" }
            }),
            serde_json::json!({
                "type": "event_msg",
                "payload": { "type": "user_message", "message": "Fix build error" }
            }),
            serde_json::json!({
                "type": "response_item",
                "payload": { "role": "user", "content": [{ "type": "input_text", "text": "Fix build error" }] }
            }),
            serde_json::json!({
                "type": "response_item",
                "payload": { "role": "assistant", "content": [{ "type": "output_text", "text": "Fixed." }] }
            }),
            serde_json::json!({
                "type": "event_msg",
                "payload": { "type": "user_message", "message": "Add tests" }
            }),
            serde_json::json!({
                "type": "response_item",
                "payload": {
                    "role": "user",
                    "content": [
                        { "type": "input_text", "text": "Add tests" },
                        { "type": "input_text", "text": "<environment_context>cwd</environment_context>" }
                    ]
                }
            }),
            serde_json::json!({
                "type": "response_item",
                "payload": { "role": "assistant", "content": [{ "type": "output_text", "text": "Added." }] }
            }),
        ];
        fs::write(
            codex_dir.join("c-turns.jsonl"),
            codex_lines.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n") + "\n",
        )
        .unwrap();

        let res = scan_all_history(&base);
        let claude = res.conversations.iter().find(|c| c.id == "cl-turns").expect("claude item");
        assert_eq!(claude.turn_count, 3);
        assert_eq!(claude.last_prompt, "third prompt");
        assert!(claude.last_reply.contains("third reply"));
        let codex = res.conversations.iter().find(|c| c.id == "cx-turns").expect("codex item");
        assert_eq!(codex.turn_count, 2);
        assert_eq!(codex.last_prompt, "Add tests");

        let _ = fs::remove_dir_all(&base);
    }
}
