use base64::Engine;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::RwLock;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone)]
pub struct DetectedShell {
    pub id: String,
    pub label: String,
    pub short_label: String,
    pub executable: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellSummary {
    pub id: String,
    pub label: String,
    pub short_label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellsResponse {
    pub home_dir: String,
    pub shells: Vec<ShellSummary>,
}

#[derive(Default)]
pub struct EnvCache {
    env: RwLock<Option<HashMap<String, String>>>,
    shells: RwLock<Option<Vec<DetectedShell>>>,
}

pub fn home_dir() -> String {
    std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| "C:\\Users".to_string())
}

pub fn system_root() -> String {
    std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string())
}

pub fn system32_dir() -> PathBuf {
    PathBuf::from(system_root()).join("System32")
}

pub fn powershell_exe() -> String {
    system32_dir()
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
        .to_string_lossy()
        .into_owned()
}

pub fn cmd_exe() -> String {
    system32_dir()
        .join("cmd.exe")
        .to_string_lossy()
        .into_owned()
}

pub fn local_app_data() -> PathBuf {
    std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(home_dir()).join("AppData").join("Local"))
}

/// Windows PowerShell 5.1 ends a single-quoted string at these Unicode smart quotes as well as at
/// `'`, so every one of them has to be doubled to stay inside the literal.
fn is_ps_single_quote(c: char) -> bool {
    matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}')
}

pub fn quote_ps(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len() + 2);
    for c in value.chars() {
        escaped.push(c);
        if is_ps_single_quote(c) {
            escaped.push(c);
        }
    }
    format!("'{escaped}'")
}

/// `.cmd` / `.bat` files always run through cmd.exe, which re-parses arguments even when the caller
/// quoted them (PowerShell 5.1 only quotes arguments containing whitespace).
pub fn is_batch_file(path: &str) -> bool {
    let lower = path.trim().to_ascii_lowercase();
    lower.ends_with(".cmd") || lower.ends_with(".bat")
}

/// True when `arg` cannot change the meaning of a cmd.exe command line: no command separators,
/// redirections, escapes, variable expansion, quotes or control characters. The smart quotes are
/// rejected too because PowerShell reads them as string delimiters.
pub fn is_cmd_safe_arg(arg: &str) -> bool {
    !arg.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                '&' | '|'
                    | '<'
                    | '>'
                    | '^'
                    | '%'
                    | '!'
                    | '"'
                    | '\u{2018}'
                    | '\u{2019}'
                    | '\u{201A}'
                    | '\u{201B}'
                    | '\u{201C}'
                    | '\u{201D}'
                    | '\u{201E}'
            )
    })
}

pub fn encode_ps_command(script: &str) -> String {
    let utf16: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();
    base64::engine::general_purpose::STANDARD.encode(utf16)
}

pub fn is_file(path: &Path) -> bool {
    std::fs::metadata(path).map(|m| m.is_file()).unwrap_or(false)
}

pub fn is_directory(path: &str) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return false;
    }
    std::fs::metadata(trimmed)
        .map(|m| m.is_dir())
        .unwrap_or(false)
}

pub fn path_env_key(env: &HashMap<String, String>) -> String {
    env.keys()
        .find(|k| k.eq_ignore_ascii_case("path"))
        .cloned()
        .unwrap_or_else(|| "Path".to_string())
}

pub fn expand_env_vars(input: &str, env: &HashMap<String, String>) -> String {
    if !input.contains('%') {
        return input.to_string();
    }
    let lookup: HashMap<String, &str> = env
        .iter()
        .map(|(k, v)| (k.to_ascii_lowercase(), v.as_str()))
        .collect();

    let mut current = input.to_string();
    for _ in 0..2 {
        let mut out = String::with_capacity(current.len());
        let bytes = current.as_bytes();
        let mut i = 0;
        let mut changed = false;
        while i < bytes.len() {
            if bytes[i] == b'%' {
                if let Some(rel_end) = current[i + 1..].find('%') {
                    let name = &current[i + 1..i + 1 + rel_end];
                    if !name.is_empty() {
                        if let Some(val) = lookup.get(&name.to_ascii_lowercase()) {
                            out.push_str(val);
                            i += rel_end + 2;
                            changed = true;
                            continue;
                        }
                    }
                    out.push('%');
                    out.push_str(name);
                    out.push('%');
                    i += rel_end + 2;
                    continue;
                }
            }
            let ch = current[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        current = out;
        if !changed {
            break;
        }
    }
    current
}

#[cfg(windows)]
fn read_registry_paths(env: &HashMap<String, String>) -> Vec<String> {
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ};
    use winreg::RegKey;

    let mut dirs = Vec::new();
    let sources = [
        (
            HKEY_LOCAL_MACHINE,
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
        ),
        (HKEY_CURRENT_USER, "Environment"),
    ];

    for (root, subkey) in sources {
        if let Ok(key) = RegKey::predef(root).open_subkey_with_flags(subkey, KEY_READ) {
            if let Ok(raw) = key.get_value::<String, _>("Path") {
                for segment in raw.split([';', '\r', '\n']) {
                    let expanded = expand_env_vars(segment.trim(), env);
                    let trimmed = expanded.trim();
                    if !trimmed.is_empty() {
                        dirs.push(trimmed.to_string());
                    }
                }
            }
        }
    }
    dirs
}

#[cfg(not(windows))]
fn read_registry_paths(_env: &HashMap<String, String>) -> Vec<String> {
    Vec::new()
}

pub fn build_terminal_environment() -> HashMap<String, String> {
    let mut env: HashMap<String, String> = std::env::vars().collect();
    env.insert("TERM".to_string(), "xterm-256color".to_string());
    env.insert("COLORTERM".to_string(), "truecolor".to_string());

    let key = path_env_key(&env);
    let mut registered = read_registry_paths(&env);

    let agy_bin = local_app_data().join("agy").join("bin");
    if is_file(&agy_bin.join("agy.exe")) {
        registered.push(agy_bin.to_string_lossy().into_owned());
    }
    let user_local_bin = PathBuf::from(home_dir()).join(".local").join("bin");
    if user_local_bin.is_dir() {
        registered.push(user_local_bin.to_string_lossy().into_owned());
    }

    let inherited = env.get(&key).cloned().unwrap_or_default();
    let mut seen = HashSet::new();
    let mut merged = Vec::new();
    for entry in inherited
        .split(';')
        .map(str::trim)
        .chain(registered.iter().map(String::as_str))
    {
        if entry.is_empty() {
            continue;
        }
        let dedup_key = if cfg!(windows) {
            entry.to_ascii_lowercase()
        } else {
            entry.to_string()
        };
        if seen.insert(dedup_key) {
            merged.push(entry.to_string());
        }
    }
    env.insert(key, merged.join(";"));
    env
}

pub fn find_cli(name: &str, env: &HashMap<String, String>) -> Option<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let has_exec_ext =
        lower.ends_with(".exe") || lower.ends_with(".cmd") || lower.ends_with(".bat");
    let path_key = path_env_key(env);
    let path_val = env.get(&path_key)?;

    for dir in path_val.split(';') {
        let dir = dir.trim().trim_matches('"');
        if dir.is_empty() {
            continue;
        }
        let base = Path::new(dir);
        if has_exec_ext {
            let candidate = base.join(trimmed);
            if candidate.is_absolute() && is_file(&candidate) {
                return Some(candidate.to_string_lossy().into_owned());
            }
        } else {
            for ext in ["exe", "cmd", "bat"] {
                let candidate = base.join(format!("{trimmed}.{ext}"));
                if candidate.is_absolute() && is_file(&candidate) {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
    }
    None
}

pub async fn read_cli_version(
    file: &str,
    version_args: &[&str],
    env: &HashMap<String, String>,
) -> String {
    if file.is_empty() || version_args.is_empty() {
        return String::new();
    }

    let is_exe = file.to_ascii_lowercase().ends_with(".exe");
    let mut cmd = if is_exe {
        let mut c = Command::new(file);
        c.args(version_args);
        c
    } else {
        let quoted_args: Vec<String> = version_args.iter().map(|arg| quote_ps(arg)).collect();
        let script = format!("& {} {}", quote_ps(file), quoted_args.join(" "));
        let mut c = Command::new(powershell_exe());
        c.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            &encode_ps_command(&script),
        ]);
        c
    };

    cmd.env_clear().envs(env).kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let timeout_ms = if is_exe { 2200 } else { 2500 };
    let Ok(Ok(output)) = tokio::time::timeout(Duration::from_millis(timeout_ms), cmd.output()).await
    else {
        return String::new();
    };
    if !output.status.success() {
        return String::new();
    }

    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    combined
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(42).collect())
        .unwrap_or_default()
}

fn find_git_bash(env: &HashMap<String, String>) -> Option<String> {
    let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".to_string());
    let pf86 = std::env::var("ProgramFiles(x86)")
        .unwrap_or_else(|_| "C:\\Program Files (x86)".to_string());
    let candidates = [
        PathBuf::from(&pf).join("Git").join("bin").join("bash.exe"),
        PathBuf::from(&pf86).join("Git").join("bin").join("bash.exe"),
        local_app_data()
            .join("Programs")
            .join("Git")
            .join("bin")
            .join("bash.exe"),
    ];
    for candidate in candidates {
        if is_file(&candidate) {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    let from_path = find_cli("bash", env)?;
    let sys_lower = system32_dir().to_string_lossy().to_ascii_lowercase();
    if !from_path.to_ascii_lowercase().starts_with(&sys_lower) {
        return Some(from_path);
    }
    None
}

fn detect_shells_sync(env: &HashMap<String, String>) -> Vec<DetectedShell> {
    let pwsh_from_path = find_cli("pwsh", env);
    let default_pwsh = PathBuf::from(
        std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".to_string()),
    )
    .join("PowerShell")
    .join("7")
    .join("pwsh.exe");
    let pwsh_path = pwsh_from_path.or_else(|| {
        is_file(&default_pwsh).then(|| default_pwsh.to_string_lossy().into_owned())
    });

    let ps = powershell_exe();
    let cmd = cmd_exe();
    let git_bash = find_git_bash(env);

    let mut detected = Vec::new();
    if let Some(exe) = pwsh_path {
        detected.push(DetectedShell {
            id: "pwsh".to_string(),
            label: "PowerShell 7".to_string(),
            short_label: "pwsh".to_string(),
            executable: exe,
            args: vec!["-NoLogo".to_string(), "-NoProfile".to_string()],
        });
    }
    if is_file(Path::new(&ps)) {
        detected.push(DetectedShell {
            id: "powershell".to_string(),
            label: "PowerShell".to_string(),
            short_label: "PS".to_string(),
            executable: ps,
            args: vec!["-NoLogo".to_string(), "-NoProfile".to_string()],
        });
    }
    if is_file(Path::new(&cmd)) {
        detected.push(DetectedShell {
            id: "cmd".to_string(),
            label: "Command Prompt".to_string(),
            short_label: "CMD".to_string(),
            executable: cmd,
            args: Vec::new(),
        });
    }
    if let Some(exe) = git_bash {
        detected.push(DetectedShell {
            id: "gitbash".to_string(),
            label: "Git Bash".to_string(),
            short_label: "Bash".to_string(),
            executable: exe,
            args: vec!["--login".to_string(), "-i".to_string()],
        });
    }
    detected
}

impl EnvCache {
    pub async fn terminal_environment(&self, refresh: bool) -> HashMap<String, String> {
        if !refresh {
            if let Some(cached) = self.env.read().await.clone() {
                return cached;
            }
        }
        let fresh = tokio::task::spawn_blocking(build_terminal_environment)
            .await
            .unwrap_or_else(|_| build_terminal_environment());
        *self.env.write().await = Some(fresh.clone());
        fresh
    }

    pub async fn detect_shells(&self, refresh: bool) -> Vec<DetectedShell> {
        if !refresh {
            if let Some(cached) = self.shells.read().await.clone() {
                return cached;
            }
        }
        let env = self.terminal_environment(refresh).await;
        let fresh = tokio::task::spawn_blocking(move || detect_shells_sync(&env))
            .await
            .unwrap_or_default();
        *self.shells.write().await = Some(fresh.clone());
        fresh
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_cmd_metacharacters() {
        assert!(is_batch_file(r"C:\npm\pi.CMD"));
        assert!(is_batch_file("tool.bat"));
        assert!(!is_batch_file("tool.exe"));
        assert!(is_cmd_safe_arg(r"C:\Program Files (x86)\a b\file.rs:12:3"));
        assert!(is_cmd_safe_arg("01a22a86-b1f9-76b1-bd99-ab818d4f5a14"));
        for bad in [
            "a&calc", "a|b", "a>b", "a<b", "a^b", "%PATH%", "!x!", "a\"b", "a\nb", "a\u{2019}b",
            "a\u{2018}b", "a\u{201C}b",
        ] {
            assert!(!is_cmd_safe_arg(bad), "{bad:?} should be rejected");
        }
    }

    #[test]
    fn quote_ps_doubles_ascii_and_smart_single_quotes() {
        assert_eq!(quote_ps("it's"), "'it''s'");
        assert_eq!(quote_ps("a\u{2019}; calc; #"), "'a\u{2019}\u{2019}; calc; #'");
        for q in ['\u{2018}', '\u{201A}', '\u{201B}'] {
            let quoted = quote_ps(&format!("x{q}y"));
            assert_eq!(quoted, format!("'x{q}{q}y'"));
        }
        assert_eq!(quote_ps("plain path"), "'plain path'");
    }

    #[test]
    fn find_cli_respects_path_and_extension_order() {
        let dir = std::env::temp_dir().join(format!("tm-env-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cmd_file = dir.join("mytool.cmd");
        let exe_file = dir.join("mytool.exe");
        std::fs::write(&cmd_file, "@echo off").unwrap();

        let mut env = HashMap::new();
        env.insert("Path".to_string(), dir.to_string_lossy().into_owned());
        assert_eq!(
            find_cli("mytool", &env).as_deref(),
            Some(cmd_file.to_string_lossy().as_ref())
        );

        std::fs::write(&exe_file, "stub").unwrap();
        assert_eq!(
            find_cli("mytool", &env).as_deref(),
            Some(exe_file.to_string_lossy().as_ref())
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn expands_registry_env_vars_case_insensitively() {
        let mut env = HashMap::new();
        env.insert("APPDATA".to_string(), r"C:\Users\dev\AppData\Roaming".to_string());
        env.insert("SystemRoot".to_string(), r"C:\Windows".to_string());
        assert_eq!(
            expand_env_vars(r"%appdata%\npm", &env),
            r"C:\Users\dev\AppData\Roaming\npm"
        );
        assert_eq!(
            expand_env_vars(r"%SystemRoot%\System32;%UNKNOWN%\bin", &env),
            r"C:\Windows\System32;%UNKNOWN%\bin"
        );
    }
}
