//! Workspace file explorer, fuzzy file search, file preview, and read-only Git changes / diff.

use crate::workspace::run_git;
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

const MAX_DIR_ENTRIES: usize = 500;
const MAX_DIR_RAW_SCAN: usize = 20_000;
const MAX_SEARCH_DEPTH: usize = 10;
const MAX_SEARCH_VISITED: usize = 15_000;
const DEFAULT_SEARCH_LIMIT: usize = 80;
const MAX_SEARCH_LIMIT: usize = 200;
const BINARY_SNIFF_BYTES: usize = 8 * 1024;
const MAX_PREVIEW_BYTES: usize = 512 * 1024;
const MAX_PREVIEW_LINES: usize = 5_000;
const MAX_DIFF_BYTES: usize = 512 * 1024;

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".codegraph",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".venv",
    "__pycache__",
    ".cache",
    ".idea",
    ".vs",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryItem {
    pub name: String,
    pub rel_path: String,
    pub full_path: String,
    pub is_dir: bool,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDirResponse {
    pub ok: bool,
    pub entries: Vec<DirEntryItem>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchFileItem {
    pub name: String,
    pub rel_path: String,
    pub full_path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchFilesResponse {
    pub ok: bool,
    pub items: Vec<SearchFileItem>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreviewResponse {
    pub ok: bool,
    pub rel_path: String,
    pub full_path: String,
    pub size: u64,
    pub is_binary: bool,
    pub truncated: bool,
    pub total_lines: usize,
    pub content: String,
    pub language: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitChangeItem {
    pub rel_path: String,
    pub full_path: String,
    pub status: String,
    pub added: Option<u32>,
    pub deleted: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChangesResponse {
    pub ok: bool,
    pub is_git_repo: bool,
    pub branch: String,
    pub staged: Vec<GitChangeItem>,
    pub unstaged: Vec<GitChangeItem>,
    pub untracked: Vec<GitChangeItem>,
    pub total_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffResponse {
    pub ok: bool,
    pub rel_path: String,
    pub full_path: String,
    pub diff: String,
    pub truncated: bool,
    pub is_binary: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn is_ignored_dir(name: &str) -> bool {
    IGNORED_DIRS
        .iter()
        .any(|ignored| name.eq_ignore_ascii_case(ignored))
}

fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(stripped) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{stripped}"))
    } else if let Some(stripped) = text.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

fn canonicalize_clean(path: &Path) -> Result<PathBuf, String> {
    fs::canonicalize(path)
        .map(|canon| strip_verbatim_prefix(&canon))
        .map_err(|_| "目标路径不存在或无法访问。".to_string())
}

fn validate_root_dir(root_dir: &str) -> Result<PathBuf, String> {
    let trimmed = root_dir.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err("工作区目录无效。".to_string());
    }
    let root = Path::new(trimmed);
    if !root.is_dir() {
        return Err("工作区目录不存在。".to_string());
    }
    let canon = canonicalize_clean(root)?;
    if !canon.is_dir() {
        return Err("工作区路径不是目录。".to_string());
    }
    Ok(canon)
}

fn has_drive_prefix(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn validate_rel_path(raw: &str, allow_empty: bool) -> Result<(PathBuf, String), String> {
    if raw.chars().any(char::is_control) {
        return Err("路径包含非法控制字符。".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        if allow_empty {
            return Ok((PathBuf::new(), String::new()));
        }
        return Err("路径不能为空。".to_string());
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') || has_drive_prefix(trimmed) {
        return Err("不允许使用绝对路径。".to_string());
    }

    let mut segments = Vec::new();
    for seg in trimmed.split(['/', '\\']) {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("路径不能超出工作区根目录。".to_string());
        }
        if cfg!(windows) && seg.contains(':') {
            return Err("路径包含非法字符。".to_string());
        }
        segments.push(seg);
    }

    let mut rel_buf = PathBuf::new();
    for seg in &segments {
        rel_buf.push(seg);
    }

    for comp in rel_buf.components() {
        match comp {
            Component::Normal(_) => {}
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("路径不能超出工作区根目录。".to_string());
            }
        }
    }

    if segments.is_empty() && !allow_empty {
        return Err("路径不能为空。".to_string());
    }

    Ok((rel_buf, segments.join("/")))
}

fn is_within_root(canon_root: &Path, canon_target: &Path) -> bool {
    let root_comps: Vec<Component<'_>> = canon_root.components().collect();
    let target_comps: Vec<Component<'_>> = canon_target.components().collect();
    if target_comps.len() < root_comps.len() {
        return false;
    }
    root_comps.iter().zip(target_comps.iter()).all(|(rc, tc)| {
        #[cfg(windows)]
        {
            rc.as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(&tc.as_os_str().to_string_lossy())
        }
        #[cfg(not(windows))]
        {
            rc == tc
        }
    })
}

fn rel_path_from_root(canon_root: &Path, canon_target: &Path) -> Option<String> {
    if !is_within_root(canon_root, canon_target) {
        return None;
    }
    let root_len = canon_root.components().count();
    let mut parts = Vec::new();
    for comp in canon_target.components().skip(root_len) {
        if let Component::Normal(seg) = comp {
            parts.push(seg.to_string_lossy().into_owned());
        }
    }
    Some(parts.join("/"))
}

fn resolve_existing_inside_root(
    canon_root: &Path,
    rel: &str,
    allow_empty: bool,
) -> Result<(PathBuf, String), String> {
    let (rel_buf, _) = validate_rel_path(rel, allow_empty)?;
    let candidate = if rel_buf.as_os_str().is_empty() {
        canon_root.to_path_buf()
    } else {
        canon_root.join(&rel_buf)
    };
    let canon_target = canonicalize_clean(&candidate)?;
    if !is_within_root(canon_root, &canon_target) {
        return Err("路径超出工作区根目录。".to_string());
    }
    let rel_forward = rel_path_from_root(canon_root, &canon_target)
        .ok_or_else(|| "路径超出工作区根目录。".to_string())?;
    Ok((canon_target, rel_forward))
}

/// Validates a relative path that may refer to a deleted file (not currently on disk).
/// If the path exists (or is a symlink), canonicalization enforces no symlink escape;
/// if missing, the deepest existing ancestor is canonicalized and verified inside `canon_root`.
fn resolve_git_target_inside_root(
    canon_root: &Path,
    rel: &str,
) -> Result<(PathBuf, String), String> {
    let (rel_buf, rel_forward) = validate_rel_path(rel, false)?;
    let candidate = canon_root.join(&rel_buf);

    if fs::symlink_metadata(&candidate).is_ok() {
        let canon_target = canonicalize_clean(&candidate)?;
        if !is_within_root(canon_root, &canon_target) {
            return Err("路径超出工作区根目录。".to_string());
        }
        let normalized_rel = rel_path_from_root(canon_root, &canon_target)
            .ok_or_else(|| "路径超出工作区根目录。".to_string())?;
        return Ok((canon_target, normalized_rel));
    }

    let mut ancestor = candidate.parent();
    while let Some(dir) = ancestor {
        if dir.exists() {
            let canon_ancestor = canonicalize_clean(dir)?;
            if !is_within_root(canon_root, &canon_ancestor) {
                return Err("路径超出工作区根目录。".to_string());
            }
            return Ok((candidate, rel_forward));
        }
        ancestor = dir.parent();
    }

    Err("目标路径不在工作区内。".to_string())
}

fn trim_incomplete_utf8_tail(buf: &mut Vec<u8>) {
    let len = buf.len();
    if len == 0 {
        return;
    }
    // Walk back over at most 3 UTF-8 continuation bytes (10xxxxxx).
    let mut idx = len - 1;
    let mut cont = 0usize;
    while (buf[idx] & 0xC0) == 0x80 {
        cont += 1;
        if idx == 0 || cont >= 4 {
            return;
        }
        idx -= 1;
    }
    let lead = buf[idx];
    let expected = match lead.leading_ones() {
        0 => 1,
        2 => 2,
        3 => 3,
        4 => 4,
        _ => return,
    };
    if len - idx < expected {
        buf.truncate(idx);
    }
}

fn truncate_utf8_str(s: &str, max_bytes: usize) -> (&str, bool) {
    if s.len() <= max_bytes {
        return (s, false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (&s[..end], true)
}

fn infer_language(path: &Path) -> String {
    if let Some(file_name) = path.file_name().and_then(|n| n.to_str()) {
        let lower_name = file_name.to_ascii_lowercase();
        if lower_name == "dockerfile" || lower_name.starts_with("dockerfile.") {
            return "dockerfile".to_string();
        }
        if lower_name == "makefile" || lower_name == "gnumakefile" {
            return "makefile".to_string();
        }
        if lower_name == "cargo.lock" {
            return "toml".to_string();
        }
    }

    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let lang = match ext.as_str() {
        "js" | "mjs" | "cjs" | "jsx" => "js",
        "ts" | "mts" | "cts" | "tsx" => "ts",
        "rs" => "rs",
        "py" | "pyw" | "pyi" => "py",
        "html" | "htm" => "html",
        "xml" | "svg" => "xml",
        "css" | "scss" | "sass" | "less" => "css",
        "json" | "jsonc" | "json5" => "json",
        "md" | "markdown" | "mdx" => "md",
        "toml" => "toml",
        "yaml" | "yml" => "yaml",
        "sh" | "bash" | "zsh" | "fish" => "sh",
        "ps1" | "psm1" | "psd1" => "ps1",
        "bat" | "cmd" => "bat",
        "sql" => "sql",
        "go" => "go",
        "java" => "java",
        "kt" | "kts" => "kt",
        "c" | "h" => "c",
        "cpp" | "cc" | "cxx" | "hpp" | "hxx" => "cpp",
        "cs" => "cs",
        "rb" => "rb",
        "php" => "php",
        "swift" => "swift",
        "lua" => "lua",
        "ini" | "cfg" | "conf" | "env" => "ini",
        _ => "text",
    };
    lang.to_string()
}

pub fn list_dir(root_dir: &str, rel_dir: &str) -> ListDirResponse {
    let canon_root = match validate_root_dir(root_dir) {
        Ok(r) => r,
        Err(error) => {
            return ListDirResponse {
                ok: false,
                entries: Vec::new(),
                truncated: false,
                error: Some(error),
            };
        }
    };

    let (target_dir, target_rel) = match resolve_existing_inside_root(&canon_root, rel_dir, true) {
        Ok(v) => v,
        Err(error) => {
            return ListDirResponse {
                ok: false,
                entries: Vec::new(),
                truncated: false,
                error: Some(error),
            };
        }
    };

    if !target_dir.is_dir() {
        return ListDirResponse {
            ok: false,
            entries: Vec::new(),
            truncated: false,
            error: Some("目标路径不是目录。".to_string()),
        };
    }

    let read_dir = match fs::read_dir(&target_dir) {
        Ok(rd) => rd,
        Err(_) => {
            return ListDirResponse {
                ok: false,
                entries: Vec::new(),
                truncated: false,
                error: Some("无法读取目录内容。".to_string()),
            };
        }
    };

    let mut entries = Vec::new();
    let mut raw_truncated = false;
    let mut raw_count = 0usize;

    for entry_res in read_dir {
        if raw_count >= MAX_DIR_RAW_SCAN {
            raw_truncated = true;
            break;
        }
        raw_count += 1;

        let Ok(entry) = entry_res else {
            continue;
        };
        let Ok(ft) = entry.file_type() else {
            continue;
        };

        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }

        let entry_path = entry.path();
        let (is_dir, size, full_path_buf) = if ft.is_symlink() {
            let Ok(resolved) = canonicalize_clean(&entry_path) else {
                continue;
            };
            if !is_within_root(&canon_root, &resolved) {
                continue;
            }
            let Ok(meta) = fs::metadata(&resolved) else {
                continue;
            };
            let is_dir = meta.is_dir();
            if is_dir && is_ignored_dir(&name) {
                continue;
            }
            let size = if is_dir { 0 } else { meta.len() };
            (is_dir, size, strip_verbatim_prefix(&entry_path))
        } else if ft.is_dir() {
            if is_ignored_dir(&name) {
                continue;
            }
            (true, 0, strip_verbatim_prefix(&entry_path))
        } else if ft.is_file() {
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            (false, size, strip_verbatim_prefix(&entry_path))
        } else {
            continue;
        };

        let rel_path = if target_rel.is_empty() {
            name.clone()
        } else {
            format!("{target_rel}/{name}")
        };

        entries.push(DirEntryItem {
            name,
            rel_path,
            full_path: full_path_buf.to_string_lossy().into_owned(),
            is_dir,
            size,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    let truncated = raw_truncated || entries.len() > MAX_DIR_ENTRIES;
    if entries.len() > MAX_DIR_ENTRIES {
        entries.truncate(MAX_DIR_ENTRIES);
    }

    ListDirResponse {
        ok: true,
        entries,
        truncated,
        error: None,
    }
}

fn subsequence_span(haystack: &str, needle: &str) -> Option<usize> {
    let mut needle_chars = needle.chars();
    let mut current = needle_chars.next()?;
    let mut first_idx = None;
    for (idx, ch) in haystack.chars().enumerate() {
        if ch == current {
            if first_idx.is_none() {
                first_idx = Some(idx);
            }
            match needle_chars.next() {
                Some(next_ch) => current = next_ch,
                None => return Some(idx - first_idx.unwrap_or(0)),
            }
        }
    }
    None
}

/// Lower rank tuple sorts higher in results.
fn match_rank(name_lower: &str, rel_lower: &str, query_lower: &str) -> Option<(u8, usize, usize)> {
    if name_lower == query_lower {
        return Some((0, 0, rel_lower.len()));
    }
    if name_lower.starts_with(query_lower) {
        return Some((1, name_lower.len() - query_lower.len(), rel_lower.len()));
    }
    if let Some(pos) = name_lower.find(query_lower) {
        return Some((2, pos, rel_lower.len()));
    }
    if let Some(pos) = rel_lower.find(query_lower) {
        return Some((3, pos, rel_lower.len()));
    }
    if let Some(span) = subsequence_span(name_lower, query_lower) {
        return Some((4, span, rel_lower.len()));
    }
    if let Some(span) = subsequence_span(rel_lower, query_lower) {
        return Some((5, span, rel_lower.len()));
    }
    None
}

pub fn search_files(root_dir: &str, query: &str, limit: Option<usize>) -> SearchFilesResponse {
    let canon_root = match validate_root_dir(root_dir) {
        Ok(r) => r,
        Err(error) => {
            return SearchFilesResponse {
                ok: false,
                items: Vec::new(),
                truncated: false,
                error: Some(error),
            };
        }
    };

    let query_lower = query.trim().to_lowercase();
    if query_lower.is_empty() {
        return SearchFilesResponse {
            ok: true,
            items: Vec::new(),
            truncated: false,
            error: None,
        };
    }

    let effective_limit = limit
        .unwrap_or(DEFAULT_SEARCH_LIMIT)
        .clamp(1, MAX_SEARCH_LIMIT);

    let mut queue: VecDeque<(PathBuf, String, usize)> = VecDeque::new();
    queue.push_back((canon_root, String::new(), 0));

    let mut visited = 0usize;
    let mut walk_truncated = false;
    let mut matches: Vec<((u8, usize, usize), String, SearchFileItem)> = Vec::new();

    'walk: while let Some((dir_path, rel_prefix, depth)) = queue.pop_front() {
        let Ok(read_dir) = fs::read_dir(&dir_path) else {
            continue;
        };

        for entry_res in read_dir {
            if visited >= MAX_SEARCH_VISITED {
                walk_truncated = true;
                break 'walk;
            }
            visited += 1;

            let Ok(entry) = entry_res else {
                continue;
            };
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }

            let name = entry.file_name().to_string_lossy().into_owned();
            if name.is_empty() {
                continue;
            }

            let rel_path = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{rel_prefix}/{name}")
            };

            if ft.is_dir() {
                if is_ignored_dir(&name) {
                    continue;
                }
                if depth + 1 < MAX_SEARCH_DEPTH {
                    queue.push_back((entry.path(), rel_path, depth + 1));
                }
            } else if ft.is_file() {
                let name_lower = name.to_lowercase();
                let rel_lower = rel_path.to_lowercase();
                if let Some(rank) = match_rank(&name_lower, &rel_lower, &query_lower) {
                    let full_path = strip_verbatim_prefix(&entry.path())
                        .to_string_lossy()
                        .into_owned();
                    matches.push((
                        rank,
                        rel_lower,
                        SearchFileItem {
                            name,
                            rel_path,
                            full_path,
                            is_dir: false,
                        },
                    ));
                }
            }
        }
    }

    matches.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let truncated = walk_truncated || matches.len() > effective_limit;
    let items: Vec<SearchFileItem> = matches
        .into_iter()
        .take(effective_limit)
        .map(|(_, _, item)| item)
        .collect();

    SearchFilesResponse {
        ok: true,
        items,
        truncated,
        error: None,
    }
}

pub fn read_file_preview(root_dir: &str, rel_path: &str) -> FilePreviewResponse {
    let make_err = |error: String| FilePreviewResponse {
        ok: false,
        rel_path: rel_path.to_string(),
        full_path: String::new(),
        size: 0,
        is_binary: false,
        truncated: false,
        total_lines: 0,
        content: String::new(),
        language: "text".to_string(),
        error: Some(error),
    };

    let canon_root = match validate_root_dir(root_dir) {
        Ok(r) => r,
        Err(error) => return make_err(error),
    };

    let (canon_target, normalized_rel) =
        match resolve_existing_inside_root(&canon_root, rel_path, false) {
            Ok(v) => v,
            Err(error) => return make_err(error),
        };

    let meta = match fs::metadata(&canon_target) {
        Ok(m) => m,
        Err(_) => return make_err("无法读取文件元数据。".to_string()),
    };

    if !meta.is_file() {
        return make_err("目标不是常规文件。".to_string());
    }

    let size = meta.len();
    let full_path = canon_target.to_string_lossy().into_owned();
    let language = infer_language(&canon_target);

    let mut file = match File::open(&canon_target) {
        Ok(f) => f,
        Err(_) => return make_err("无法打开文件。".to_string()),
    };

    let mut buf = Vec::with_capacity((size as usize).min(MAX_PREVIEW_BYTES + 1));
    if file
        .by_ref()
        .take((MAX_PREVIEW_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .is_err()
    {
        return make_err("读取文件内容失败。".to_string());
    }

    let sniff_len = buf.len().min(BINARY_SNIFF_BYTES);
    if buf[..sniff_len].contains(&0) {
        return FilePreviewResponse {
            ok: true,
            rel_path: normalized_rel,
            full_path,
            size,
            is_binary: true,
            truncated: false,
            total_lines: 0,
            content: String::new(),
            language,
            error: None,
        };
    }

    let byte_truncated = buf.len() > MAX_PREVIEW_BYTES || size > MAX_PREVIEW_BYTES as u64;
    if buf.len() > MAX_PREVIEW_BYTES {
        buf.truncate(MAX_PREVIEW_BYTES);
        trim_incomplete_utf8_tail(&mut buf);
    }

    let text = String::from_utf8_lossy(&buf);
    let all_lines: Vec<&str> = text.lines().collect();
    let total_lines = all_lines.len();
    let line_truncated = total_lines > MAX_PREVIEW_LINES;
    let content = if line_truncated {
        all_lines[..MAX_PREVIEW_LINES].join("\n")
    } else {
        all_lines.join("\n")
    };

    FilePreviewResponse {
        ok: true,
        rel_path: normalized_rel,
        full_path,
        size,
        is_binary: false,
        truncated: byte_truncated || line_truncated,
        total_lines,
        content,
        language,
        error: None,
    }
}

fn unquote_git_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if !(trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2) {
        return trimmed.to_string();
    }
    let inner = &trimmed[1..trimmed.len() - 1];
    let bytes = inner.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b'\\' => {
                    out.push(b'\\');
                    i += 2;
                }
                b'"' => {
                    out.push(b'"');
                    i += 2;
                }
                b'n' => {
                    out.push(b'\n');
                    i += 2;
                }
                b'r' => {
                    out.push(b'\r');
                    i += 2;
                }
                b't' => {
                    out.push(b'\t');
                    i += 2;
                }
                b'0'..=b'7' => {
                    if let Some(oct) = inner.get(i + 1..i + 4) {
                        if let Ok(val) = u8::from_str_radix(oct, 8) {
                            out.push(val);
                            i += 4;
                            continue;
                        }
                    }
                    out.push(bytes[i]);
                    i += 1;
                }
                other => {
                    out.push(other);
                    i += 2;
                }
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_porcelain_rename(raw: &str) -> (String, String) {
    if raw.starts_with('"') {
        let bytes = raw.as_bytes();
        let mut i = 1;
        while i < bytes.len() {
            if bytes[i] == b'\\' {
                i += 2;
                continue;
            }
            if bytes[i] == b'"' {
                let first = unquote_git_path(&raw[..=i]);
                let rest = &raw[i + 1..];
                if let Some(after) = rest.strip_prefix(" -> ") {
                    return (first, unquote_git_path(after));
                }
                return (String::new(), first);
            }
            i += 1;
        }
    }
    if let Some((old, new)) = raw.split_once(" -> ") {
        (unquote_git_path(old), unquote_git_path(new))
    } else {
        (String::new(), unquote_git_path(raw))
    }
}

fn parse_branch_header(line: &str) -> String {
    let rest = line.strip_prefix("## ").unwrap_or(line).trim();
    if rest.is_empty() {
        return String::new();
    }
    if let Some(branch) = rest
        .strip_prefix("No commits yet on ")
        .or_else(|| rest.strip_prefix("Initial commit on "))
    {
        return branch.trim().to_string();
    }
    if rest.starts_with("HEAD (") {
        return "HEAD".to_string();
    }
    if let Some((branch, _)) = rest.split_once("...") {
        return branch.trim().to_string();
    }
    rest.split_whitespace().next().unwrap_or("").to_string()
}

fn normalize_numstat_path(raw: &str) -> String {
    let path = unquote_git_path(raw);
    if let (Some(lbrace), Some(rbrace)) = (path.find('{'), path.rfind('}')) {
        if lbrace < rbrace {
            let inside = &path[lbrace + 1..rbrace];
            if let Some((_, new_part)) = inside.split_once(" => ") {
                let combined = format!("{}{}{}", &path[..lbrace], new_part, &path[rbrace + 1..]);
                return collapse_slashes(&combined);
            }
        }
    }
    if let Some((_, new_part)) = path.split_once(" => ") {
        return collapse_slashes(new_part);
    }
    collapse_slashes(&path)
}

fn collapse_slashes(path: &str) -> String {
    let mut parts = Vec::new();
    for seg in path.split(['/', '\\']) {
        if !seg.is_empty() {
            parts.push(seg);
        }
    }
    parts.join("/")
}

fn parse_numstat(output: &str, sub_prefix: &str) -> HashMap<String, (Option<u32>, Option<u32>)> {
    let mut map = HashMap::new();
    for line in output.lines() {
        if line.is_empty() {
            continue;
        }
        let mut cols = line.splitn(3, '\t');
        let Some(add_str) = cols.next() else {
            continue;
        };
        let Some(del_str) = cols.next() else {
            continue;
        };
        let Some(path_raw) = cols.next() else {
            continue;
        };

        let normalized = normalize_numstat_path(path_raw);
        let rel = match strip_sub_prefix(&normalized, sub_prefix) {
            Some(r) => r,
            None => continue,
        };
        let added = if add_str == "-" {
            None
        } else {
            add_str.parse::<u32>().ok()
        };
        let deleted = if del_str == "-" {
            None
        } else {
            del_str.parse::<u32>().ok()
        };
        map.insert(rel, (added, deleted));
    }
    map
}

fn strip_sub_prefix(git_rel: &str, sub_prefix: &str) -> Option<String> {
    if sub_prefix.is_empty() {
        return Some(git_rel.to_string());
    }
    #[cfg(windows)]
    {
        let head = git_rel.get(..sub_prefix.len())?;
        if head.eq_ignore_ascii_case(sub_prefix) {
            let tail = git_rel.get(sub_prefix.len()..)?;
            if !tail.is_empty() {
                return Some(tail.to_string());
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        git_rel
            .strip_prefix(sub_prefix)
            .filter(|tail| !tail.is_empty())
            .map(str::to_string)
    }
}

fn parse_git_status_and_stats(
    status_output: &str,
    staged_stats: &HashMap<String, (Option<u32>, Option<u32>)>,
    unstaged_stats: &HashMap<String, (Option<u32>, Option<u32>)>,
    canon_root: &Path,
    sub_prefix: &str,
) -> (String, Vec<GitChangeItem>, Vec<GitChangeItem>, Vec<GitChangeItem>, usize) {
    let mut branch = String::new();
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut untracked = Vec::new();
    let mut unique_paths: HashSet<String> = HashSet::new();

    for line in status_output.lines() {
        if line.starts_with("## ") {
            branch = parse_branch_header(line);
            continue;
        }
        if line.len() < 4 {
            continue;
        }
        let bytes = line.as_bytes();
        let x = bytes[0] as char;
        let y = bytes[1] as char;
        if bytes[2] != b' ' {
            continue;
        }
        let path_field = &line[3..];

        if x == '!' && y == '!' {
            continue;
        }

        if x == '?' && y == '?' {
            let raw_rel = collapse_slashes(&unquote_git_path(path_field));
            let Some(rel_path) = strip_sub_prefix(&raw_rel, sub_prefix) else {
                continue;
            };
            let full_path = join_rel_for_display(canon_root, &rel_path);
            unique_paths.insert(rel_path.clone());
            untracked.push(GitChangeItem {
                rel_path,
                full_path,
                status: "?".to_string(),
                added: None,
                deleted: None,
                old_path: None,
            });
            continue;
        }

        let is_rename_or_copy = matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C');
        let (raw_old, raw_new) = if is_rename_or_copy {
            let (o, n) = parse_porcelain_rename(path_field);
            (
                if o.is_empty() {
                    None
                } else {
                    Some(collapse_slashes(&o))
                },
                collapse_slashes(&n),
            )
        } else {
            (None, collapse_slashes(&unquote_git_path(path_field)))
        };

        let Some(rel_path) = strip_sub_prefix(&raw_new, sub_prefix) else {
            continue;
        };
        let old_path = raw_old.and_then(|o| strip_sub_prefix(&o, sub_prefix).or(Some(o)));
        let full_path = join_rel_for_display(canon_root, &rel_path);

        let is_unmerged = matches!(
            (x, y),
            ('D', 'D')
                | ('A', 'U')
                | ('U', 'D')
                | ('U', 'A')
                | ('D', 'U')
                | ('A', 'A')
                | ('U', 'U')
        );

        if is_unmerged {
            let (added, deleted) = unstaged_stats.get(&rel_path).copied().unwrap_or((None, None));
            unique_paths.insert(rel_path.clone());
            unstaged.push(GitChangeItem {
                rel_path,
                full_path,
                status: "U".to_string(),
                added,
                deleted,
                old_path: None,
            });
            continue;
        }

        if x != ' ' && x != '?' {
            let (added, deleted) = staged_stats.get(&rel_path).copied().unwrap_or((None, None));
            unique_paths.insert(rel_path.clone());
            staged.push(GitChangeItem {
                rel_path: rel_path.clone(),
                full_path: full_path.clone(),
                status: x.to_string(),
                added,
                deleted,
                old_path: if matches!(x, 'R' | 'C') {
                    old_path.clone()
                } else {
                    None
                },
            });
        }

        if y != ' ' && y != '?' {
            let (added, deleted) = unstaged_stats.get(&rel_path).copied().unwrap_or((None, None));
            unique_paths.insert(rel_path.clone());
            unstaged.push(GitChangeItem {
                rel_path,
                full_path,
                status: y.to_string(),
                added,
                deleted,
                old_path: None,
            });
        }
    }

    let sort_items = |items: &mut Vec<GitChangeItem>| {
        items.sort_by(|a, b| {
            a.rel_path
                .to_lowercase()
                .cmp(&b.rel_path.to_lowercase())
                .then_with(|| a.rel_path.cmp(&b.rel_path))
        });
    };
    sort_items(&mut staged);
    sort_items(&mut unstaged);
    sort_items(&mut untracked);

    let total_count = unique_paths.len();
    (branch, staged, unstaged, untracked, total_count)
}

fn join_rel_for_display(canon_root: &Path, rel_forward: &str) -> String {
    let mut full = canon_root.to_path_buf();
    for seg in rel_forward.split('/') {
        if !seg.is_empty() {
            full.push(seg);
        }
    }
    full.to_string_lossy().into_owned()
}

pub async fn git_changes(
    git_exe: Option<&str>,
    root_dir: &str,
    base_env: Option<&HashMap<String, String>>,
) -> GitChangesResponse {
    let make_err = |error: String| GitChangesResponse {
        ok: false,
        is_git_repo: false,
        branch: String::new(),
        staged: Vec::new(),
        unstaged: Vec::new(),
        untracked: Vec::new(),
        total_count: 0,
        error: Some(error),
    };

    let canon_root = match validate_root_dir(root_dir) {
        Ok(r) => r,
        Err(error) => return make_err(error),
    };

    if git_exe.is_none() {
        return make_err("未找到 Git。".to_string());
    }

    let inside = run_git(
        git_exe,
        &canon_root,
        &["-c", "core.quotepath=false", "rev-parse", "--is-inside-work-tree"],
        false,
        base_env,
    )
    .await;

    let is_repo = matches!(inside.as_deref(), Ok(out) if out.trim() == "true");
    if !is_repo {
        return GitChangesResponse {
            ok: true,
            is_git_repo: false,
            branch: String::new(),
            staged: Vec::new(),
            unstaged: Vec::new(),
            untracked: Vec::new(),
            total_count: 0,
            error: None,
        };
    }

    let sub_prefix = match run_git(
        git_exe,
        &canon_root,
        &["-c", "core.quotepath=false", "rev-parse", "--show-toplevel"],
        false,
        base_env,
    )
    .await
    {
        Ok(top) => {
            if let Ok(canon_top) = canonicalize_clean(Path::new(top.trim())) {
                match rel_path_from_root(&canon_top, &canon_root) {
                    Some(rel) if !rel.is_empty() => format!("{rel}/"),
                    _ => String::new(),
                }
            } else {
                String::new()
            }
        }
        Err(_) => String::new(),
    };

    let status_args: &[&str] = if sub_prefix.is_empty() {
        &["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-b"]
    } else {
        &[
            "-c",
            "core.quotepath=false",
            "status",
            "--porcelain=v1",
            "-uall",
            "-b",
            "--",
            ".",
        ]
    };

    let status_output = match run_git(git_exe, &canon_root, status_args, false, base_env).await {
        Ok(out) => out,
        Err(error) => return make_err(error),
    };

    let unstaged_numstat_args: &[&str] = if sub_prefix.is_empty() {
        &["-c", "core.quotepath=false", "diff", "--numstat"]
    } else {
        &["-c", "core.quotepath=false", "diff", "--numstat", "--", "."]
    };

    let unstaged_numstat_out =
        run_git(git_exe, &canon_root, unstaged_numstat_args, false, base_env)
            .await
            .unwrap_or_default();

    let staged_numstat_args: &[&str] = if sub_prefix.is_empty() {
        &["-c", "core.quotepath=false", "diff", "--cached", "--numstat"]
    } else {
        &[
            "-c",
            "core.quotepath=false",
            "diff",
            "--cached",
            "--numstat",
            "--",
            ".",
        ]
    };

    let staged_numstat_out = run_git(git_exe, &canon_root, staged_numstat_args, false, base_env)
        .await
        .unwrap_or_default();

    let unstaged_stats = parse_numstat(&unstaged_numstat_out, &sub_prefix);
    let staged_stats = parse_numstat(&staged_numstat_out, &sub_prefix);

    let (branch, staged, unstaged, untracked, total_count) = parse_git_status_and_stats(
        &status_output,
        &staged_stats,
        &unstaged_stats,
        &canon_root,
        &sub_prefix,
    );

    GitChangesResponse {
        ok: true,
        is_git_repo: true,
        branch,
        staged,
        unstaged,
        untracked,
        total_count,
        error: None,
    }
}

fn synthesize_untracked_diff(target_path: &Path, rel_forward: &str) -> GitDiffResponse {
    let full_path = target_path.to_string_lossy().into_owned();
    let make_err = |error: String| GitDiffResponse {
        ok: false,
        rel_path: rel_forward.to_string(),
        full_path: full_path.clone(),
        diff: String::new(),
        truncated: false,
        is_binary: false,
        error: Some(error),
    };

    let meta = match fs::metadata(target_path) {
        Ok(m) => m,
        Err(_) => return make_err("文件不存在或无法访问。".to_string()),
    };
    if !meta.is_file() {
        return make_err("目标不是常规文件。".to_string());
    }

    let mut file = match File::open(target_path) {
        Ok(f) => f,
        Err(_) => return make_err("无法打开文件。".to_string()),
    };

    let mut buf = Vec::with_capacity((meta.len() as usize).min(MAX_DIFF_BYTES + 1));
    if file
        .by_ref()
        .take((MAX_DIFF_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .is_err()
    {
        return make_err("读取文件内容失败。".to_string());
    }

    let sniff_len = buf.len().min(BINARY_SNIFF_BYTES);
    if buf[..sniff_len].contains(&0) {
        return GitDiffResponse {
            ok: true,
            rel_path: rel_forward.to_string(),
            full_path,
            diff: String::new(),
            truncated: false,
            is_binary: true,
            error: None,
        };
    }

    let mut truncated = buf.len() > MAX_DIFF_BYTES || meta.len() > MAX_DIFF_BYTES as u64;
    if buf.len() > MAX_DIFF_BYTES {
        buf.truncate(MAX_DIFF_BYTES);
        trim_incomplete_utf8_tail(&mut buf);
    }

    let text = String::from_utf8_lossy(&buf);
    let lines: Vec<&str> = text.lines().collect();

    let mut diff = String::new();
    diff.push_str(&format!("diff --git a/{rel_forward} b/{rel_forward}\n"));
    diff.push_str("new file mode 100644\n");
    diff.push_str("--- /dev/null\n");
    diff.push_str(&format!("+++ b/{rel_forward}\n"));
    if !lines.is_empty() {
        diff.push_str(&format!("@@ -0,0 +1,{} @@\n", lines.len()));
        for line in &lines {
            let needed = line.len() + 2;
            if diff.len() + needed > MAX_DIFF_BYTES {
                truncated = true;
                break;
            }
            diff.push('+');
            diff.push_str(line);
            diff.push('\n');
        }
    }

    let (capped, was_capped) = truncate_utf8_str(&diff, MAX_DIFF_BYTES);
    let final_diff = capped.trim_end_matches('\n').to_string();

    GitDiffResponse {
        ok: true,
        rel_path: rel_forward.to_string(),
        full_path,
        diff: final_diff,
        truncated: truncated || was_capped,
        is_binary: false,
        error: None,
    }
}

fn diff_indicates_binary(diff: &str) -> bool {
    diff.lines().any(|line| {
        (line.starts_with("Binary files ") && line.ends_with(" differ"))
            || line == "GIT binary patch"
    })
}

pub async fn git_diff(
    git_exe: Option<&str>,
    root_dir: &str,
    rel_path: &str,
    scope: &str,
    base_env: Option<&HashMap<String, String>>,
) -> GitDiffResponse {
    let make_err = |error: String| GitDiffResponse {
        ok: false,
        rel_path: rel_path.to_string(),
        full_path: String::new(),
        diff: String::new(),
        truncated: false,
        is_binary: false,
        error: Some(error),
    };

    let canon_root = match validate_root_dir(root_dir) {
        Ok(r) => r,
        Err(error) => return make_err(error),
    };

    let (target_path, rel_forward) = match resolve_git_target_inside_root(&canon_root, rel_path) {
        Ok(v) => v,
        Err(error) => return make_err(error),
    };

    let full_path = target_path.to_string_lossy().into_owned();

    if scope == "untracked" {
        let target_clone = target_path.clone();
        let rel_clone = rel_forward.clone();
        return match tokio::task::spawn_blocking(move || {
            synthesize_untracked_diff(&target_clone, &rel_clone)
        })
        .await
        {
            Ok(resp) => resp,
            Err(_) => make_err("读取未跟踪文件差异失败。".to_string()),
        };
    }

    if git_exe.is_none() {
        return make_err("未找到 Git。".to_string());
    }

    let raw_diff = match scope {
        "staged" => {
            run_git(
                git_exe,
                &canon_root,
                &[
                    "-c",
                    "core.quotepath=false",
                    "diff",
                    "--cached",
                    "--no-color",
                    "--",
                    &rel_forward,
                ],
                false,
                base_env,
            )
            .await
        }
        "unstaged" => {
            run_git(
                git_exe,
                &canon_root,
                &[
                    "-c",
                    "core.quotepath=false",
                    "diff",
                    "--no-color",
                    "--",
                    &rel_forward,
                ],
                false,
                base_env,
            )
            .await
        }
        "all" => {
            let head_diff = run_git(
                git_exe,
                &canon_root,
                &[
                    "-c",
                    "core.quotepath=false",
                    "diff",
                    "HEAD",
                    "--no-color",
                    "--",
                    &rel_forward,
                ],
                false,
                base_env,
            )
            .await;
            match head_diff {
                Ok(out) => Ok(out),
                Err(_) => {
                    // Fallback for repos with an unborn HEAD (no commits yet).
                    run_git(
                        git_exe,
                        &canon_root,
                        &[
                            "-c",
                            "core.quotepath=false",
                            "diff",
                            "--cached",
                            "--no-color",
                            "--",
                            &rel_forward,
                        ],
                        false,
                        base_env,
                    )
                    .await
                }
            }
        }
        _ => return make_err("无效的 diff 范围。".to_string()),
    };

    let diff_text = match raw_diff {
        Ok(out) => out,
        Err(error) => return make_err(error),
    };

    let is_binary = diff_indicates_binary(&diff_text);
    let (capped, truncated) = truncate_utf8_str(&diff_text, MAX_DIFF_BYTES);

    GitDiffResponse {
        ok: true,
        rel_path: rel_forward,
        full_path,
        diff: capped.to_string(),
        truncated,
        is_binary,
        error: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::find_cli;

    fn make_temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tm-wf-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn git_exe_for_tests() -> Option<String> {
        let env: HashMap<String, String> = std::env::vars().collect();
        find_cli("git", &env)
    }

    #[test]
    fn rejects_path_traversal_and_absolute_paths() {
        let root = make_temp_dir("traversal");
        fs::write(root.join("ok.txt"), "hello").unwrap();
        let root_str = root.to_string_lossy().into_owned();

        assert!(!list_dir(&root_str, "..").ok);
        assert!(!list_dir(&root_str, "a/../../outside").ok);
        assert!(!list_dir(&root_str, "/etc").ok);
        assert!(!list_dir(&root_str, r"C:\Windows").ok);

        assert!(!read_file_preview(&root_str, "../ok.txt").ok);
        assert!(!read_file_preview(&root_str, r"C:\Windows\win.ini").ok);
        assert!(!read_file_preview(&root_str, "").ok);
        assert!(!read_file_preview(&root_str, "bad\0file").ok);

        let ok_res = read_file_preview(&root_str, "ok.txt");
        assert!(ok_res.ok);
        assert_eq!(ok_res.content, "hello");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn list_dir_skips_ignored_dirs_and_sorts_dirs_before_files() {
        let root = make_temp_dir("listdir");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(root.join("node_modules").join("pkg")).unwrap();
        fs::create_dir_all(root.join("target")).unwrap();
        fs::create_dir_all(root.join(".codegraph")).unwrap();
        fs::create_dir_all(root.join("dist")).unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("Alpha")).unwrap();
        fs::write(root.join("zebra.txt"), "z").unwrap();
        fs::write(root.join("README.md"), "readme").unwrap();
        fs::write(root.join("中文文档.md"), "你好").unwrap();
        fs::write(root.join("src").join("lib.rs"), "fn main() {}").unwrap();

        let root_str = root.to_string_lossy().into_owned();
        let res = list_dir(&root_str, "");
        assert!(res.ok);
        assert!(!res.truncated);

        let names: Vec<&str> = res.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["Alpha", "src", "README.md", "zebra.txt", "中文文档.md"]);
        assert!(res.entries[0].is_dir);
        assert!(res.entries[1].is_dir);
        assert!(!res.entries[2].is_dir);

        let sub = list_dir(&root_str, "src");
        assert!(sub.ok);
        assert_eq!(sub.entries.len(), 1);
        assert_eq!(sub.entries[0].rel_path, "src/lib.rs");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn search_files_ranks_exact_prefix_substring_subsequence_and_skips_ignored() {
        let root = make_temp_dir("search");
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::create_dir_all(root.join("src").join("nested")).unwrap();
        fs::write(root.join("node_modules").join("app.js"), "ignored").unwrap();
        fs::write(root.join("src").join("app.js"), "exact").unwrap();
        fs::write(root.join("src").join("app_config.js"), "prefix").unwrap();
        fs::write(root.join("src").join("my_app.js"), "substr").unwrap();
        fs::write(root.join("src").join("nested").join("a_p_p.js"), "subseq").unwrap();
        fs::write(root.join("src").join("说明文档.md"), "cjk").unwrap();

        let root_str = root.to_string_lossy().into_owned();
        let res = search_files(&root_str, "app.js", Some(10));
        assert!(res.ok);
        assert!(!res.items.iter().any(|i| i.rel_path.contains("node_modules")));
        assert_eq!(res.items[0].rel_path, "src/app.js");

        let subseq = search_files(&root_str, "app", Some(10));
        assert!(subseq.ok);
        let rels: Vec<&str> = subseq.items.iter().map(|i| i.rel_path.as_str()).collect();
        assert_eq!(rels[0], "src/app.js");
        assert_eq!(rels[1], "src/app_config.js");
        assert_eq!(rels[2], "src/my_app.js");
        assert_eq!(rels[3], "src/nested/a_p_p.js");

        let cjk = search_files(&root_str, "说明", None);
        assert!(cjk.ok);
        assert_eq!(cjk.items.len(), 1);
        assert_eq!(cjk.items[0].rel_path, "src/说明文档.md");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn preview_detects_binary_infers_language_and_truncates_large_files() {
        let root = make_temp_dir("preview");
        fs::write(root.join("bin.dat"), b"PNG\x00\x01\x02\x03").unwrap();
        fs::write(root.join("code.rs"), "fn hi() {\n    println!(\"你好\");\n}\n").unwrap();

        let mut many_lines = String::new();
        for i in 1..=5_050 {
            many_lines.push_str(&format!("line {i}\n"));
        }
        fs::write(root.join("long.py"), &many_lines).unwrap();

        let root_str = root.to_string_lossy().into_owned();

        let bin = read_file_preview(&root_str, "bin.dat");
        assert!(bin.ok);
        assert!(bin.is_binary);
        assert!(bin.content.is_empty());

        let rs = read_file_preview(&root_str, "code.rs");
        assert!(rs.ok);
        assert!(!rs.is_binary);
        assert!(!rs.truncated);
        assert_eq!(rs.language, "rs");
        assert_eq!(rs.total_lines, 3);
        assert!(rs.content.contains("你好"));

        let long = read_file_preview(&root_str, "long.py");
        assert!(long.ok);
        assert!(long.truncated);
        assert_eq!(long.language, "py");
        assert_eq!(long.total_lines, 5_050);
        assert_eq!(long.content.lines().count(), 5_000);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parses_git_branch_headers_numstat_and_renames() {
        assert_eq!(parse_branch_header("## main...origin/main [ahead 2]"), "main");
        assert_eq!(parse_branch_header("## No commits yet on dev"), "dev");
        assert_eq!(parse_branch_header("## HEAD (no branch)"), "HEAD");

        assert_eq!(normalize_numstat_path("src/{old.rs => new.rs}"), "src/new.rs");
        assert_eq!(normalize_numstat_path("src/{sub => }/a.rs"), "src/a.rs");
        assert_eq!(normalize_numstat_path("src/{ => sub}/a.rs"), "src/sub/a.rs");
        assert_eq!(normalize_numstat_path("old.txt => new.txt"), "new.txt");

        let stats = parse_numstat("10\t2\tsrc/lib.rs\n-\t-\timg/logo.png\n", "");
        assert_eq!(stats.get("src/lib.rs"), Some(&(Some(10), Some(2))));
        assert_eq!(stats.get("img/logo.png"), Some(&(None, None)));

        let status = "## main\nMM src/lib.rs\nR  old.txt -> new.txt\n?? 新建.md\n";
        let staged_stats = parse_numstat("4\t1\tsrc/lib.rs\n0\t0\told.txt => new.txt\n", "");
        let unstaged_stats = parse_numstat("2\t0\tsrc/lib.rs\n", "");
        let root = Path::new(r"E:\fake");
        let (branch, staged, unstaged, untracked, total) =
            parse_git_status_and_stats(status, &staged_stats, &unstaged_stats, root, "");
        assert_eq!(branch, "main");
        assert_eq!(staged.len(), 2);
        assert_eq!(unstaged.len(), 1);
        assert_eq!(untracked.len(), 1);
        assert_eq!(total, 3);
        let renamed = staged.iter().find(|i| i.rel_path == "new.txt").unwrap();
        assert_eq!(renamed.status, "R");
        assert_eq!(renamed.old_path.as_deref(), Some("old.txt"));
        assert_eq!(untracked[0].rel_path, "新建.md");
    }

    #[test]
    fn strip_sub_prefix_and_unquote_handle_utf8_boundaries_safely() {
        // Byte offset 4 ("src/".len()) lands inside the 2nd CJK char of "中文/a.txt"; must not panic.
        assert_eq!(strip_sub_prefix("中文/a.txt", "src/"), None);
        assert_eq!(strip_sub_prefix("src/a.txt", "src/"), Some("a.txt".to_string()));
        assert_eq!(strip_sub_prefix("src/", "src/"), None);
        assert_eq!(strip_sub_prefix("中文/子目录/a.txt", "中文/"), Some("子目录/a.txt".to_string()));
        #[cfg(windows)]
        assert_eq!(strip_sub_prefix("SRC/a.txt", "src/"), Some("a.txt".to_string()));

        // Valid octal UTF-8 escape vs malformed "\0" followed by multi-byte UTF-8 char.
        assert_eq!(unquote_git_path(r#""\344\270\255.txt""#), "中.txt");
        assert_eq!(unquote_git_path(r#""\0中""#), r"\0中");
    }

    #[tokio::test]
    async fn git_changes_and_diff_work_end_to_end_with_temp_repo_and_non_repo() {
        let Some(git) = git_exe_for_tests() else {
            return;
        };

        // 1. Non-git directory returns ok: true, is_git_repo: false.
        let non_repo = make_temp_dir("nongit");
        let non_repo_str = non_repo.to_string_lossy().into_owned();
        let non_res = git_changes(Some(&git), &non_repo_str, None).await;
        assert!(non_res.ok);
        assert!(!non_res.is_git_repo);
        assert_eq!(non_res.total_count, 0);
        let _ = fs::remove_dir_all(&non_repo);

        // 2. Real temp git repo with staged, unstaged, untracked, CJK filename, and deleted file.
        let repo = make_temp_dir("gitrepo");
        let repo_str = repo.to_string_lossy().into_owned();
        run_git(Some(&git), &repo, &["init", "-b", "main"], false, None)
            .await
            .unwrap();
        run_git(Some(&git), &repo, &["config", "user.name", "Test"], false, None)
            .await
            .unwrap();
        run_git(
            Some(&git),
            &repo,
            &["config", "user.email", "test@example.com"],
            false,
            None,
        )
        .await
        .unwrap();

        fs::write(repo.join("base.txt"), "line1\nline2\n").unwrap();
        fs::write(repo.join("中文文件.txt"), "初始内容\n").unwrap();
        fs::write(repo.join("to_delete.txt"), "bye\n").unwrap();
        run_git(Some(&git), &repo, &["add", "."], false, None)
            .await
            .unwrap();
        run_git(Some(&git), &repo, &["commit", "-m", "init"], false, None)
            .await
            .unwrap();

        // Staged modification on base.txt
        fs::write(repo.join("base.txt"), "line1\nline2\nstaged_line\n").unwrap();
        run_git(Some(&git), &repo, &["add", "base.txt"], false, None)
            .await
            .unwrap();
        // Additional unstaged modification on base.txt (MM)
        fs::write(repo.join("base.txt"), "line1\nline2\nstaged_line\nunstaged_line\n").unwrap();

        // Unstaged modification on CJK file
        fs::write(repo.join("中文文件.txt"), "初始内容\n新增一行\n").unwrap();

        // Delete tracked file
        fs::remove_file(repo.join("to_delete.txt")).unwrap();

        // Untracked file
        fs::write(repo.join("fresh.rs"), "fn fresh() {}\n").unwrap();

        let changes = git_changes(Some(&git), &repo_str, None).await;
        assert!(changes.ok, "changes error: {:?}", changes.error);
        assert!(changes.is_git_repo);
        assert_eq!(changes.branch, "main");
        assert_eq!(changes.total_count, 4);

        let staged_base = changes.staged.iter().find(|i| i.rel_path == "base.txt").unwrap();
        assert_eq!(staged_base.status, "M");
        assert_eq!(staged_base.added, Some(1));
        assert_eq!(staged_base.deleted, Some(0));

        assert!(changes.unstaged.iter().any(|i| i.rel_path == "中文文件.txt"));
        assert!(changes.unstaged.iter().any(|i| i.rel_path == "to_delete.txt" && i.status == "D"));
        assert!(changes.untracked.iter().any(|i| i.rel_path == "fresh.rs" && i.status == "?"));

        // Diffs
        let d_staged = git_diff(Some(&git), &repo_str, "base.txt", "staged", None).await;
        assert!(d_staged.ok);
        assert!(d_staged.diff.contains("+staged_line"));
        assert!(!d_staged.diff.contains("+unstaged_line"));

        let d_unstaged = git_diff(Some(&git), &repo_str, "中文文件.txt", "unstaged", None).await;
        assert!(d_unstaged.ok);
        assert!(d_unstaged.diff.contains("+新增一行"));

        let d_deleted = git_diff(Some(&git), &repo_str, "to_delete.txt", "unstaged", None).await;
        assert!(d_deleted.ok);
        assert!(d_deleted.diff.contains("-bye"));

        let d_untracked = git_diff(Some(&git), &repo_str, "fresh.rs", "untracked", None).await;
        assert!(d_untracked.ok);
        assert!(d_untracked.diff.contains("new file mode 100644"));
        assert!(d_untracked.diff.contains("+fn fresh() {}"));

        let d_all = git_diff(Some(&git), &repo_str, "base.txt", "all", None).await;
        assert!(d_all.ok);
        assert!(d_all.diff.contains("+staged_line"));
        assert!(d_all.diff.contains("+unstaged_line"));

        // Path traversal rejected on git_diff
        let d_bad = git_diff(Some(&git), &repo_str, "../escape.txt", "unstaged", None).await;
        assert!(!d_bad.ok);

        let _ = fs::remove_dir_all(&repo);
    }
}
