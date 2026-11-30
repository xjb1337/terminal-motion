use serde::Serialize;
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Serialize)]
pub struct ProjectResourcesResult {
    pub groups: Map<String, Value>,
    pub notices: Vec<String>,
}

fn join_rel(base: &str, child: &str) -> String {
    if base.is_empty() || base == "." {
        child.to_string()
    } else {
        format!("{base}\\{child}")
    }
}

fn relative_up_path(levels_up: usize) -> String {
    if levels_up == 0 {
        ".".to_string()
    } else {
        vec![".."; levels_up].join("\\")
    }
}

pub fn project_resources(cwd: &str, cli: &str) -> Result<ProjectResourcesResult, String> {
    let cwd_path = Path::new(cwd);
    let supported = matches!(
        cli,
        "pi" | "antigravity" | "claude" | "codex" | "gemini" | "opencode"
    );
    if !cwd_path.is_absolute() || !supported {
        return Err("请选择项目和 CLI。".to_string());
    }

    let mut skills: Vec<String> = Vec::new();
    let mut extras: Vec<String> = Vec::new();
    let mut mcp: Vec<String> = Vec::new();
    let mut notices: Vec<String> = Vec::new();

    let mut read_entries = |relative: &str| -> Vec<fs::DirEntry> {
        let full = cwd_path.join(relative);
        match fs::read_dir(&full) {
            Ok(iter) => iter.flatten().collect(),
            Err(err) => {
                if err.kind() != std::io::ErrorKind::NotFound {
                    notices.push(format!("{relative} 无法读取"));
                }
                Vec::new()
            }
        }
    };

    let mut roots = vec![".".to_string()];
    let mut current: PathBuf = cwd_path.to_path_buf();
    let mut parents: Vec<String> = Vec::new();
    let mut depth = 0usize;
    while !current.join(".git").exists() {
        let Some(parent) = current.parent() else {
            break;
        };
        if parent == current {
            break;
        }
        depth += 1;
        parents.push(relative_up_path(depth));
        current = parent.to_path_buf();
    }
    if current.join(".git").exists() {
        roots.extend(parents);
    }

    let agent_names: &[&str] = match cli {
        "antigravity" => &[".agents", ".agent", "_agents", "_agent"],
        _ => &[".agents"],
    };
    let agent_dirs: Vec<String> = roots
        .iter()
        .flat_map(|root| agent_names.iter().map(move |dir| join_rel(root, dir)))
        .collect();

    let mut skill_dirs: Vec<String> = agent_dirs
        .iter()
        .map(|dir| join_rel(dir, "skills"))
        .collect();
    let cli_skill_dir = match cli {
        "pi" => Some(".pi\\skills"),
        "claude" => Some(".claude\\skills"),
        "codex" => Some(".codex\\skills"),
        "gemini" => Some(".gemini\\skills"),
        "opencode" => Some(".opencode\\skills"),
        _ => None,
    };
    if let Some(dir) = cli_skill_dir {
        skill_dirs.insert(0, dir.to_string());
    }

    for folder in &skill_dirs {
        for entry in read_entries(folder) {
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel_file = join_rel(&join_rel(folder, &name), "SKILL.md");
            if cwd_path.join(&rel_file).is_file() && !skills.contains(&rel_file) {
                skills.push(rel_file);
            }
        }
    }

    match cli {
        "pi" => {
            for entry in read_entries(".pi\\extensions") {
                let name = entry.file_name().to_string_lossy().into_owned();
                let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
                let is_script = name.ends_with(".js")
                    || name.ends_with(".cjs")
                    || name.ends_with(".mjs")
                    || name.ends_with(".ts");
                if is_dir || is_script {
                    extras.push(format!(".pi/extensions/{name}"));
                }
            }
        }
        "claude" => {
            for candidate in ["CLAUDE.md", ".claude\\CLAUDE.md", ".claude\\settings.json"] {
                if cwd_path.join(candidate).is_file() {
                    extras.push(candidate.replace('\\', "/"));
                }
            }
            for entry in read_entries(".claude\\commands") {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.ends_with(".md") {
                    extras.push(format!(".claude/commands/{name}"));
                }
            }
        }
        "codex" => {
            for root in &roots {
                let agents_md = join_rel(root, "AGENTS.md");
                if cwd_path.join(&agents_md).is_file() {
                    let normalized = agents_md.replace('\\', "/");
                    if !extras.contains(&normalized) {
                        extras.push(normalized);
                    }
                }
            }
            if cwd_path.join(".codex\\config.toml").is_file() {
                extras.push(".codex/config.toml".to_string());
            }
        }
        "gemini" => {
            for candidate in ["GEMINI.md", ".gemini\\settings.json"] {
                if cwd_path.join(candidate).is_file() {
                    extras.push(candidate.replace('\\', "/"));
                }
            }
        }
        "opencode" => {
            for candidate in ["opencode.json", "AGENTS.md"] {
                if cwd_path.join(candidate).is_file() {
                    extras.push(candidate.to_string());
                }
            }
        }
        _ => {
            for dir in &agent_dirs {
                let folder = join_rel(dir, "plugins");
                for entry in read_entries(&folder) {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let plugin = join_rel(&folder, &name);
                    let manifests = [
                        "plugin.json",
                        ".antigravity-plugin\\plugin.json",
                        ".gemini-plugin\\plugin.json",
                    ];
                    if manifests
                        .iter()
                        .any(|m| cwd_path.join(&plugin).join(m).is_file())
                    {
                        extras.push(plugin);
                    }
                }
            }
        }
    }

    let configs: Vec<String> = match cli {
        "pi" => vec![".pi/mcp.json".to_string()],
        "claude" => vec![".mcp.json".to_string(), ".claude/settings.json".to_string()],
        "codex" => vec![".codex/mcp.json".to_string()],
        "gemini" => vec![".gemini/settings.json".to_string()],
        "opencode" => vec!["opencode.json".to_string()],
        _ => agent_dirs
            .iter()
            .map(|dir| join_rel(dir, "mcp_config.json"))
            .collect(),
    };

    for config in &configs {
        let filename = cwd_path.join(config);
        match fs::metadata(&filename) {
            Ok(meta) => {
                if meta.len() > 1024 * 1024 {
                    notices.push(format!("{config} 无法读取"));
                    continue;
                }
                match fs::read_to_string(&filename) {
                    Ok(raw) => {
                        let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
                        match serde_json::from_str::<Value>(cleaned) {
                            Ok(json) => {
                                let servers = json
                                    .get("mcpServers")
                                    .and_then(Value::as_object)
                                    .or_else(|| json.get("mcp").and_then(Value::as_object));
                                if let Some(servers) = servers {
                                    for name in servers.keys() {
                                        mcp.push(format!("{name} · {config}"));
                                    }
                                }
                            }
                            Err(_) => notices.push(format!("{config} 无法读取")),
                        }
                    }
                    Err(_) => notices.push(format!("{config} 无法读取")),
                }
            }
            Err(err) => {
                if err.kind() != std::io::ErrorKind::NotFound {
                    notices.push(format!("{config} 无法读取"));
                }
            }
        }
    }

    let extra_label = match cli {
        "pi" => "Extensions",
        "claude" => "Commands & Rules",
        "codex" | "gemini" => "Instructions & Config",
        "opencode" => "Config",
        _ => "Plugins",
    };

    let mut groups = Map::new();
    groups.insert("Skills".to_string(), Value::from(skills));
    groups.insert(extra_label.to_string(), Value::from(extras));
    groups.insert("MCP".to_string(), Value::from(mcp));

    Ok(ProjectResourcesResult { groups, notices })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovers_skills_plugins_and_mcp_in_nested_git_repo() {
        let root = std::env::temp_dir().join(format!("tm-res-{}", uuid::Uuid::new_v4()));
        let sub = root.join("packages").join("app");
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::create_dir_all(root.join(".agents").join("skills").join("demo")).unwrap();
        fs::write(
            root.join(".agents").join("skills").join("demo").join("SKILL.md"),
            "# Demo",
        )
        .unwrap();
        fs::create_dir_all(sub.join(".agent").join("plugins").join("plug-a")).unwrap();
        fs::write(
            sub.join(".agent").join("plugins").join("plug-a").join("plugin.json"),
            "{}",
        )
        .unwrap();
        fs::write(
            sub.join(".agent").join("mcp_config.json"),
            "\u{feff}{\"mcpServers\":{\"github\":{}}}",
        )
        .unwrap();

        let res = project_resources(sub.to_str().unwrap(), "antigravity").unwrap();
        let skills = res.groups.get("Skills").unwrap().as_array().unwrap();
        let plugins = res.groups.get("Plugins").unwrap().as_array().unwrap();
        let mcp = res.groups.get("MCP").unwrap().as_array().unwrap();
        assert_eq!(skills.len(), 1);
        assert_eq!(plugins.len(), 1);
        assert_eq!(mcp.len(), 1);
        assert!(res.notices.is_empty());

        let _ = fs::remove_dir_all(&root);
    }
}
