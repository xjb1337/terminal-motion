use crate::env::is_cmd_safe_arg;
use regex::Regex;
use serde::Serialize;
use std::path::Path;
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy)]
pub struct CliDef {
    pub id: &'static str,
    pub name: &'static str,
    pub command: &'static str,
    pub mark: &'static str,
    pub color: &'static str,
    pub rgb: [u8; 3],
    pub tagline: &'static str,
    pub install_command: &'static str,
    pub update_command: &'static str,
    pub version_args: &'static [&'static str],
    pub continue_args: &'static [&'static str],
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogItemResponse {
    pub id: String,
    pub name: String,
    pub command: String,
    pub mark: String,
    pub color: String,
    pub rgb: [u8; 3],
    pub tagline: String,
    pub install_command: String,
    pub update_command: String,
    pub installed: bool,
    pub path: String,
    pub version: String,
}

pub const CLI_CATALOG: &[CliDef] = &[
    CliDef {
        id: "pi",
        name: "Pi",
        command: "pi",
        mark: "π",
        color: "#9aefd1",
        rgb: [154, 239, 209],
        tagline: "轻量终端代码代理，支持扩展与会话分支",
        install_command: "npm install -g @earendil-works/pi-coding-agent",
        update_command: "pi update self",
        version_args: &["--version"],
        continue_args: &["--continue"],
    },
    CliDef {
        id: "antigravity",
        name: "Antigravity",
        command: "agy",
        mark: "∧",
        color: "#b9b5ff",
        rgb: [185, 181, 255],
        tagline: "Google Antigravity 代理 CLI 与工作区协作",
        install_command: "irm https://antigravity.google/cli/install.ps1 | iex",
        update_command: "agy update",
        version_args: &["--version"],
        continue_args: &["--continue"],
    },
    CliDef {
        id: "codex",
        name: "Codex",
        command: "codex",
        mark: ">_",
        color: "#f2c88e",
        rgb: [242, 200, 142],
        tagline: "OpenAI 终端编码代理与本地会话恢复",
        install_command: "npm install -g @openai/codex",
        update_command: "codex update",
        version_args: &["--version"],
        continue_args: &["resume", "--last"],
    },
    CliDef {
        id: "claude",
        name: "Claude Code",
        command: "claude",
        mark: "✳",
        color: "#e8a882",
        rgb: [232, 168, 130],
        tagline: "Anthropic 终端智能编程与代码库重构助手",
        install_command: "npm install -g @anthropic-ai/claude-code",
        update_command: "claude update",
        version_args: &["--version"],
        continue_args: &["--continue"],
    },
    CliDef {
        id: "gemini",
        name: "Gemini CLI",
        command: "gemini",
        mark: "✦",
        color: "#8ec5ff",
        rgb: [142, 197, 255],
        tagline: "Google Gemini 开源多模态终端代理",
        install_command: "npm install -g @google/gemini-cli",
        update_command: "npm install -g @google/gemini-cli@latest",
        version_args: &["--version"],
        continue_args: &["--resume"],
    },
    CliDef {
        id: "opencode",
        name: "OpenCode",
        command: "opencode",
        mark: "[]",
        color: "#7ee7a8",
        rgb: [126, 231, 168],
        tagline: "开源多模型终端编码工作台",
        install_command: "npm install -g opencode-ai",
        update_command: "opencode upgrade",
        version_args: &["--version"],
        continue_args: &["--continue"],
    },
];

pub fn find_cli_def(id: &str) -> Option<&'static CliDef> {
    CLI_CATALOG.iter().find(|item| item.id == id)
}

fn session_token_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$").expect("valid session id regex"))
}

fn pi_session_uuid(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    let candidate = stem.rsplit('_').next()?;
    let re = session_token_re();
    (candidate.contains('-') && re.is_match(candidate)).then(|| candidate.to_string())
}

/// Validates a resume id coming from the renderer before it becomes a CLI argument.
///
/// Most CLIs use opaque UUID-like tokens. Pi uses the session file path; it must point at a
/// `.jsonl` file under `~/.pi/agent/sessions`. When that path contains cmd.exe metacharacters
/// (for example a project folder named `R&D`), the session UUID from the file name is passed
/// instead, because `pi --session` also accepts a session id.
pub fn validate_resume_id(cli_id: &str, value: &str, home_dir: &Path) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 1024 || trimmed.chars().any(char::is_control) {
        return None;
    }
    if cli_id != "pi" {
        return session_token_re().is_match(trimmed).then(|| trimmed.to_string());
    }

    let path = Path::new(trimmed);
    let is_jsonl = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"));
    if !path.is_absolute() || !is_jsonl {
        return None;
    }
    let root = std::fs::canonicalize(home_dir.join(".pi").join("agent").join("sessions")).ok()?;
    let canonical = std::fs::canonicalize(path).ok()?;
    if !canonical.starts_with(&root) || !canonical.is_file() {
        return None;
    }
    if is_cmd_safe_arg(trimmed) {
        Some(trimmed.to_string())
    } else {
        pi_session_uuid(path)
    }
}

/// `resume_id` must already be validated with [`validate_resume_id`].
pub fn build_launch_args(cli_id: &str, mode: Option<&str>, resume_id: Option<&str>) -> Vec<String> {
    let Some(cli) = find_cli_def(cli_id) else {
        return Vec::new();
    };
    match mode.unwrap_or("new") {
        "continue" => cli.continue_args.iter().map(|s| (*s).to_string()).collect(),
        "resume" => {
            if let Some(safe_id) = resume_id.filter(|id| !id.is_empty()).map(str::to_string) {
                match cli_id {
                    "pi" => vec!["--session".to_string(), safe_id],
                    "codex" => vec!["resume".to_string(), safe_id],
                    "opencode" => vec!["--continue".to_string()],
                    _ => vec!["--resume".to_string(), safe_id],
                }
            } else {
                cli.continue_args.iter().map(|s| (*s).to_string()).collect()
            }
        }
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_contains_six_clis() {
        assert_eq!(CLI_CATALOG.len(), 6);
        assert_eq!(find_cli_def("antigravity").unwrap().command, "agy");
        assert!(find_cli_def("unknown").is_none());
    }

    #[test]
    fn launch_args_match_modes() {
        assert!(build_launch_args("pi", Some("new"), None).is_empty());
        assert_eq!(
            build_launch_args("codex", Some("continue"), None),
            vec!["resume", "--last"]
        );
        assert_eq!(
            build_launch_args("pi", Some("resume"), Some("sess-1")),
            vec!["--session", "sess-1"]
        );
        assert_eq!(
            build_launch_args("claude", Some("resume"), None),
            vec!["--continue"]
        );
        assert_eq!(
            build_launch_args("opencode", Some("resume"), Some("abc")),
            vec!["--continue"]
        );
    }

    #[test]
    fn validates_resume_ids() {
        let home = std::env::temp_dir().join(format!("tm-resume-{}", uuid::Uuid::new_v4()));
        let uuid = "01a22a86-b1f9-76b1-bd99-ab818d4f5a14";
        assert_eq!(validate_resume_id("codex", &format!("  {uuid}  "), &home).as_deref(), Some(uuid));
        for bad in ["abc&calc", "--dangerously-skip-permissions", "a b", "bad\nid", "%PATH%", ""] {
            assert!(validate_resume_id("claude", bad, &home).is_none(), "{bad:?}");
        }

        let sessions = home.join(".pi").join("agent").join("sessions");
        let plain_dir = sessions.join("--E--terminal--");
        let amp_dir = sessions.join("--E--R&D--");
        std::fs::create_dir_all(&plain_dir).unwrap();
        std::fs::create_dir_all(&amp_dir).unwrap();
        let file_name = format!("2026-11-30T03-36-40-186Z_{uuid}.jsonl");
        let plain = plain_dir.join(&file_name);
        let amp = amp_dir.join(&file_name);
        std::fs::write(&plain, "{}").unwrap();
        std::fs::write(&amp, "{}").unwrap();
        let outside = home.join("other.jsonl");
        std::fs::write(&outside, "{}").unwrap();

        let plain_str = plain.to_string_lossy().into_owned();
        assert_eq!(validate_resume_id("pi", &plain_str, &home), Some(plain_str));
        assert_eq!(validate_resume_id("pi", &amp.to_string_lossy(), &home).as_deref(), Some(uuid));
        assert!(validate_resume_id("pi", &outside.to_string_lossy(), &home).is_none());
        assert!(validate_resume_id("pi", &plain_dir.join("missing.jsonl").to_string_lossy(), &home).is_none());
        assert!(validate_resume_id("pi", "relative.jsonl", &home).is_none());

        let _ = std::fs::remove_dir_all(&home);
    }
}
