use serde::Serialize;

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

pub fn sanitize_resume_id(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > 512
        || trimmed.contains(['\r', '\n', '\0'])
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub fn build_launch_args(cli_id: &str, mode: Option<&str>, resume_id: Option<&str>) -> Vec<String> {
    let Some(cli) = find_cli_def(cli_id) else {
        return Vec::new();
    };
    match mode.unwrap_or("new") {
        "continue" => cli.continue_args.iter().map(|s| (*s).to_string()).collect(),
        "resume" => {
            if let Some(safe_id) = resume_id.and_then(sanitize_resume_id) {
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
    fn launch_args_match_modes_and_sanitize() {
        assert!(build_launch_args("pi", Some("new"), None).is_empty());
        assert_eq!(
            build_launch_args("codex", Some("continue"), None),
            vec!["resume", "--last"]
        );
        assert_eq!(
            build_launch_args("pi", Some("resume"), Some("  sess-1  ")),
            vec!["--session", "sess-1"]
        );
        assert_eq!(
            build_launch_args("claude", Some("resume"), Some("bad\nid")),
            vec!["--continue"]
        );
        assert_eq!(
            build_launch_args("opencode", Some("resume"), Some("abc")),
            vec!["--continue"]
        );
    }
}
