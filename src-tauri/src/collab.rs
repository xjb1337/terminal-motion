//! Multi-CLI collaboration engine (Leader + Workers, stage-gated orchestration).
//!
//! Coordinates a Leader CLI and multiple Worker CLIs on a single task:
//! - Persists tasks under `%LOCALAPPDATA%\TerminalMotion\collab\tasks\`.
//! - Writes launch prompts under `%LOCALAPPDATA%\TerminalMotion\collab\prompts\<task-id>\`.
//! - Places active collaboration exchange files (`plan.json`, `reports/`, `summary.md`) under
//!   `<project>\.terminal-motion\collab\<task-id>\` and excludes them via `.git/info/exclude`.
//! - Manages optional per-worker Git worktrees, diff inspection, auto-snapshot, squash merges,
//!   conflict detection, and worktree cleanup.

use crate::cli_catalog::find_cli_def;
use crate::env::{home_dir, is_directory};
use crate::workspace::run_git;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_DIFF_BYTES: usize = 180_000;
const MAX_REPORT_BYTES: usize = 120_000;
const WORKTREE_EXCLUDES: &[&str] = &[".terminal-motion/", ".terminal-motion-report.md"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabMember {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub role: String,
    pub cli_id: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
    #[serde(default = "default_write_access")]
    pub access: String, // "write" | "readonly"
    #[serde(default = "default_pending_status")]
    pub status: String, // "pending" | "running" | "ready" | "rework" | "merged" | "conflict" | "error"
    #[serde(default)]
    pub subtask_title: String,
    #[serde(default)]
    pub subtask_prompt: String,
    #[serde(default)]
    pub file_scope: Vec<String>,
    #[serde(default)]
    pub acceptance: Vec<String>,
    #[serde(default)]
    pub worktree_path: String,
    #[serde(default)]
    pub branch_name: String,
    #[serde(default)]
    pub report_path: String,
    #[serde(default)]
    pub report_content: String,
    #[serde(default)]
    pub report_updated_ms: i64,
    #[serde(default)]
    pub rework_count: u32,
    #[serde(default)]
    pub last_rework_ms: i64,
    #[serde(default)]
    pub merged: bool,
    #[serde(default)]
    pub merge_error: String,
    #[serde(default)]
    pub conflict_files: Vec<String>,
}

fn default_write_access() -> String {
    "write".to_string()
}

fn default_pending_status() -> String {
    "pending".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabTask {
    pub id: String,
    pub title: String,
    pub goal: String,
    pub project_cwd: String,
    pub is_git_repo: bool,
    #[serde(default)]
    pub base_branch: String,
    #[serde(default)]
    pub base_commit: String,
    pub isolation_mode: String, // "worktree" | "shared"
    pub stage: String,          // "planning" | "plan_review" | "executing" | "review" | "integrating" | "completed"
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub collab_dir: String,
    pub plan_path: String,
    #[serde(default)]
    pub plan_summary: String,
    pub leader: CollabMember,
    pub workers: Vec<CollabMember>,
    #[serde(default)]
    pub integration_summary: String,
    #[serde(default)]
    pub worktrees_cleaned: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMemberInput {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub role: String,
    pub cli_id: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
    #[serde(default = "default_write_access")]
    pub access: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskRequest {
    pub title: String,
    pub goal: String,
    pub project_cwd: String,
    #[serde(default = "default_isolation")]
    pub isolation_mode: String,
    pub leader: CreateMemberInput,
    pub workers: Vec<CreateMemberInput>,
}

fn default_isolation() -> String {
    "worktree".to_string()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePlanMemberInput {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub role: String,
    pub cli_id: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
    #[serde(default = "default_write_access")]
    pub access: String,
    #[serde(default)]
    pub subtask_title: String,
    #[serde(default)]
    pub subtask_prompt: String,
    #[serde(default)]
    pub file_scope: Vec<String>,
    #[serde(default)]
    pub acceptance: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePlanRequest {
    pub task_id: String,
    #[serde(default)]
    pub isolation_mode: String,
    #[serde(default)]
    pub plan_summary: String,
    pub workers: Vec<UpdatePlanMemberInput>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberLaunchSpec {
    pub member_id: String,
    pub cli_id: String,
    pub model: String,
    pub effort: String,
    pub cwd: String,
    pub prompt_path: String,
    pub title: String,
    pub branch_name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTaskResponse {
    pub task: CollabTask,
    pub leader_launch: MemberLaunchSpec,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchResponse {
    pub task: CollabTask,
    pub launches: Vec<MemberLaunchSpec>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffFileStat {
    pub status: String,
    pub path: String,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerDiffResponse {
    pub member_id: String,
    pub has_changes: bool,
    pub dirty: bool,
    pub commit_count: u32,
    pub files: Vec<DiffFileStat>,
    pub stat: String,
    pub diff: String,
    pub truncated: bool,
    pub report_content: String,
    pub worktree_path: String,
    pub branch_name: String,
    pub is_worktree: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReworkPromptResponse {
    pub task: CollabTask,
    pub prompt_path: String,
    pub inline_prompt: String,
    pub launch: MemberLaunchSpec,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeWorkerResponse {
    pub ok: bool,
    pub empty: bool,
    pub conflicted: bool,
    pub conflict_files: Vec<String>,
    pub message: String,
    pub task: CollabTask,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegratePromptResponse {
    pub task: CollabTask,
    pub prompt_path: String,
    pub inline_prompt: String,
    pub launch: MemberLaunchSpec,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ParsedPlanFile {
    #[serde(default)]
    summary: String,
    #[serde(default)]
    subtasks: Vec<ParsedSubtask>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ParsedSubtask {
    #[serde(default, alias = "worker_id", alias = "id")]
    worker_id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    role: String,
    #[serde(default)]
    access: String,
    #[serde(default)]
    files: Vec<String>,
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    acceptance: Vec<String>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn file_modified_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn app_data_root() -> PathBuf {
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let trimmed = local.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("TerminalMotion");
        }
    }
    PathBuf::from(home_dir()).join(".terminal-motion")
}

pub fn collab_root() -> PathBuf {
    app_data_root().join("collab")
}

fn tasks_dir() -> PathBuf {
    collab_root().join("tasks")
}

fn prompts_dir(task_id: &str) -> PathBuf {
    collab_root().join("prompts").join(task_id)
}

fn worktrees_root(task_id: &str) -> PathBuf {
    app_data_root().join("worktrees").join(task_id)
}

fn valid_id_segment(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn normalize_access(raw: &str) -> String {
    if raw.trim().eq_ignore_ascii_case("readonly") || raw.trim().eq_ignore_ascii_case("read-only") {
        "readonly".to_string()
    } else {
        "write".to_string()
    }
}

fn validate_cli_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if find_cli_def(&trimmed).is_none() {
        return Err(format!("不支持的 CLI：{raw}"));
    }
    Ok(trimmed)
}

fn task_file_path(task_id: &str) -> Result<PathBuf, String> {
    if !valid_id_segment(task_id) {
        return Err("协同任务 ID 无效。".to_string());
    }
    Ok(tasks_dir().join(format!("{task_id}.json")))
}

/// Serialises task persistence so concurrent commands never share one `.json.tmp` file.
static TASK_SAVE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn save_task(task: &CollabTask) -> Result<(), String> {
    let _guard = TASK_SAVE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = tasks_dir();
    fs::create_dir_all(&dir).map_err(|_| "无法创建协同任务存储目录。".to_string())?;
    let path = task_file_path(&task.id)?;
    let tmp = dir.join(format!("{}.json.tmp", task.id));
    let body = serde_json::to_string_pretty(task).map_err(|_| "无法序列化协同任务。".to_string())?;
    fs::write(&tmp, body).map_err(|_| "无法写入协同任务文件。".to_string())?;
    // The rename replaces the previous file in one step; deleting it first would leave a window
    // in which a crash loses the task record entirely.
    fs::rename(&tmp, &path).map_err(|_| "无法保存协同任务文件。".to_string())
}

pub fn load_task(task_id: &str) -> Result<CollabTask, String> {
    let path = task_file_path(task_id)?;
    let raw = fs::read_to_string(&path).map_err(|_| "找不到指定的协同任务。".to_string())?;
    serde_json::from_str(&raw).map_err(|_| "协同任务文件格式损坏。".to_string())
}

pub fn list_tasks() -> Vec<CollabTask> {
    let dir = tasks_dir();
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut tasks = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(task) = serde_json::from_str::<CollabTask>(&raw) {
                tasks.push(task);
            }
        }
    }
    tasks.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
    tasks
}

/// Accepts only Markdown files inside the collaboration prompts directory so the renderer cannot
/// coerce a CLI into reading an arbitrary file on disk.
pub fn validate_collab_prompt_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let root = fs::canonicalize(collab_root().join("prompts")).ok()?;
    let path = fs::canonicalize(trimmed).ok()?;
    let is_md = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("md"));
    (path.starts_with(&root) && is_md && path.is_file()).then(|| trimmed.to_string())
}

/// Builds single-line, cmd.exe-safe launch arguments that instruct `target` CLI to read and follow
/// the collaboration prompt file at `path`.
pub fn collab_launch_args(target: &str, path: &str) -> Vec<String> {
    let read_prompt = format!(
        "请先阅读 {path} 中的多 CLI 协同任务指令，严格按其中要求开展工作并将结果写入指定文件。"
    );
    match target {
        "pi" => vec![
            format!("@{path}"),
            "上面附带的是多 CLI 协同任务指令。请严格按其中要求开展工作并将结果写入指定文件。"
                .to_string(),
        ],
        "antigravity" | "gemini" => vec!["--prompt-interactive".to_string(), read_prompt],
        "opencode" => vec!["--prompt".to_string(), read_prompt],
        _ => vec![read_prompt],
    }
}

pub async fn ensure_git_exclude(
    git_exe: Option<&str>,
    repo_cwd: &Path,
    env: Option<&HashMap<String, String>>,
) -> Result<(), String> {
    let common_raw = run_git(
        git_exe,
        repo_cwd,
        &["rev-parse", "--git-common-dir"],
        false,
        env,
    )
    .await?;
    let common_path = {
        let p = PathBuf::from(common_raw.trim());
        if p.is_absolute() {
            p
        } else {
            repo_cwd.join(p)
        }
    };
    let info_dir = common_path.join("info");
    fs::create_dir_all(&info_dir).map_err(|_| "无法访问 .git/info 目录。".to_string())?;
    let exclude_path = info_dir.join("exclude");
    let existing = fs::read_to_string(&exclude_path).unwrap_or_default();
    let lines: HashSet<String> = existing.lines().map(|l| l.trim().to_string()).collect();

    let mut to_append = Vec::new();
    for pattern in WORKTREE_EXCLUDES {
        if !lines.contains(*pattern) {
            to_append.push(*pattern);
        }
    }
    if to_append.is_empty() {
        return Ok(());
    }

    let mut next = existing;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    if !next.contains("# Terminal Motion collaboration") {
        next.push_str("# Terminal Motion collaboration\n");
    }
    for pattern in to_append {
        next.push_str(pattern);
        next.push('\n');
    }
    fs::write(&exclude_path, next).map_err(|_| "无法更新 .git/info/exclude。".to_string())
}

fn write_prompt_file(task_id: &str, name: &str, content: &str) -> Result<String, String> {
    let dir = prompts_dir(task_id);
    fs::create_dir_all(&dir).map_err(|_| "无法创建协同提示词目录。".to_string())?;
    let path = dir.join(name);
    fs::write(&path, content).map_err(|_| "无法写入协同提示词文件。".to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

fn build_leader_plan_prompt(task: &CollabTask) -> String {
    let mut roster = String::new();
    for w in &task.workers {
        let cli_name = find_cli_def(&w.cli_id).map(|c| c.name).unwrap_or(&w.cli_id);
        let access_label = if w.access == "readonly" {
            "readonly（只读调研/评审，不建 worktree）"
        } else {
            "write（可修改代码）"
        };
        roster.push_str(&format!(
            "- `{}` | 角色：{} | CLI：{} | 权限：{}\n",
            w.id,
            w.name,
            cli_name,
            access_label
        ));
        if !w.role.trim().is_empty() {
            roster.push_str(&format!("  职责说明：{}\n", w.role.trim()));
        }
    }

    let rel_plan = format!(".terminal-motion/collab/{}/plan.json", task.id);
    let isolation_desc = if task.isolation_mode == "worktree" && task.is_git_repo {
        "Git Worktree 隔离（每个可写 Worker 在独立 worktree 分支开发，尽量保持各 Worker 改动文件边界清晰以减少合并冲突）"
    } else {
        "共享工作目录（所有 Worker 在同一目录并行，必须严格划分互不重叠的文件路径边界！）"
    };

    format!(
        "# 多 CLI 协同任务 — Leader 规划阶段\n\n\
        ## 任务信息\n\
        - 任务名称：{}\n\
        - 项目目录：{}\n\
        - 隔离策略：{}\n\n\
        ## 总任务目标\n\
        {}\n\n\
        ## 可用 Worker 阵容\n\
        {}\n\
        ## 你的职责（仅规划，暂不直接大改代码）\n\
        1. 快速浏览项目结构与关键代码，弄清现状、约束与改动范围。\n\
        2. 将总任务拆解为清晰、可并行执行、边界明确的子任务，分配给上述 Worker。\n\
        3. **必须将结构化计划写入** `{}`（UTF-8 纯 JSON，不要省略字段）：\n\n\
        ```json\n\
        {{\n\
          \"summary\": \"整体技术方案与分工思路（简明扼要）\",\n\
          \"subtasks\": [\n\
            {{\n\
              \"workerId\": \"worker-1\",\n\
              \"title\": \"子任务简短标题\",\n\
              \"access\": \"write\",\n\
              \"files\": [\"建议负责的相对路径或目录\"],\n\
              \"prompt\": \"给该 Worker 的完整执行指令：背景、需要实现的内容、接口约定、边界约束与自测要求\",\n\
              \"acceptance\": [\"验收标准 1\", \"验收标准 2\"]\n\
            }}\n\
          ]\n\
        }}\n\
        ```\n\n\
        4. 写完 `{}` 后，在终端中用几句话向用户汇报计划要点，等待用户确认派发 Workers。\n",
        task.title,
        task.project_cwd,
        isolation_desc,
        task.goal,
        roster,
        rel_plan,
        rel_plan,
    )
}

fn build_worker_prompt(task: &CollabTask, worker: &CollabMember, uses_worktree: bool) -> String {
    let report_target = if uses_worktree {
        ".terminal-motion-report.md".to_string()
    } else {
        format!(".terminal-motion/collab/{}/reports/{}.md", task.id, worker.id)
    };
    let files_block = if worker.file_scope.is_empty() {
        "- （未限定固定路径，请聚焦本子任务相关文件，避免修改其他 Worker 的模块）".to_string()
    } else {
        worker
            .file_scope
            .iter()
            .map(|f| format!("- `{f}`"))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let acceptance_block = if worker.acceptance.is_empty() {
        "- 按子任务要求完成并做好基础验证".to_string()
    } else {
        worker
            .acceptance
            .iter()
            .map(|a| format!("- {a}"))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let mode_rule = if worker.access == "readonly" {
        "**只读角色**：请不要修改项目源码，专注调研、审查或给出结构化建议。"
    } else if uses_worktree {
        "**独立 Worktree 分支**：你可以安全修改代码并运行测试，完成后可直接提交或保留改动，Terminal Motion 会自动汇总你的 diff。"
    } else {
        "**共享工作目录**：其他 Worker 可能同时工作，请严格只修改你负责的文件边界，切勿回滚他人改动。"
    };

    let mut peers = String::new();
    for other in &task.workers {
        if other.id == worker.id {
            continue;
        }
        peers.push_str(&format!(
            "- {}（{}）：{}\n",
            other.name,
            other.id,
            if other.subtask_title.is_empty() {
                &other.role
            } else {
                &other.subtask_title
            }
        ));
    }
    if peers.is_empty() {
        peers.push_str("- （无其他并行 Worker）\n");
    }

    format!(
        "# 多 CLI 协同子任务 — {}（{}）\n\n\
        ## 总任务背景\n\
        - 总任务：{}\n\
        - 整体目标：{}\n\
        - 总体方案：{}\n\n\
        ## 你的子任务：{}\n\
        {}\n\n\
        ## 负责文件范围\n\
        {}\n\n\
        ## 验收标准\n\
        {}\n\n\
        ## 其他协同成员（供接口对齐参考）\n\
        {}\n\
        ## 协作规范与交付要求\n\
        1. {}\n\
        2. 完成后，**必须将你的交付报告写入** `{}`（Markdown 格式），内容包含：\n\
           - 完成概要\n\
           - 修改/涉及的文件清单（或审查发现/建议）\n\
           - 自测与验证结果\n\
           - 遗留风险或需要 Leader 关注的事项\n\
        3. 写完报告后在终端简短告知已完成即可。\n",
        worker.name,
        worker.id,
        task.title,
        task.goal,
        if task.plan_summary.is_empty() {
            "见子任务说明"
        } else {
            &task.plan_summary
        },
        if worker.subtask_title.is_empty() {
            &worker.name
        } else {
            &worker.subtask_title
        },
        if worker.subtask_prompt.is_empty() {
            &task.goal
        } else {
            &worker.subtask_prompt
        },
        files_block,
        acceptance_block,
        peers,
        mode_rule,
        report_target,
    )
}

fn build_rework_prompt(task: &CollabTask, worker: &CollabMember, feedback: &str) -> (String, String) {
    let uses_worktree = !worker.worktree_path.is_empty();
    let report_target = if uses_worktree {
        ".terminal-motion-report.md".to_string()
    } else {
        format!(".terminal-motion/collab/{}/reports/{}.md", task.id, worker.id)
    };
    let file_body = format!(
        "# 返工修改要求（第 {} 轮）— {}\n\n\
        ## 评审反馈与修改要求\n\
        {}\n\n\
        ## 交付要求\n\
        请根据上述反馈完成修改与验证，并**更新交付报告** `{}`（保留完整最新结论）。\n",
        worker.rework_count, worker.name, feedback, report_target
    );
    let inline = format!(
        "【返工修改要求 #{}】{} 完成后请更新交付报告 {}。",
        worker.rework_count,
        feedback.replace(['\r', '\n'], " ").trim(),
        report_target
    );
    (file_body, inline)
}

fn build_integrate_prompt(task: &CollabTask, extra_note: &str) -> (String, String) {
    let mut section = String::new();
    let mut conflicts = Vec::new();
    for w in &task.workers {
        let status_zh = match w.status.as_str() {
            "merged" => "已合并到主分支",
            "conflict" => "合并存在冲突",
            "ready" => "已完成待合并/已提交报告",
            "rework" => "返工中",
            "running" => "执行中",
            _ => &w.status,
        };
        section.push_str(&format!(
            "### {}（`{}` · {}）\n- 子任务：{}\n- 权限：{}\n",
            w.name, w.id, status_zh, w.subtask_title, w.access
        ));
        if !w.branch_name.is_empty() {
            section.push_str(&format!("- 分支：`{}`\n", w.branch_name));
        }
        if !w.conflict_files.is_empty() {
            conflicts.extend(w.conflict_files.iter().cloned());
            section.push_str(&format!("- **冲突文件**：{}\n", w.conflict_files.join(", ")));
        }
        if !w.report_content.trim().is_empty() {
            let excerpt: String = w.report_content.chars().take(6000).collect();
            section.push_str("\n#### 交付报告\n\n");
            section.push_str(&excerpt);
            section.push_str("\n\n");
        } else {
            section.push_str("\n（尚未检测到报告文件，可结合当前仓库改动核对）\n\n");
        }
    }

    let rel_summary = format!(".terminal-motion/collab/{}/summary.md", task.id);
    let conflict_inst = if conflicts.is_empty() {
        String::new()
    } else {
        format!(
            "\n## 优先处理：Git 合并冲突\n当前主仓库存在未解决的合并冲突文件：{}\n\
            请先查看冲突标记并结合各方子任务目标妥善解决冲突，执行 `git add` 与 `git commit` 完成合并。\n",
            conflicts.join("、")
        )
    };
    let extra_block = if extra_note.trim().is_empty() {
        String::new()
    } else {
        format!("\n## 用户补充说明\n{}\n", extra_note.trim())
    };

    let file_body = format!(
        "# 多 CLI 协同任务 — Leader 汇总验收阶段\n\n\
        ## 任务名称\n{}\n\n\
        ## 总任务目标\n{}\n\
        {}\n\
        ## 各 Worker 产出与状态\n\n\
        {}\n\
        {}\n\
        ## 你的职责\n\
        1. 若存在合并冲突，先解决冲突并完成提交。\n\
        2. 核对各 Worker 的代码改动、接口一致性与报告结论，运行项目检查/测试验证整体无回归。\n\
        3. **将最终汇总验收报告写入** `{}`（Markdown），包括：整体交付内容、测试结果、遗留项。\n\
        4. 在终端简明汇报验收结论。\n",
        task.title, task.goal, conflict_inst, section, extra_block, rel_summary
    );

    let inline = if conflicts.is_empty() {
        format!(
            "各 Worker 已完成阶段任务，汇总材料已写入 {}。请阅读并核对整体代码改动、运行测试验证，并将最终验收总结写入 {}。",
            prompts_dir(&task.id).join("leader-integrate.md").to_string_lossy(),
            rel_summary
        )
    } else {
        format!(
            "合并 Worker 分支时出现冲突（{}），详情见 {}。请协助解决冲突、完成提交并做整体验收，最后将总结写入 {}。",
            conflicts.join(", "),
            prompts_dir(&task.id).join("leader-integrate.md").to_string_lossy(),
            rel_summary
        )
    };

    (file_body, inline)
}

fn strip_json_fence(raw: &str) -> &str {
    let trimmed = raw.trim().trim_start_matches('\u{feff}').trim();
    if let Some(after_open) = trimmed.strip_prefix("```") {
        let after_lang = match after_open.find('\n') {
            Some(idx) => &after_open[idx + 1..],
            None => after_open,
        };
        if let Some(end_idx) = after_lang.rfind("```") {
            return after_lang[..end_idx].trim();
        }
    }
    trimmed
}

fn parse_plan_json(raw: &str) -> Result<ParsedPlanFile, String> {
    let cleaned = strip_json_fence(raw);
    if let Ok(parsed) = serde_json::from_str::<ParsedPlanFile>(cleaned) {
        return Ok(parsed);
    }
    // Fallback: extract outermost `{ ... }` if the CLI added prose before/after JSON.
    if let (Some(start), Some(end)) = (cleaned.find('{'), cleaned.rfind('}')) {
        if end > start {
            if let Ok(parsed) = serde_json::from_str::<ParsedPlanFile>(&cleaned[start..=end]) {
                return Ok(parsed);
            }
        }
    }
    Err("plan.json 格式无法解析，请确认其为有效 JSON。".to_string())
}

fn apply_parsed_plan(task: &mut CollabTask, parsed: ParsedPlanFile) {
    if !parsed.summary.trim().is_empty() {
        task.plan_summary = parsed.summary.trim().to_string();
    }
    if parsed.subtasks.is_empty() {
        return;
    }

    let mut used_indices: HashSet<usize> = HashSet::new();
    let default_cli = task
        .workers
        .first()
        .map(|w| w.cli_id.clone())
        .unwrap_or_else(|| task.leader.cli_id.clone());

    for sub in parsed.subtasks {
        let matched_idx = if !sub.worker_id.trim().is_empty() {
            task.workers
                .iter()
                .position(|w| w.id.eq_ignore_ascii_case(sub.worker_id.trim()))
        } else {
            None
        }
        .or_else(|| {
            (0..task.workers.len()).find(|idx| !used_indices.contains(idx))
        });

        if let Some(idx) = matched_idx {
            used_indices.insert(idx);
            let w = &mut task.workers[idx];
            if !sub.title.trim().is_empty() {
                w.subtask_title = sub.title.trim().to_string();
            }
            if !sub.role.trim().is_empty() && w.role.is_empty() {
                w.role = sub.role.trim().to_string();
            }
            if !sub.access.trim().is_empty() {
                w.access = normalize_access(&sub.access);
            }
            if !sub.files.is_empty() {
                w.file_scope = sub
                    .files
                    .into_iter()
                    .map(|f| f.trim().to_string())
                    .filter(|f| !f.is_empty())
                    .collect();
            }
            if !sub.prompt.trim().is_empty() {
                w.subtask_prompt = sub.prompt.trim().to_string();
            }
            if !sub.acceptance.is_empty() {
                w.acceptance = sub
                    .acceptance
                    .into_iter()
                    .map(|a| a.trim().to_string())
                    .filter(|a| !a.is_empty())
                    .collect();
            }
        } else {
            let next_num = task.workers.len() + 1;
            let new_id = if valid_id_segment(sub.worker_id.trim()) {
                sub.worker_id.trim().to_string()
            } else {
                format!("worker-{next_num}")
            };
            task.workers.push(CollabMember {
                id: new_id,
                name: if sub.title.trim().is_empty() {
                    format!("Worker {next_num}")
                } else {
                    sub.title.trim().to_string()
                },
                role: sub.role.trim().to_string(),
                cli_id: default_cli.clone(),
                model: String::new(),
                effort: String::new(),
                access: normalize_access(&sub.access),
                status: "pending".to_string(),
                subtask_title: sub.title.trim().to_string(),
                subtask_prompt: sub.prompt.trim().to_string(),
                file_scope: sub.files,
                acceptance: sub.acceptance,
                worktree_path: String::new(),
                branch_name: String::new(),
                report_path: String::new(),
                report_content: String::new(),
                report_updated_ms: 0,
                rework_count: 0,
                last_rework_ms: 0,
                merged: false,
                merge_error: String::new(),
                conflict_files: Vec::new(),
            });
            used_indices.insert(task.workers.len() - 1);
        }
    }
}

pub async fn create_task(
    git_exe: Option<&str>,
    req: CreateTaskRequest,
    env: Option<&HashMap<String, String>>,
) -> Result<CreateTaskResponse, String> {
    let title = req.title.trim().to_string();
    let goal = req.goal.trim().to_string();
    if title.is_empty() {
        return Err("请填写协同任务标题。".to_string());
    }
    if goal.is_empty() {
        return Err("请填写总任务目标描述。".to_string());
    }
    let cwd = req.project_cwd.trim().to_string();
    if cwd.is_empty() || !is_directory(&cwd) {
        return Err("请选择有效的项目目录。".to_string());
    }
    if req.workers.is_empty() {
        return Err("请至少配置 1 个 Worker 成员。".to_string());
    }
    if req.workers.len() > 8 {
        return Err("单个协同任务最多配置 8 个 Worker。".to_string());
    }

    let leader_cli = validate_cli_id(&req.leader.cli_id)?;
    let cwd_path = Path::new(&cwd);

    let is_git_repo = run_git(
        git_exe,
        cwd_path,
        &["rev-parse", "--is-inside-work-tree"],
        false,
        env,
    )
    .await
    .map(|v| v.trim().eq_ignore_ascii_case("true"))
    .unwrap_or(false);

    let (base_branch, base_commit) = if is_git_repo {
        let _ = ensure_git_exclude(git_exe, cwd_path, env).await;
        let branch = run_git(git_exe, cwd_path, &["branch", "--show-current"], false, env)
            .await
            .unwrap_or_default();
        let commit = run_git(git_exe, cwd_path, &["rev-parse", "HEAD"], false, env)
            .await
            .unwrap_or_default();
        (branch, commit)
    } else {
        (String::new(), String::new())
    };

    let isolation_mode = if req.isolation_mode == "worktree" && is_git_repo && !base_commit.is_empty() {
        "worktree".to_string()
    } else {
        "shared".to_string()
    };

    let short_uid = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let task_id = format!("task-{short_uid}");
    let collab_dir = cwd_path.join(".terminal-motion").join("collab").join(&task_id);
    let reports_dir = collab_dir.join("reports");
    fs::create_dir_all(&reports_dir).map_err(|_| "无法创建项目协作目录。".to_string())?;

    let plan_path = collab_dir.join("plan.json");
    let now = now_ms();

    let leader = CollabMember {
        id: "leader".to_string(),
        name: if req.leader.name.trim().is_empty() {
            "主控规划".to_string()
        } else {
            req.leader.name.trim().to_string()
        },
        role: if req.leader.role.trim().is_empty() {
            "任务拆解、接口协调与最终验收".to_string()
        } else {
            req.leader.role.trim().to_string()
        },
        cli_id: leader_cli,
        model: req.leader.model.trim().to_string(),
        effort: req.leader.effort.trim().to_string(),
        access: "write".to_string(),
        status: "running".to_string(),
        subtask_title: "规划与拆解".to_string(),
        subtask_prompt: String::new(),
        file_scope: Vec::new(),
        acceptance: Vec::new(),
        worktree_path: String::new(),
        branch_name: base_branch.clone(),
        report_path: plan_path.to_string_lossy().into_owned(),
        report_content: String::new(),
        report_updated_ms: 0,
        rework_count: 0,
        last_rework_ms: 0,
        merged: false,
        merge_error: String::new(),
        conflict_files: Vec::new(),
    };

    let mut workers = Vec::with_capacity(req.workers.len());
    for (idx, item) in req.workers.into_iter().enumerate() {
        let cli_id = validate_cli_id(&item.cli_id)?;
        let id = if valid_id_segment(item.id.trim()) && item.id.trim() != "leader" {
            item.id.trim().to_string()
        } else {
            format!("worker-{}", idx + 1)
        };
        let report_path = reports_dir.join(format!("{id}.md"));
        workers.push(CollabMember {
            id,
            name: if item.name.trim().is_empty() {
                format!("Worker {}", idx + 1)
            } else {
                item.name.trim().to_string()
            },
            role: item.role.trim().to_string(),
            cli_id,
            model: item.model.trim().to_string(),
            effort: item.effort.trim().to_string(),
            access: normalize_access(&item.access),
            status: "pending".to_string(),
            subtask_title: String::new(),
            subtask_prompt: String::new(),
            file_scope: Vec::new(),
            acceptance: Vec::new(),
            worktree_path: String::new(),
            branch_name: String::new(),
            report_path: report_path.to_string_lossy().into_owned(),
            report_content: String::new(),
            report_updated_ms: 0,
            rework_count: 0,
            last_rework_ms: 0,
            merged: false,
            merge_error: String::new(),
            conflict_files: Vec::new(),
        });
    }

    let task = CollabTask {
        id: task_id.clone(),
        title,
        goal,
        project_cwd: cwd.clone(),
        is_git_repo,
        base_branch: base_branch.clone(),
        base_commit,
        isolation_mode,
        stage: "planning".to_string(),
        created_at_ms: now,
        updated_at_ms: now,
        collab_dir: collab_dir.to_string_lossy().into_owned(),
        plan_path: plan_path.to_string_lossy().into_owned(),
        plan_summary: String::new(),
        leader,
        workers,
        integration_summary: String::new(),
        worktrees_cleaned: false,
    };

    let prompt_body = build_leader_plan_prompt(&task);
    let _ = fs::write(collab_dir.join("task.md"), &prompt_body);
    let prompt_path = write_prompt_file(&task.id, "leader-plan.md", &prompt_body)?;
    save_task(&task)?;

    let leader_launch = MemberLaunchSpec {
        member_id: task.leader.id.clone(),
        cli_id: task.leader.cli_id.clone(),
        model: task.leader.model.clone(),
        effort: task.leader.effort.clone(),
        cwd,
        prompt_path,
        title: format!("{} · {}", task.leader.name, task.title),
        branch_name: base_branch,
    };

    Ok(CreateTaskResponse {
        task,
        leader_launch,
    })
}

fn read_capped_file(path: &Path, cap: usize) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() <= cap {
        Some(trimmed.to_string())
    } else {
        let mut out: String = trimmed.chars().take(cap / 2).collect();
        out.push_str("\n\n…（报告过长，已截断展示）");
        Some(out)
    }
}

pub fn sync_task(task_id: &str) -> Result<CollabTask, String> {
    let mut task = load_task(task_id)?;
    let mut changed = false;

    if task.stage == "planning" {
        let plan_path = Path::new(&task.plan_path);
        if let Ok(raw) = fs::read_to_string(plan_path) {
            if let Ok(parsed) = parse_plan_json(&raw) {
                apply_parsed_plan(&mut task, parsed);
                task.leader.status = "ready".to_string();
                task.stage = "plan_review".to_string();
                changed = true;
            }
        }
    }

    let shared_reports_dir = PathBuf::from(&task.collab_dir).join("reports");
    for worker in &mut task.workers {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if !worker.worktree_path.is_empty() {
            candidates.push(PathBuf::from(&worker.worktree_path).join(".terminal-motion-report.md"));
        }
        if !worker.report_path.is_empty() {
            candidates.push(PathBuf::from(&worker.report_path));
        }
        candidates.push(shared_reports_dir.join(format!("{}.md", worker.id)));

        let mut newest: Option<(i64, PathBuf, String)> = None;
        for cand in candidates {
            let mtime = file_modified_ms(&cand);
            if mtime <= 0 {
                continue;
            }
            if let Some(content) = read_capped_file(&cand, MAX_REPORT_BYTES) {
                if newest.as_ref().is_none_or(|(best_t, _, _)| mtime > *best_t) {
                    newest = Some((mtime, cand, content));
                }
            }
        }

        if let Some((mtime, source_path, content)) = newest {
            if mtime > worker.report_updated_ms || content != worker.report_content {
                worker.report_updated_ms = mtime;
                worker.report_content = content.clone();
                // Mirror report into shared collab reports dir so Leader can read all reports in one folder.
                let mirror_path = shared_reports_dir.join(format!("{}.md", worker.id));
                if source_path != mirror_path {
                    let _ = fs::create_dir_all(&shared_reports_dir);
                    let _ = fs::write(&mirror_path, &content);
                }
                changed = true;
            }
            if matches!(worker.status.as_str(), "running" | "pending")
                || (worker.status == "rework" && mtime > worker.last_rework_ms)
            {
                worker.status = "ready".to_string();
                changed = true;
            }
        }
    }

    if task.stage == "executing"
        && !task.workers.is_empty()
        && task
            .workers
            .iter()
            .all(|w| matches!(w.status.as_str(), "ready" | "merged"))
    {
        task.stage = "review".to_string();
        changed = true;
    }

    let summary_path = PathBuf::from(&task.collab_dir).join("summary.md");
    if let Some(summary) = read_capped_file(&summary_path, MAX_REPORT_BYTES) {
        if summary != task.integration_summary {
            task.integration_summary = summary;
            if task.stage == "integrating" {
                task.leader.status = "ready".to_string();
            }
            changed = true;
        }
    }

    if changed {
        task.updated_at_ms = now_ms();
        save_task(&task)?;
    }

    Ok(task)
}

pub fn update_plan(req: UpdatePlanRequest) -> Result<CollabTask, String> {
    let mut task = load_task(&req.task_id)?;
    if req.workers.is_empty() {
        return Err("至少需要保留 1 个 Worker 子任务。".to_string());
    }
    if req.workers.len() > 8 {
        return Err("最多支持 8 个并行 Worker。".to_string());
    }

    if !req.isolation_mode.is_empty() {
        task.isolation_mode = if req.isolation_mode == "worktree"
            && task.is_git_repo
            && !task.base_commit.is_empty()
        {
            "worktree".to_string()
        } else {
            "shared".to_string()
        };
    }
    task.plan_summary = req.plan_summary.trim().to_string();

    let existing_map: HashMap<String, CollabMember> = task
        .workers
        .iter()
        .cloned()
        .map(|w| (w.id.clone(), w))
        .collect();
    let reports_dir = PathBuf::from(&task.collab_dir).join("reports");

    let mut next_workers = Vec::with_capacity(req.workers.len());
    for (idx, item) in req.workers.into_iter().enumerate() {
        let cli_id = validate_cli_id(&item.cli_id)?;
        let id = if valid_id_segment(item.id.trim()) && item.id.trim() != "leader" {
            item.id.trim().to_string()
        } else {
            format!("worker-{}", idx + 1)
        };
        let prev = existing_map.get(&id);
        next_workers.push(CollabMember {
            id: id.clone(),
            name: if item.name.trim().is_empty() {
                format!("Worker {}", idx + 1)
            } else {
                item.name.trim().to_string()
            },
            role: item.role.trim().to_string(),
            cli_id,
            model: item.model.trim().to_string(),
            effort: item.effort.trim().to_string(),
            access: normalize_access(&item.access),
            status: prev.map(|p| p.status.clone()).unwrap_or_else(|| "pending".to_string()),
            subtask_title: item.subtask_title.trim().to_string(),
            subtask_prompt: item.subtask_prompt.trim().to_string(),
            file_scope: item.file_scope,
            acceptance: item.acceptance,
            worktree_path: prev.map(|p| p.worktree_path.clone()).unwrap_or_default(),
            branch_name: prev.map(|p| p.branch_name.clone()).unwrap_or_default(),
            report_path: prev
                .map(|p| p.report_path.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| reports_dir.join(format!("{id}.md")).to_string_lossy().into_owned()),
            report_content: prev.map(|p| p.report_content.clone()).unwrap_or_default(),
            report_updated_ms: prev.map(|p| p.report_updated_ms).unwrap_or(0),
            rework_count: prev.map(|p| p.rework_count).unwrap_or(0),
            last_rework_ms: prev.map(|p| p.last_rework_ms).unwrap_or(0),
            merged: prev.map(|p| p.merged).unwrap_or(false),
            merge_error: prev.map(|p| p.merge_error.clone()).unwrap_or_default(),
            conflict_files: prev.map(|p| p.conflict_files.clone()).unwrap_or_default(),
        });
    }

    task.workers = next_workers;
    if task.stage == "planning" {
        task.stage = "plan_review".to_string();
    }
    task.updated_at_ms = now_ms();
    save_task(&task)?;
    Ok(task)
}

async fn prepare_worker_worktree(
    git_exe: Option<&str>,
    repo_cwd: &Path,
    task_id: &str,
    worker_id: &str,
    env: Option<&HashMap<String, String>>,
) -> Result<(String, String), String> {
    let wt_dir = worktrees_root(task_id).join(worker_id);
    let branch_name = format!("collab/{task_id}/{worker_id}");
    if wt_dir.exists() && wt_dir.join(".git").exists() {
        return Ok((wt_dir.to_string_lossy().into_owned(), branch_name));
    }
    if wt_dir.exists() {
        let _ = fs::remove_dir_all(&wt_dir);
    }
    if let Some(parent) = wt_dir.parent() {
        fs::create_dir_all(parent).map_err(|_| "无法创建 Worktree 目录。".to_string())?;
    }
    let wt_str = wt_dir.to_string_lossy().into_owned();
    let branch_exists = run_git(
        git_exe,
        repo_cwd,
        &["rev-parse", "--verify", &format!("refs/heads/{branch_name}")],
        false,
        env,
    )
    .await
    .is_ok();

    if branch_exists {
        run_git(
            git_exe,
            repo_cwd,
            &["worktree", "add", &wt_str, &branch_name],
            false,
            env,
        )
        .await?;
    } else {
        run_git(
            git_exe,
            repo_cwd,
            &["worktree", "add", "-b", &branch_name, &wt_str, "HEAD"],
            false,
            env,
        )
        .await?;
    }

    Ok((wt_str, branch_name))
}

pub async fn dispatch_workers(
    git_exe: Option<&str>,
    task_id: &str,
    env: Option<&HashMap<String, String>>,
) -> Result<DispatchResponse, String> {
    let mut task = load_task(task_id)?;
    let repo_cwd = PathBuf::from(&task.project_cwd);
    if !repo_cwd.is_dir() {
        return Err("项目目录不存在。".to_string());
    }
    if task.is_git_repo {
        let _ = ensure_git_exclude(git_exe, &repo_cwd, env).await;
        if let Ok(head) = run_git(git_exe, &repo_cwd, &["rev-parse", "HEAD"], false, env).await {
            if !head.trim().is_empty() && task.base_commit.is_empty() {
                task.base_commit = head.trim().to_string();
            }
        }
    }

    let use_worktree_global =
        task.isolation_mode == "worktree" && task.is_git_repo && !task.base_commit.is_empty();
    let mut warnings = Vec::new();
    let mut launches = Vec::new();

    for idx in 0..task.workers.len() {
        let should_worktree = use_worktree_global && task.workers[idx].access == "write";
        let (worker_cwd, uses_worktree) = if should_worktree {
            let wid = task.workers[idx].id.clone();
            match prepare_worker_worktree(git_exe, &repo_cwd, &task.id, &wid, env).await {
                Ok((wt_path, branch)) => {
                    task.workers[idx].worktree_path = wt_path.clone();
                    task.workers[idx].branch_name = branch;
                    (wt_path, true)
                }
                Err(err) => {
                    warnings.push(format!(
                        "{} 创建 Worktree 失败，已降级为共享目录：{}",
                        task.workers[idx].name, err
                    ));
                    task.workers[idx].worktree_path.clear();
                    task.workers[idx].branch_name.clear();
                    (task.project_cwd.clone(), false)
                }
            }
        } else {
            task.workers[idx].worktree_path.clear();
            task.workers[idx].branch_name.clear();
            (task.project_cwd.clone(), false)
        };

        let prompt_body = build_worker_prompt(&task, &task.workers[idx], uses_worktree);
        let prompt_file = format!("worker-{}.md", task.workers[idx].id);
        let prompt_path = write_prompt_file(&task.id, &prompt_file, &prompt_body)?;
        task.workers[idx].status = "running".to_string();

        launches.push(MemberLaunchSpec {
            member_id: task.workers[idx].id.clone(),
            cli_id: task.workers[idx].cli_id.clone(),
            model: task.workers[idx].model.clone(),
            effort: task.workers[idx].effort.clone(),
            cwd: worker_cwd,
            prompt_path,
            title: format!("{} · {}", task.workers[idx].name, task.title),
            branch_name: task.workers[idx].branch_name.clone(),
        });
    }

    task.stage = "executing".to_string();
    task.updated_at_ms = now_ms();
    save_task(&task)?;

    Ok(DispatchResponse {
        task,
        launches,
        warnings,
    })
}

pub fn build_member_launch(task_id: &str, member_id: &str) -> Result<MemberLaunchSpec, String> {
    let task = load_task(task_id)?;
    if member_id == "leader" {
        let prompt_name = if task.stage == "integrating" {
            "leader-integrate.md"
        } else {
            "leader-plan.md"
        };
        let prompt_path = prompts_dir(&task.id).join(prompt_name);
        let final_path = if prompt_path.is_file() {
            prompt_path.to_string_lossy().into_owned()
        } else {
            let body = build_leader_plan_prompt(&task);
            write_prompt_file(&task.id, "leader-plan.md", &body)?
        };
        return Ok(MemberLaunchSpec {
            member_id: task.leader.id.clone(),
            cli_id: task.leader.cli_id.clone(),
            model: task.leader.model.clone(),
            effort: task.leader.effort.clone(),
            cwd: task.project_cwd.clone(),
            prompt_path: final_path,
            title: format!("{} · {}", task.leader.name, task.title),
            branch_name: task.base_branch.clone(),
        });
    }

    let worker = task
        .workers
        .iter()
        .find(|w| w.id == member_id)
        .ok_or_else(|| "找不到指定的 Worker 成员。".to_string())?;
    let uses_worktree = !worker.worktree_path.is_empty() && is_directory(&worker.worktree_path);
    let cwd = if uses_worktree {
        worker.worktree_path.clone()
    } else {
        task.project_cwd.clone()
    };
    let prompt_file = format!("worker-{}.md", worker.id);
    let existing = prompts_dir(&task.id).join(&prompt_file);
    let prompt_path = if existing.is_file() {
        existing.to_string_lossy().into_owned()
    } else {
        let body = build_worker_prompt(&task, worker, uses_worktree);
        write_prompt_file(&task.id, &prompt_file, &body)?
    };

    Ok(MemberLaunchSpec {
        member_id: worker.id.clone(),
        cli_id: worker.cli_id.clone(),
        model: worker.model.clone(),
        effort: worker.effort.clone(),
        cwd,
        prompt_path,
        title: format!("{} · {}", worker.name, task.title),
        branch_name: worker.branch_name.clone(),
    })
}

fn parse_numstat(raw: &str) -> HashMap<String, (Option<u32>, Option<u32>)> {
    let mut map = HashMap::new();
    for line in raw.lines() {
        let mut parts = line.splitn(3, '\t');
        let Some(add_s) = parts.next() else { continue };
        let Some(del_s) = parts.next() else { continue };
        let Some(path) = parts.next() else { continue };
        let adds = add_s.trim().parse::<u32>().ok();
        let dels = del_s.trim().parse::<u32>().ok();
        map.insert(path.trim().to_string(), (adds, dels));
    }
    map
}

fn is_internal_collab_path(path: &str) -> bool {
    let norm = path.replace('\\', "/");
    norm == ".terminal-motion-report.md"
        || norm.starts_with(".terminal-motion/")
        || norm == ".terminal-motion"
}

/// True when `git status --porcelain` output lists a change outside the app's own collab files.
/// Lines are `XY path` with an ASCII status, so byte 3 is always the start of the path.
fn has_real_changes(porcelain: &str) -> bool {
    porcelain
        .lines()
        .filter_map(|l| l.get(3..))
        .any(|path| !is_internal_collab_path(path))
}

pub async fn worker_diff(
    git_exe: Option<&str>,
    task_id: &str,
    member_id: &str,
    env: Option<&HashMap<String, String>>,
) -> Result<WorkerDiffResponse, String> {
    let task = sync_task(task_id)?;
    let worker = task
        .workers
        .iter()
        .find(|w| w.id == member_id)
        .ok_or_else(|| "找不到指定的 Worker 成员。".to_string())?;

    let is_worktree = !worker.worktree_path.is_empty() && is_directory(&worker.worktree_path);
    let inspect_dir = if is_worktree {
        PathBuf::from(&worker.worktree_path)
    } else {
        PathBuf::from(&task.project_cwd)
    };

    if !task.is_git_repo || !inspect_dir.is_dir() {
        return Ok(WorkerDiffResponse {
            member_id: worker.id.clone(),
            has_changes: false,
            dirty: false,
            commit_count: 0,
            files: Vec::new(),
            stat: String::new(),
            diff: String::new(),
            truncated: false,
            report_content: worker.report_content.clone(),
            worktree_path: worker.worktree_path.clone(),
            branch_name: worker.branch_name.clone(),
            is_worktree,
        });
    }

    let status_out = run_git(git_exe, &inspect_dir, &["status", "--porcelain"], false, env)
        .await
        .unwrap_or_default();
    let dirty = has_real_changes(&status_out);

    let commit_count = if is_worktree && !task.base_commit.is_empty() {
        let range = format!("{}..HEAD", task.base_commit);
        run_git(git_exe, &inspect_dir, &["rev-list", "--count", &range], false, env)
            .await
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
            .unwrap_or(0)
    } else {
        0
    };

    let diff_base = if is_worktree && !task.base_commit.is_empty() {
        task.base_commit.as_str()
    } else {
        "HEAD"
    };

    let name_status_out = run_git(
        git_exe,
        &inspect_dir,
        &["diff", "--name-status", diff_base],
        false,
        env,
    )
    .await
    .unwrap_or_default();
    let numstat_out = run_git(
        git_exe,
        &inspect_dir,
        &["diff", "--numstat", diff_base],
        false,
        env,
    )
    .await
    .unwrap_or_default();
    let stat_out = run_git(
        git_exe,
        &inspect_dir,
        &["diff", "--stat", diff_base],
        false,
        env,
    )
    .await
    .unwrap_or_default();
    let raw_diff = run_git(git_exe, &inspect_dir, &["diff", diff_base], false, env)
        .await
        .unwrap_or_default();

    let numstat = parse_numstat(&numstat_out);
    let mut files: Vec<DiffFileStat> = Vec::new();
    let mut seen_paths: HashSet<String> = HashSet::new();

    for line in name_status_out.lines() {
        let mut parts = line.splitn(2, '\t');
        let Some(st) = parts.next() else { continue };
        let Some(p) = parts.next() else { continue };
        let path = p.trim().to_string();
        if is_internal_collab_path(&path) {
            continue;
        }
        let (additions, deletions) = numstat.get(&path).copied().unwrap_or((None, None));
        seen_paths.insert(path.clone());
        files.push(DiffFileStat {
            status: st.trim().to_string(),
            path,
            additions,
            deletions,
        });
    }

    // Include untracked files so user sees brand-new files before snapshot/commit.
    let untracked = run_git(
        git_exe,
        &inspect_dir,
        &["ls-files", "--others", "--exclude-standard"],
        false,
        env,
    )
    .await
    .unwrap_or_default();
    for line in untracked.lines() {
        let path = line.trim().to_string();
        if path.is_empty() || is_internal_collab_path(&path) || seen_paths.contains(&path) {
            continue;
        }
        seen_paths.insert(path.clone());
        files.push(DiffFileStat {
            status: "??".to_string(),
            path,
            additions: None,
            deletions: None,
        });
    }

    let mut diff_text = raw_diff;
    let truncated = diff_text.len() > MAX_DIFF_BYTES;
    if truncated {
        diff_text = diff_text.chars().take(MAX_DIFF_BYTES / 2).collect();
        diff_text.push_str("\n\n…（Diff 超过展示上限，已截断）");
    }

    let has_changes = !files.is_empty() || commit_count > 0;

    Ok(WorkerDiffResponse {
        member_id: worker.id.clone(),
        has_changes,
        dirty,
        commit_count,
        files,
        stat: stat_out,
        diff: diff_text,
        truncated,
        report_content: worker.report_content.clone(),
        worktree_path: worker.worktree_path.clone(),
        branch_name: worker.branch_name.clone(),
        is_worktree,
    })
}

async fn run_git_commit_with_fallback_identity(
    git_exe: Option<&str>,
    cwd: &Path,
    message: &str,
    env: Option<&HashMap<String, String>>,
) -> Result<String, String> {
    let has_name = run_git(git_exe, cwd, &["config", "user.name"], false, env)
        .await
        .is_ok_and(|s| !s.trim().is_empty());
    let has_email = run_git(git_exe, cwd, &["config", "user.email"], false, env)
        .await
        .is_ok_and(|s| !s.trim().is_empty());

    if has_name && has_email {
        run_git(git_exe, cwd, &["commit", "-m", message], false, env).await
    } else {
        run_git(
            git_exe,
            cwd,
            &[
                "-c",
                "user.name=Terminal Motion",
                "-c",
                "user.email=collab@terminal-motion.local",
                "commit",
                "-m",
                message,
            ],
            false,
            env,
        )
        .await
    }
}

async fn snapshot_worktree_if_dirty(
    git_exe: Option<&str>,
    worktree_path: &Path,
    message: &str,
    env: Option<&HashMap<String, String>>,
) -> Result<bool, String> {
    let status = run_git(git_exe, worktree_path, &["status", "--porcelain"], false, env).await?;
    if !has_real_changes(&status) {
        return Ok(false);
    }
    run_git(git_exe, worktree_path, &["add", "-A"], false, env).await?;
    // Ensure internal collab markers never sneak into commits even if exclude was manually edited.
    let _ = run_git(
        git_exe,
        worktree_path,
        &["reset", "-q", "HEAD", "--", ".terminal-motion", ".terminal-motion-report.md"],
        false,
        env,
    )
    .await;
    let cached = run_git(
        git_exe,
        worktree_path,
        &["diff", "--cached", "--name-only"],
        false,
        env,
    )
    .await
    .unwrap_or_default();
    if cached.trim().is_empty() {
        return Ok(false);
    }
    run_git_commit_with_fallback_identity(git_exe, worktree_path, message, env).await?;
    Ok(true)
}

pub async fn merge_worker(
    git_exe: Option<&str>,
    task_id: &str,
    member_id: &str,
    env: Option<&HashMap<String, String>>,
) -> Result<MergeWorkerResponse, String> {
    let mut task = sync_task(task_id)?;
    let idx = task
        .workers
        .iter()
        .position(|w| w.id == member_id)
        .ok_or_else(|| "找不到指定的 Worker 成员。".to_string())?;

    if task.workers[idx].worktree_path.is_empty() || task.workers[idx].branch_name.is_empty() {
        return Err("该 Worker 未使用独立 Worktree，无需执行分支合并。".to_string());
    }

    let wt_path = PathBuf::from(&task.workers[idx].worktree_path);
    let repo_cwd = PathBuf::from(&task.project_cwd);
    let branch_name = task.workers[idx].branch_name.clone();
    let worker_name = task.workers[idx].name.clone();
    let subtask_title = if task.workers[idx].subtask_title.is_empty() {
        worker_name.clone()
    } else {
        task.workers[idx].subtask_title.clone()
    };

    if !wt_path.is_dir() {
        return Err("该 Worker 的 Worktree 目录已不存在或已清理。".to_string());
    }

    let snap_msg = format!("collab({}): {}", task.workers[idx].id, subtask_title);
    snapshot_worktree_if_dirty(git_exe, &wt_path, &snap_msg, env).await?;

    let range = format!("HEAD..{branch_name}");
    let ahead = run_git(git_exe, &repo_cwd, &["rev-list", "--count", &range], false, env)
        .await
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .unwrap_or(0);
    if ahead == 0 {
        task.workers[idx].merged = true;
        task.workers[idx].status = "merged".to_string();
        task.workers[idx].merge_error.clear();
        task.workers[idx].conflict_files.clear();
        task.updated_at_ms = now_ms();
        save_task(&task)?;
        return Ok(MergeWorkerResponse {
            ok: true,
            empty: true,
            conflicted: false,
            conflict_files: Vec::new(),
            message: format!("{worker_name} 没有新的代码变更。"),
            task,
        });
    }

    let main_status = run_git(git_exe, &repo_cwd, &["status", "--porcelain"], false, env).await?;
    if has_real_changes(&main_status) {
        return Err("主工作区存在未提交改动，请先提交或暂存后再合并 Worker 分支。".to_string());
    }

    let merge_res = run_git(
        git_exe,
        &repo_cwd,
        &["merge", "--squash", "--", &branch_name],
        false,
        env,
    )
    .await;

    match merge_res {
        Ok(_) => {
            let commit_msg = format!("collab({worker_name}): {subtask_title}");
            // If squash resulted in identical tree (e.g. already applied), don't fail on empty commit.
            let staged = run_git(
                git_exe,
                &repo_cwd,
                &["diff", "--cached", "--name-only"],
                false,
                env,
            )
            .await
            .unwrap_or_default();
            if !staged.trim().is_empty() {
                run_git_commit_with_fallback_identity(git_exe, &repo_cwd, &commit_msg, env)
                    .await?;
            }
            task.workers[idx].merged = true;
            task.workers[idx].status = "merged".to_string();
            task.workers[idx].merge_error.clear();
            task.workers[idx].conflict_files.clear();
            task.updated_at_ms = now_ms();
            save_task(&task)?;

            Ok(MergeWorkerResponse {
                ok: true,
                empty: false,
                conflicted: false,
                conflict_files: Vec::new(),
                message: format!("已将 {worker_name} 的改动 Squash 合并到主分支。"),
                task,
            })
        }
        Err(err) => {
            let unmerged = run_git(
                git_exe,
                &repo_cwd,
                &["diff", "--name-only", "--diff-filter=U"],
                false,
                env,
            )
            .await
            .unwrap_or_default();
            let conflict_files: Vec<String> = unmerged
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty())
                .collect();

            if !conflict_files.is_empty() {
                task.workers[idx].status = "conflict".to_string();
                task.workers[idx].conflict_files = conflict_files.clone();
                task.workers[idx].merge_error =
                    format!("合并存在 {} 个冲突文件，可交给 Leader 解决或中止合并。", conflict_files.len());
                task.updated_at_ms = now_ms();
                save_task(&task)?;
                Ok(MergeWorkerResponse {
                    ok: false,
                    empty: false,
                    conflicted: true,
                    conflict_files,
                    message: task.workers[idx].merge_error.clone(),
                    task,
                })
            } else {
                let _ = run_git(git_exe, &repo_cwd, &["reset", "--merge"], false, env).await;
                Err(format!("合并失败：{err}"))
            }
        }
    }
}

pub async fn abort_merge(
    git_exe: Option<&str>,
    task_id: &str,
    env: Option<&HashMap<String, String>>,
) -> Result<CollabTask, String> {
    let mut task = load_task(task_id)?;
    let repo_cwd = PathBuf::from(&task.project_cwd);
    run_git(git_exe, &repo_cwd, &["reset", "--merge"], false, env).await?;
    for w in &mut task.workers {
        if w.status == "conflict" {
            w.status = "ready".to_string();
            w.conflict_files.clear();
            w.merge_error.clear();
        }
    }
    task.updated_at_ms = now_ms();
    save_task(&task)?;
    Ok(task)
}

pub fn prepare_rework(
    task_id: &str,
    member_id: &str,
    feedback: &str,
) -> Result<ReworkPromptResponse, String> {
    let trimmed = feedback.trim();
    if trimmed.is_empty() {
        return Err("请输入需要返工或补充的说明。".to_string());
    }
    let mut task = load_task(task_id)?;
    let idx = task
        .workers
        .iter()
        .position(|w| w.id == member_id)
        .ok_or_else(|| "找不到指定的 Worker 成员。".to_string())?;

    let now = now_ms();
    task.workers[idx].rework_count += 1;
    task.workers[idx].last_rework_ms = now;
    task.workers[idx].status = "rework".to_string();

    let (file_body, inline_prompt) = build_rework_prompt(&task, &task.workers[idx], trimmed);
    let file_name = format!(
        "rework-{}-{}.md",
        task.workers[idx].id, task.workers[idx].rework_count
    );
    let prompt_path = write_prompt_file(&task.id, &file_name, &file_body)?;

    if task.stage == "review" || task.stage == "integrating" {
        task.stage = "executing".to_string();
    }
    task.updated_at_ms = now;
    save_task(&task)?;

    let worker = &task.workers[idx];
    let cwd = if !worker.worktree_path.is_empty() && is_directory(&worker.worktree_path) {
        worker.worktree_path.clone()
    } else {
        task.project_cwd.clone()
    };
    let launch = MemberLaunchSpec {
        member_id: worker.id.clone(),
        cli_id: worker.cli_id.clone(),
        model: worker.model.clone(),
        effort: worker.effort.clone(),
        cwd,
        prompt_path: prompt_path.clone(),
        title: format!("{} · {}", worker.name, task.title),
        branch_name: worker.branch_name.clone(),
    };

    Ok(ReworkPromptResponse {
        task,
        prompt_path,
        inline_prompt,
        launch,
    })
}

pub fn mark_member_status(
    task_id: &str,
    member_id: &str,
    status: &str,
) -> Result<CollabTask, String> {
    let allowed = ["pending", "running", "ready", "rework", "merged", "error"];
    if !allowed.contains(&status) {
        return Err("无效的成员状态。".to_string());
    }
    let mut task = load_task(task_id)?;
    if member_id == "leader" {
        task.leader.status = status.to_string();
        if status == "ready" && task.stage == "planning" {
            task.stage = "plan_review".to_string();
        }
    } else {
        let worker = task
            .workers
            .iter_mut()
            .find(|w| w.id == member_id)
            .ok_or_else(|| "找不到指定的成员。".to_string())?;
        worker.status = status.to_string();
        if status == "merged" {
            worker.merged = true;
            worker.conflict_files.clear();
            worker.merge_error.clear();
        }
    }
    if task.stage == "executing"
        && !task.workers.is_empty()
        && task
            .workers
            .iter()
            .all(|w| matches!(w.status.as_str(), "ready" | "merged"))
    {
        task.stage = "review".to_string();
    }
    task.updated_at_ms = now_ms();
    save_task(&task)?;
    Ok(task)
}

pub fn prepare_integrate(task_id: &str, extra_note: &str) -> Result<IntegratePromptResponse, String> {
    let mut task = sync_task(task_id)?;
    let (file_body, inline_prompt) = build_integrate_prompt(&task, extra_note);
    let prompt_path = write_prompt_file(&task.id, "leader-integrate.md", &file_body)?;
    task.stage = "integrating".to_string();
    task.leader.status = "running".to_string();
    task.updated_at_ms = now_ms();
    save_task(&task)?;

    let launch = MemberLaunchSpec {
        member_id: task.leader.id.clone(),
        cli_id: task.leader.cli_id.clone(),
        model: task.leader.model.clone(),
        effort: task.leader.effort.clone(),
        cwd: task.project_cwd.clone(),
        prompt_path: prompt_path.clone(),
        title: format!("{} · {}", task.leader.name, task.title),
        branch_name: task.base_branch.clone(),
    };

    Ok(IntegratePromptResponse {
        task,
        prompt_path,
        inline_prompt,
        launch,
    })
}

pub async fn cleanup_worktrees(
    git_exe: Option<&str>,
    task_id: &str,
    env: Option<&HashMap<String, String>>,
) -> Result<CollabTask, String> {
    let mut task = load_task(task_id)?;
    let repo_cwd = PathBuf::from(&task.project_cwd);

    for w in &mut task.workers {
        if !w.worktree_path.is_empty() {
            if task.is_git_repo && repo_cwd.is_dir() {
                let _ = run_git(
                    git_exe,
                    &repo_cwd,
                    &["worktree", "remove", "--force", &w.worktree_path],
                    false,
                    env,
                )
                .await;
            }
            let wt = Path::new(&w.worktree_path);
            if wt.exists() {
                let _ = fs::remove_dir_all(wt);
            }
            w.worktree_path.clear();
        }
        if !w.branch_name.is_empty() {
            if task.is_git_repo && repo_cwd.is_dir() {
                let _ = run_git(
                    git_exe,
                    &repo_cwd,
                    &["branch", "-D", &w.branch_name],
                    false,
                    env,
                )
                .await;
            }
            w.branch_name.clear();
        }
    }

    if task.is_git_repo && repo_cwd.is_dir() {
        let _ = run_git(git_exe, &repo_cwd, &["worktree", "prune"], false, env).await;
    }
    let wt_root = worktrees_root(&task.id);
    if wt_root.exists() {
        let _ = fs::remove_dir_all(&wt_root);
    }

    task.worktrees_cleaned = true;
    task.updated_at_ms = now_ms();
    save_task(&task)?;
    Ok(task)
}

pub async fn complete_task(
    git_exe: Option<&str>,
    task_id: &str,
    cleanup: bool,
    env: Option<&HashMap<String, String>>,
) -> Result<CollabTask, String> {
    let mut task = if cleanup {
        cleanup_worktrees(git_exe, task_id, env).await?
    } else {
        load_task(task_id)?
    };
    task.stage = "completed".to_string();
    task.leader.status = "ready".to_string();
    task.updated_at_ms = now_ms();
    save_task(&task)?;
    Ok(task)
}

pub async fn delete_task(
    git_exe: Option<&str>,
    task_id: &str,
    env: Option<&HashMap<String, String>>,
) -> Result<(), String> {
    // Validate the id before it is turned into any path.
    let file = task_file_path(task_id)?;
    let prompt_dir = prompts_dir(task_id);
    if let Ok(task) = load_task(task_id) {
        if !task.worktrees_cleaned {
            let _ = cleanup_worktrees(git_exe, task_id, env).await;
        }
        // The record is app-written, but only ever remove the dir that matches this task exactly.
        let collab_dir = PathBuf::from(&task.collab_dir);
        let is_task_collab_dir = collab_dir.file_name().is_some_and(|n| n == task_id)
            && collab_dir
                .parent()
                .and_then(Path::parent)
                .and_then(Path::file_name)
                .is_some_and(|n| n == ".terminal-motion");
        if is_task_collab_dir && collab_dir.exists() {
            let _ = fs::remove_dir_all(collab_dir);
        }
    }
    if prompt_dir.exists() {
        let _ = fs::remove_dir_all(prompt_dir);
    }
    if file.exists() {
        fs::remove_file(file).map_err(|_| "无法删除协同任务记录。".to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::{find_cli, is_cmd_safe_arg};

    #[test]
    fn parses_plain_and_fenced_plan_json() {
        let fenced = "\u{feff}```json\n{\"summary\":\"拆分前后端\",\"subtasks\":[{\"workerId\":\"worker-1\",\"title\":\"实现后端\",\"access\":\"write\",\"files\":[\"src/api.rs\"],\"prompt\":\"写接口\",\"acceptance\":[\"测试通过\"]}]}\n```";
        let parsed = parse_plan_json(fenced).expect("should parse fenced json");
        assert_eq!(parsed.summary, "拆分前后端");
        assert_eq!(parsed.subtasks.len(), 1);
        assert_eq!(parsed.subtasks[0].worker_id, "worker-1");
        assert_eq!(parsed.subtasks[0].files, vec!["src/api.rs"]);

        let prose = "以下是计划：\n{\"summary\":\"ok\",\"subtasks\":[{\"workerId\":\"worker-2\",\"title\":\"Review\",\"access\":\"readonly\",\"prompt\":\"审查代码\"}]}\n已完成。";
        assert_eq!(parse_plan_json(prose).unwrap().subtasks[0].access, "readonly");
    }

    #[test]
    fn launch_args_are_cmd_safe_for_all_clis() {
        let path = r"C:\Users\dev\AppData\Local\TerminalMotion\collab\prompts\task-1234\leader-plan.md";
        for cli in ["pi", "antigravity", "codex", "claude", "gemini", "opencode"] {
            let args = collab_launch_args(cli, path);
            assert!(!args.is_empty(), "{cli} should produce args");
            assert!(
                args.iter().all(|a| is_cmd_safe_arg(a)),
                "{cli} args contain cmd metacharacters: {args:?}"
            );
        }
    }

    #[test]
    fn porcelain_changes_keep_leading_space_and_cjk_names() {
        // Unstaged edits start with a space, so byte 3 is the first byte of a multi-byte name.
        assert!(has_real_changes(" M 中文.txt\n"));
        assert!(has_real_changes(" M b\n?? c\n"));
        assert!(has_real_changes("MM x\n"));
        // Only the app's own collab files changed.
        assert!(!has_real_changes("?? .terminal-motion/\n M .terminal-motion-report.md\n"));
        assert!(!has_real_changes(""));
    }

    #[test]
    fn task_paths_reject_traversal_ids() {
        assert!(task_file_path("../tasks").is_err());
        assert!(task_file_path("..\\..").is_err());
        assert!(task_file_path("").is_err());
        assert!(task_file_path("task-1234_abcd").is_ok());
    }

    #[test]
    fn validates_only_markdown_inside_collab_prompts_dir() {
        let task_id = format!("test-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        let prompt_path = write_prompt_file(&task_id, "sample.md", "# hi").unwrap();
        assert!(validate_collab_prompt_path(&prompt_path).is_some());

        let evil = std::env::temp_dir().join("outside-collab-test.md");
        let _ = fs::write(&evil, "nope");
        assert!(validate_collab_prompt_path(&evil.to_string_lossy()).is_none());
        let _ = fs::remove_file(&evil);

        let _ = fs::remove_dir_all(prompts_dir(&task_id));
    }

    #[tokio::test]
    async fn git_worktree_diff_snapshot_squash_merge_and_cleanup() {
        let env_map: HashMap<String, String> = std::env::vars().collect();
        let Some(git) = find_cli("git", &env_map) else {
            return;
        };

        let temp_repo = std::env::temp_dir().join(format!(
            "tm-collab-test-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
        fs::create_dir_all(&temp_repo).unwrap();

        run_git(Some(&git), &temp_repo, &["init", "-b", "main"], false, Some(&env_map))
            .await
            .unwrap();
        fs::write(temp_repo.join("README.md"), "hello\n").unwrap();
        run_git(Some(&git), &temp_repo, &["add", "-A"], false, Some(&env_map))
            .await
            .unwrap();
        run_git_commit_with_fallback_identity(Some(&git), &temp_repo, "init", Some(&env_map))
            .await
            .unwrap();

        let created = create_task(
            Some(&git),
            CreateTaskRequest {
                title: "测试协同".to_string(),
                goal: "验证 worktree 合并".to_string(),
                project_cwd: temp_repo.to_string_lossy().into_owned(),
                isolation_mode: "worktree".to_string(),
                leader: CreateMemberInput {
                    id: "leader".to_string(),
                    name: "主控".to_string(),
                    role: String::new(),
                    cli_id: "claude".to_string(),
                    model: String::new(),
                    effort: String::new(),
                    access: "write".to_string(),
                },
                workers: vec![CreateMemberInput {
                    id: "worker-1".to_string(),
                    name: "开发".to_string(),
                    role: "写功能".to_string(),
                    cli_id: "codex".to_string(),
                    model: String::new(),
                    effort: String::new(),
                    access: "write".to_string(),
                }],
            },
            Some(&env_map),
        )
        .await
        .unwrap();

        let task_id = created.task.id.clone();
        assert_eq!(created.task.isolation_mode, "worktree");

        let dispatched = dispatch_workers(Some(&git), &task_id, Some(&env_map))
            .await
            .unwrap();
        let wt = PathBuf::from(&dispatched.task.workers[0].worktree_path);
        assert!(wt.is_dir(), "worktree should exist");

        // Worker edits file and writes report without committing.
        fs::write(wt.join("feature.txt"), "new feature\n").unwrap();
        fs::write(wt.join(".terminal-motion-report.md"), "## 完成\n新增 feature.txt").unwrap();

        let synced = sync_task(&task_id).unwrap();
        assert_eq!(synced.workers[0].status, "ready");
        assert!(synced.workers[0].report_content.contains("feature.txt"));

        let diff = worker_diff(Some(&git), &task_id, "worker-1", Some(&env_map))
            .await
            .unwrap();
        assert!(diff.has_changes);
        assert!(diff.dirty);
        assert!(diff.files.iter().any(|f| f.path == "feature.txt"));
        assert!(!diff.files.iter().any(|f| f.path.contains(".terminal-motion-report.md")));

        let merged = merge_worker(Some(&git), &task_id, "worker-1", Some(&env_map))
            .await
            .unwrap();
        assert!(merged.ok && !merged.conflicted);
        assert!(temp_repo.join("feature.txt").is_file());
        assert!(!temp_repo.join(".terminal-motion-report.md").exists());

        let cleaned = cleanup_worktrees(Some(&git), &task_id, Some(&env_map))
            .await
            .unwrap();
        assert!(cleaned.worktrees_cleaned);
        assert!(!wt.exists());

        let _ = delete_task(Some(&git), &task_id, Some(&env_map)).await;
        let _ = fs::remove_dir_all(&temp_repo);
    }
}
