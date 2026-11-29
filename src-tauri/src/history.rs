use crate::env::system_root;
use chrono::DateTime;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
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

fn collect_recent_jsonl(root_dir: &Path, max_depth: usize, limit: usize) -> Vec<(PathBuf, i64)> {
    fn walk(dir: &Path, depth: usize, max_depth: usize, found: &mut Vec<(PathBuf, i64)>) {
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
                walk(&path, depth + 1, max_depth, found);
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
    walk(root_dir, 0, max_depth, &mut found);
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
    let p = PathBuf::from(dir_path);
    if p.is_absolute() {
        normalize_path(&p)
    } else if let Ok(cwd) = std::env::current_dir() {
        normalize_path(&cwd.join(p))
    } else {
        p
    }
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
    let files = collect_recent_jsonl(&root, 4, 30);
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
                            cwd = s.to_string();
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
    let files = collect_recent_jsonl(&root, 2, 30);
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
                        cwd = s.to_string();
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
    let files = collect_recent_jsonl(&root, 3, 25);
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
                        cwd = s.to_string();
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

pub fn scan_all_history(home_dir: &Path) -> HistoryResponse {
    let mut conversations = Vec::new();
    conversations.extend(scan_codex_history(home_dir));
    conversations.extend(scan_claude_history(home_dir));
    conversations.extend(scan_pi_history(home_dir));
    conversations.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    conversations.truncate(60);

    let mut project_last_active: HashMap<String, DiscoveredProject> = HashMap::new();
    for item in &conversations {
        if item.cwd.trim().is_empty() {
            continue;
        }
        let normalized = resolve_path(&item.cwd).to_string_lossy().into_owned();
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
    discovered_projects.truncate(16);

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
}
