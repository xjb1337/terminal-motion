use crate::env::system_root;
use chrono::DateTime;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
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

fn clean_snippet(raw: &str) -> String {
    let step1 = tag_pair_re().replace_all(raw, " ");
    let step2 = tag_single_re().replace_all(&step1, " ");
    let stripped = whitespace_re().replace_all(&step2, " ").trim().to_string();
    if stripped.is_empty() {
        return String::new();
    }
    let char_count = stripped.chars().count();
    if char_count > 64 {
        let head: String = stripped.chars().take(64).collect();
        format!("{head}…")
    } else {
        stripped
    }
}

fn extract_user_request_text(raw: &str) -> String {
    if let Some(start) = raw.find("<USER_REQUEST>") {
        let after = &raw[start + "<USER_REQUEST>".len()..];
        let body = if let Some(end) = after.find("</USER_REQUEST>") {
            &after[..end]
        } else {
            after
        };
        let cleaned = clean_snippet(body);
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    clean_snippet(raw)
}

fn extract_text_from_content(content: &Value) -> String {
    match content {
        Value::String(s) => clean_snippet(s),
        Value::Array(items) => {
            for part in items {
                match part {
                    Value::String(s) => {
                        let text = clean_snippet(s);
                        if !text.is_empty() {
                            return text;
                        }
                    }
                    Value::Object(map) => {
                        if let Some(s) = map.get("text").and_then(Value::as_str) {
                            let text = clean_snippet(s);
                            if !text.is_empty() {
                                return text;
                            }
                        }
                    }
                    _ => {}
                }
            }
            String::new()
        }
        _ => String::new(),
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

fn read_head(file_path: &Path, max_bytes: usize) -> String {
    let Ok(mut file) = File::open(file_path) else {
        return String::new();
    };
    let mut buf = vec![0u8; max_bytes];
    let Ok(n) = file.read(&mut buf) else {
        return String::new();
    };
    buf.truncate(n);
    String::from_utf8_lossy(&buf).into_owned()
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
fn read_codex_lines(file_path: &Path) -> Vec<String> {
    let Ok(file) = File::open(file_path) else {
        return Vec::new();
    };
    let mut reader = BufReader::new(file);
    let mut lines = Vec::new();

    let mut first = Vec::new();
    match reader.read_until(b'\n', &mut first) {
        Ok(0) | Err(_) => return lines,
        Ok(_) => {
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
                while matches!(buf.last(), Some(b'\n' | b'\r')) {
                    buf.pop();
                }
                lines.push(String::from_utf8_lossy(&buf).into_owned());
            }
        }
    }
    lines
}

fn scan_codex_history(home_dir: &Path) -> Vec<ConversationItem> {
    let root = home_dir.join(".codex").join("sessions");
    let files = collect_recent_jsonl(&root, 4, 400, &[]);
    let mut items = Vec::new();

    for (file, mtime_ms) in files {
        let mut id = String::new();
        let mut cwd = String::new();
        let mut title = String::new();
        let mut updated_at = mtime_ms;

        for line in read_codex_lines(&file) {
            let Ok(obj) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
            let payload = obj.get("payload");
            if kind == "session_meta" {
                if let Some(p) = payload {
                    if let Some(s) = p
                        .get("id")
                        .and_then(Value::as_str)
                        .or_else(|| p.get("session_id").and_then(Value::as_str))
                    {
                        if !s.is_empty() {
                            id = s.to_string();
                        }
                    }
                    if let Some(s) = p.get("cwd").and_then(Value::as_str) {
                        if !s.is_empty() {
                            cwd = normalize_cwd_display(s);
                        }
                    }
                    let ts = parse_timestamp_ms(
                        p.get("timestamp")
                            .and_then(Value::as_str)
                            .or_else(|| obj.get("timestamp").and_then(Value::as_str)),
                    );
                    if let Some(ts) = ts {
                        updated_at = updated_at.max(ts);
                    }
                }
            } else if title.is_empty()
                && kind == "event_msg"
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
                    title = clean_snippet(msg);
                }
            } else if title.is_empty()
                && kind == "response_item"
                && payload
                    .and_then(|p| p.get("role"))
                    .and_then(Value::as_str)
                    == Some("user")
            {
                if let Some(content) = payload.and_then(|p| p.get("content")) {
                    title = extract_text_from_content(content);
                }
            }
            if !id.is_empty() && !cwd.is_empty() && !title.is_empty() {
                break;
            }
        }

        if !id.is_empty() {
            items.push(ConversationItem {
                id,
                cli_id: "codex".to_string(),
                cwd,
                title: if title.is_empty() {
                    "Codex 对话".to_string()
                } else {
                    title
                },
                updated_at,
            });
        }
    }
    items
}

fn scan_claude_history(home_dir: &Path) -> Vec<ConversationItem> {
    let root = home_dir.join(".claude").join("projects");
    let files = collect_recent_jsonl(&root, 3, 300, &["subagents"]);
    let mut items = Vec::new();

    for (file, mtime_ms) in files {
        let head = read_head(&file, 32 * 1024);
        if head.is_empty() {
            continue;
        }
        let mut id = String::new();
        let mut cwd = String::new();
        let mut title = String::new();
        let mut updated_at = mtime_ms;

        for line in head.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if id.is_empty() {
                if let Some(s) = obj.get("sessionId").and_then(Value::as_str) {
                    if !s.is_empty() {
                        id = s.to_string();
                    }
                }
            }
            if cwd.is_empty() {
                if let Some(s) = obj.get("cwd").and_then(Value::as_str) {
                    if !s.is_empty() {
                        cwd = normalize_cwd_display(s);
                    }
                }
            }
            if title.is_empty()
                && obj.get("type").and_then(Value::as_str) == Some("user")
                && !obj.get("isMeta").and_then(Value::as_bool).unwrap_or(false)
            {
                if let Some(content) = obj.get("message").and_then(|m| m.get("content")) {
                    title = extract_text_from_content(content);
                }
            }
            if let Some(ts) = parse_timestamp_ms(obj.get("timestamp").and_then(Value::as_str)) {
                updated_at = updated_at.max(ts);
            }
            if !id.is_empty() && !cwd.is_empty() && !title.is_empty() {
                break;
            }
        }

        if !id.is_empty() {
            items.push(ConversationItem {
                id,
                cli_id: "claude".to_string(),
                cwd,
                title: if title.is_empty() {
                    "Claude Code 对话".to_string()
                } else {
                    title
                },
                updated_at,
            });
        }
    }
    items
}

fn scan_pi_history(home_dir: &Path) -> Vec<ConversationItem> {
    let root = home_dir.join(".pi").join("agent").join("sessions");
    let files = collect_recent_jsonl(&root, 3, 200, &[]);
    let mut items = Vec::new();

    for (file, mtime_ms) in files {
        let head = read_head(&file, 24 * 1024);
        if head.is_empty() {
            continue;
        }
        let id = file.to_string_lossy().into_owned();
        let mut cwd = String::new();
        let mut title = String::new();
        let mut updated_at = mtime_ms;

        for line in head.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
            let role = obj.get("role").and_then(Value::as_str).unwrap_or("");
            if kind == "session" {
                if let Some(s) = obj.get("cwd").and_then(Value::as_str) {
                    if !s.is_empty() {
                        cwd = normalize_cwd_display(s);
                    }
                }
                if let Some(ts) = parse_timestamp_ms(obj.get("timestamp").and_then(Value::as_str)) {
                    updated_at = updated_at.max(ts);
                }
            } else if title.is_empty() && (kind == "message" || role == "user") {
                let msg = obj.get("message").unwrap_or(&obj);
                if msg.get("role").and_then(Value::as_str) == Some("user") {
                    if let Some(content) = msg.get("content") {
                        title = extract_text_from_content(content);
                    }
                }
            }
            if !cwd.is_empty() && !title.is_empty() {
                break;
            }
        }

        items.push(ConversationItem {
            id,
            cli_id: "pi".to_string(),
            cwd,
            title: if title.is_empty() {
                "Pi 对话".to_string()
            } else {
                title
            },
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
        let head = read_head(&transcript, 64 * 1024);
        if head.is_empty() {
            continue;
        }

        let mut has_user_input = false;
        let mut title = String::new();
        let mut cwd = String::new();
        let mut no_workspace = false;
        let mut updated_at = mtime_ms;

        for line in head.lines().take(20) {
            if line.trim().is_empty() {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
            if let Some(ts) = parse_timestamp_ms(
                obj.get("created_at")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("timestamp").and_then(Value::as_str)),
            ) {
                updated_at = updated_at.max(ts);
            }
            if kind == "USER_INPUT" {
                has_user_input = true;
                if title.is_empty() {
                    if let Some(content) = obj.get("content").and_then(Value::as_str) {
                        title = extract_user_request_text(content);
                    }
                }
            }
            if cwd.is_empty() {
                if let Some(content) = obj.get("content").and_then(Value::as_str) {
                    if content.contains("无活动项目工作区") {
                        no_workspace = true;
                    }
                    if let Some(ws) = extract_antigravity_workspace(content) {
                        cwd = ws;
                    }
                }
            }
            if has_user_input && !title.is_empty() && (!cwd.is_empty() || no_workspace) {
                break;
            }
        }

        // Skip internal subagent transcripts that have no USER_INPUT entry.
        if !has_user_input {
            continue;
        }

        items.push(ConversationItem {
            id,
            cli_id: "antigravity".to_string(),
            cwd,
            title: if title.is_empty() {
                "Antigravity 对话".to_string()
            } else {
                title
            },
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
    fn clean_snippet_strips_tags_and_truncates() {
        assert_eq!(
            clean_snippet("<system>ignore me</system>  Hello<br>World "),
            "Hello World"
        );
        let long = "a".repeat(80);
        let cleaned = clean_snippet(&long);
        assert_eq!(cleaned.chars().count(), 65);
        assert!(cleaned.ends_with('…'));
    }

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
}
