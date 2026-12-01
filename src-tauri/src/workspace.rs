use crate::env::CREATE_NO_WINDOW;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::process::Command;

const GIT_NULL: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };

const VERSION_FEEDS: &[(&str, &str)] = &[
    (
        "antigravity",
        "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json",
    ),
    (
        "pi",
        "https://registry.npmjs.org/@earendil-works%2fpi-coding-agent/latest",
    ),
    (
        "codex",
        "https://registry.npmjs.org/@openai%2fcodex/latest",
    ),
    (
        "claude",
        "https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest",
    ),
    (
        "gemini",
        "https://registry.npmjs.org/@google%2fgemini-cli/latest",
    ),
    ("opencode", "https://registry.npmjs.org/opencode-ai/latest"),
];

#[derive(Debug, Deserialize)]
pub struct CreateProjectArgs {
    #[serde(default)]
    pub parent: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub mode: String,
}

#[derive(Debug, Serialize)]
pub struct BranchesResult {
    pub current: String,
    pub local: Vec<String>,
    pub remote: Vec<String>,
}

fn invalid_folder_chars_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"[<>:"/\\|?*\x00-\x1f]|[. ]$"#).expect("valid folder regex"))
}

fn reserved_win_name_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)")
            .expect("valid reserved regex")
    })
}

fn https_or_ssh_url_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:https|ssh)://(?:[^\s/@]+@)?[a-z0-9.-]+(?::\d{1,5})?/[^\s]+$")
            .expect("valid git url regex")
    })
}

fn scp_ssh_url_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[^\s-]+[^\s]*$")
            .expect("valid scp ssh regex")
    })
}

fn semver_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\d+\.\d+\.\d+$").expect("valid semver regex"))
}

fn clone_strip_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:git_dir|git_work_tree|git_config(?:_.*)?|git_template_dir|gcm_interactive|ssh_askpass)$",
        )
        .expect("valid strip env regex")
    })
}

pub fn validate_windows_folder_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty()
        || name != name.trim()
        || name.chars().count() > 120
        || invalid_folder_chars_re().is_match(name)
        || reserved_win_name_re().is_match(name)
    {
        return Err("请输入有效的 Windows 文件夹名称。".to_string());
    }
    Ok(())
}

pub fn validate_git_clone_url(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed != url
        || trimmed.starts_with('-')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("请输入有效的 HTTPS 或 SSH Git 仓库地址。".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("file://") || lower.starts_with("ext::") || lower.starts_with("fd::") {
        return Err("不支持本地或非安全协议的仓库地址。".to_string());
    }

    let valid_syntax = if let Some(rest) = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("ssh://"))
    {
        if !https_or_ssh_url_re().is_match(trimmed) {
            false
        } else if let Some(slash) = rest.find('/') {
            let path = &rest[slash + 1..];
            !path.is_empty()
                && !path
                    .split('/')
                    .any(|seg| seg == ".." || (seg == "." && path.trim_matches('/') == "."))
        } else {
            false
        }
    } else if scp_ssh_url_re().is_match(trimmed) {
        let path = trimmed.split_once(':').map(|(_, p)| p).unwrap_or("");
        !path.is_empty() && !path.split('/').any(|seg| seg == "..")
    } else {
        false
    };

    if !valid_syntax {
        return Err("请输入有效的 HTTPS 或 SSH Git 仓库地址。".to_string());
    }
    Ok(())
}

pub async fn run_git(
    git_exe: Option<&str>,
    cwd: &Path,
    args: &[&str],
    is_clone: bool,
    base_env: Option<&HashMap<String, String>>,
) -> Result<String, String> {
    let exe = git_exe.ok_or_else(|| "未找到 Git for Windows。".to_string())?;
    let mut env: HashMap<String, String> = match base_env {
        Some(provided) => provided.clone(),
        None => std::env::vars().collect(),
    };
    if is_clone {
        env.retain(|k, _| !clone_strip_key_re().is_match(k));
        env.insert("GIT_TERMINAL_PROMPT".to_string(), "0".to_string());
        env.insert("GCM_INTERACTIVE".to_string(), "never".to_string());
        env.insert("GIT_ALLOW_PROTOCOL".to_string(), "https:ssh".to_string());
    }

    let mut cmd = Command::new(exe);
    // Folders opened in the workbench may be untrusted; a repo-local `core.fsmonitor` would
    // otherwise run an arbitrary command during index refreshes (e.g. `git switch`).
    cmd.arg("-c")
        .arg(format!("core.hooksPath={GIT_NULL}"))
        .arg("-c")
        .arg("core.fsmonitor=false")
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(&env)
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let timeout_secs = if is_clone { 180 } else { 15 };
    let output = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
        .await
        .map_err(|_| {
            if is_clone {
                "仓库克隆超时，请检查网络连接或代理设置。".to_string()
            } else {
                "Git 操作超时。".to_string()
            }
        })?
        .map_err(|_| {
            if is_clone {
                "无法启动 Git 进程，请检查 Git for Windows 安装。".to_string()
            } else {
                "Git 操作失败。".to_string()
            }
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let message = if stderr.is_empty() {
            if is_clone {
                "仓库克隆失败，请检查地址、网络或目标目录。".to_string()
            } else {
                "Git 操作失败。".to_string()
            }
        } else {
            stderr.chars().take(600).collect()
        };
        return Err(message);
    }

    // Only trailing newlines are trimmed: `git status --porcelain` lines start with a meaningful
    // space (` M file`), and stripping it corrupts the `XY path` columns.
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim_end_matches(['\r', '\n'])
        .to_string())
}

pub async fn create_project(
    git_exe: Option<&str>,
    args: CreateProjectArgs,
    base_env: Option<&HashMap<String, String>>,
) -> Result<String, String> {
    let parent_path = Path::new(&args.parent);
    if !parent_path.is_absolute() || !parent_path.is_dir() {
        return Err("请选择父目录。".to_string());
    }
    validate_windows_folder_name(&args.name)?;
    if args.mode != "init" && args.mode != "clone" {
        return Err("未知的项目类型。".to_string());
    }
    if args.mode == "clone" {
        validate_git_clone_url(&args.url)?;
    }

    let dest = parent_path.join(&args.name);
    if let Err(err) = tokio::fs::create_dir(&dest).await {
        if err.kind() == std::io::ErrorKind::AlreadyExists {
            return Err("同名目录已存在，请更换名称或打开已有目录。".to_string());
        }
        return Err("无法创建目录。".to_string());
    }

    let dest_str = dest.to_string_lossy().into_owned();
    let result = if args.mode == "clone" {
        let tmp = std::env::temp_dir();
        run_git(
            git_exe,
            &tmp,
            &["-c", "http.followRedirects=initial", "clone", "--", &args.url, &dest_str],
            true,
            base_env,
        )
        .await
    } else {
        run_git(git_exe, &dest, &["init", "-b", "main"], false, base_env).await
    };

    match result {
        Ok(_) => Ok(dest_str),
        Err(err) => {
            if dest.starts_with(parent_path) && dest != parent_path {
                let _ = tokio::fs::remove_dir_all(&dest).await;
            }
            Err(err)
        }
    }
}

pub async fn branches(
    git_exe: Option<&str>,
    cwd: &str,
    base_env: Option<&HashMap<String, String>>,
) -> Result<BranchesResult, String> {
    let cwd_path = Path::new(cwd);
    let refs = run_git(
        git_exe,
        cwd_path,
        &[
            "for-each-ref",
            "--format=%(refname)%09%(symref)",
            "refs/heads",
            "refs/remotes",
        ],
        false,
        base_env,
    )
    .await?;
    let current = run_git(
        git_exe,
        cwd_path,
        &["branch", "--show-current"],
        false,
        base_env,
    )
    .await?;

    let mut local_set = HashSet::new();
    let mut local = Vec::new();
    if !current.is_empty() && local_set.insert(current.clone()) {
        local.push(current.clone());
    }
    let mut remote = Vec::new();
    for row in refs.lines() {
        let trimmed = row.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(2, '\t');
        let ref_name = parts.next().unwrap_or("");
        let symbolic = parts.next().unwrap_or("");
        if !symbolic.is_empty() {
            continue;
        }
        if let Some(name) = ref_name.strip_prefix("refs/heads/") {
            if local_set.insert(name.to_string()) {
                local.push(name.to_string());
            }
        } else if let Some(name) = ref_name.strip_prefix("refs/remotes/") {
            remote.push(name.to_string());
        }
    }

    Ok(BranchesResult {
        current,
        local,
        remote,
    })
}

pub async fn switch_branch(
    git_exe: Option<&str>,
    cwd: &str,
    ref_spec: &str,
    base_env: Option<&HashMap<String, String>>,
) -> Result<String, String> {
    let info = branches(git_exe, cwd, base_env).await?;
    if ref_spec == format!("local:{}", info.current) {
        return Ok(info.current);
    }
    let cwd_path = Path::new(cwd);
    if let Some(name) = ref_spec.strip_prefix("local:") {
        if info.local.iter().any(|b| b == name) {
            run_git(
                git_exe,
                cwd_path,
                &["switch", "--no-guess", "--", name],
                false,
                base_env,
            )
            .await?;
        } else {
            return Err("分支已发生变化，请重新选择。".to_string());
        }
    } else if let Some(name) = ref_spec.strip_prefix("remote:") {
        if info.remote.iter().any(|b| b == name) {
            run_git(
                git_exe,
                cwd_path,
                &["switch", "--track", "--", name],
                false,
                base_env,
            )
            .await?;
        } else {
            return Err("分支已发生变化，请重新选择。".to_string());
        }
    } else {
        return Err("分支已发生变化，请重新选择。".to_string());
    }
    run_git(
        git_exe,
        cwd_path,
        &["branch", "--show-current"],
        false,
        base_env,
    )
    .await
}

pub async fn release_versions(ids: Vec<String>) -> HashMap<String, Option<String>> {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(9))
        .build()
    {
        Ok(c) => c,
        Err(_) => return HashMap::new(),
    };

    let mut handles = Vec::new();
    for &(id, url) in VERSION_FEEDS {
        if !ids.iter().any(|item| item == id) {
            continue;
        }
        let client = client.clone();
        handles.push(tokio::spawn(async move {
            let version = match client.get(url).send().await {
                Ok(resp) if resp.status().is_success() => resp
                    .json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| v.get("version").and_then(Value::as_str).map(str::to_string))
                    .filter(|ver| semver_re().is_match(ver)),
                _ => None,
            };
            (id.to_string(), version)
        }));
    }

    let mut out = HashMap::new();
    for handle in handles {
        if let Ok((id, ver)) = handle.await {
            out.insert(id, ver);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_windows_folder_names() {
        assert!(validate_windows_folder_name("my-project_1").is_ok());
        assert!(validate_windows_folder_name("CON").is_err());
        assert!(validate_windows_folder_name("aux.txt").is_err());
        assert!(validate_windows_folder_name("bad:name").is_err());
        assert!(validate_windows_folder_name("trailing.").is_err());
        assert!(validate_windows_folder_name(" leading").is_err());
    }

    #[test]
    fn validates_git_clone_urls() {
        assert!(validate_git_clone_url("https://github.com/org/repo").is_ok());
        assert!(validate_git_clone_url("https://gitlab.com/group/sub/repo.git").is_ok());
        assert!(validate_git_clone_url("git@github.com:org/repo.git").is_ok());
        assert!(validate_git_clone_url("ssh://git@git.company.internal:2222/team/app.git").is_ok());
        assert!(validate_git_clone_url("https://github.com/org/..").is_err());
        assert!(validate_git_clone_url("file:///C:/repo").is_err());
        assert!(validate_git_clone_url("ext::sh -c evil").is_err());
        assert!(validate_git_clone_url("--upload-pack=evil").is_err());
        assert!(validate_git_clone_url("http://github.com/org/repo").is_err());
    }

    #[test]
    fn strips_unsafe_git_clone_env_and_preserves_proxy() {
        let re = clone_strip_key_re();
        assert!(re.is_match("GIT_CONFIG_PARAMETERS"));
        assert!(re.is_match("GIT_CONFIG_COUNT"));
        assert!(re.is_match("GIT_CONFIG_GLOBAL"));
        assert!(re.is_match("GIT_CONFIG_KEY_0"));
        assert!(re.is_match("GIT_DIR"));
        assert!(re.is_match("SSH_ASKPASS"));
        assert!(!re.is_match("HTTP_PROXY"));
        assert!(!re.is_match("HTTPS_PROXY"));
        assert!(!re.is_match("ALL_PROXY"));
        assert!(!re.is_match("NO_PROXY"));
        assert!(!re.is_match("https_proxy"));
    }
}
