use chrono::DateTime;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const SESSION_MATCH_GRACE_MS: i64 = 15_000;
const CODEX_HEAD_BYTES: usize = 512 * 1024;
const CODEX_TAIL_STEPS: &[usize] = &[512 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024];
const FULL_SCAN_MAX_BYTES: u64 = 16 * 1024 * 1024;
const LARGE_FILE_TAIL_BYTES: u64 = 8 * 1024 * 1024;
const MAX_HEAD_CACHE_ENTRIES: usize = 512;
const MAX_FILE_CACHE_ENTRIES: usize = 64;
const MAX_SCAN_CANDIDATES: usize = 48;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsageRequest {
    #[serde(default)]
    pub session_id: u64,
    #[serde(default)]
    pub cli_id: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub resume_id: Option<String>,
    #[serde(default)]
    pub started_at_ms: i64,
    #[serde(default)]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsageSnapshot {
    pub available: bool,
    pub cli_id: String,
    pub source: String,
    pub session_ref: String,
    pub model: Option<String>,
    pub context_tokens: Option<u64>,
    pub context_window: Option<u64>,
    pub percent: Option<f64>,
    pub window_estimated: bool,
    pub input_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    pub total_input_tokens: Option<u64>,
    pub total_output_tokens: Option<u64>,
    pub turns: Option<u64>,
    pub rate_limit_used_percent: Option<f64>,
    pub rate_limit_resets_at: Option<i64>,
    pub updated_at_ms: i64,
    #[serde(flatten)]
    pub stats: UsageStats,
}

/// Derived figures shown next to the raw token counts.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageStats {
    /// Share of the latest request's prompt that was read from the prompt cache.
    pub cache_hit_percent: Option<f64>,
    /// The same ratio over the whole session.
    pub total_cache_hit_percent: Option<f64>,
    /// Cumulative tokens read from the prompt cache over the whole session.
    pub total_cache_read_tokens: Option<u64>,
    /// Cumulative tokens written to the prompt cache over the whole session.
    pub total_cache_write_tokens: Option<u64>,
    /// Latest response: output tokens divided by the response time (time to first token included).
    pub output_tokens_per_sec: Option<f64>,
    pub avg_output_tokens_per_sec: Option<f64>,
    /// Latest timed response duration in milliseconds.
    pub latest_duration_ms: Option<u64>,
    /// Cumulative timed response duration across the session in milliseconds.
    pub total_duration_ms: Option<u64>,
    /// Session start timestamp in epoch milliseconds, when known from logs.
    pub started_at_ms: Option<i64>,
    pub cost_usd: Option<f64>,
    /// True when `cost_usd` comes from [`MODEL_PRICES`] instead of a cost the CLI logged itself.
    pub cost_estimated: bool,
}

impl ContextUsageSnapshot {
    pub fn unavailable(cli_id: &str) -> Self {
        Self {
            available: false,
            cli_id: cli_id.to_string(),
            source: "none".to_string(),
            session_ref: String::new(),
            model: None,
            context_tokens: None,
            context_window: None,
            percent: None,
            window_estimated: false,
            input_tokens: None,
            cache_read_tokens: None,
            cache_write_tokens: None,
            output_tokens: None,
            reasoning_tokens: None,
            total_tokens: None,
            total_input_tokens: None,
            total_output_tokens: None,
            turns: None,
            rate_limit_used_percent: None,
            rate_limit_resets_at: None,
            updated_at_ms: now_ms(),
            stats: UsageStats::default(),
        }
    }
}

#[derive(Debug, Clone)]
struct FileHeadMeta {
    file_len: u64,
    mtime_ms: i64,
    session_id: String,
    cwd_keys: Vec<String>,
    no_workspace: bool,
    started_at_ms: Option<i64>,
    initial_model: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct ClaudeMsgUsage {
    input: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
    cost_usd: f64,
    request_start_ms: Option<i64>,
    timed_ms: u64,
}

#[derive(Debug, Clone, Default)]
struct IncrementalAccum {
    model: Option<String>,
    explicit_context_window: Option<u64>,
    latest_context_tokens: Option<u64>,
    latest_input_tokens: Option<u64>,
    latest_cache_read_tokens: Option<u64>,
    latest_cache_write_tokens: Option<u64>,
    latest_output_tokens: Option<u64>,
    latest_reasoning_tokens: Option<u64>,
    total_input_tokens: u64,
    total_output_tokens: u64,
    total_tokens: u64,
    turns: u64,
    has_usage: bool,
    partial_history: bool,
    first_ts_ms: Option<i64>,
    latest_ts_ms: Option<i64>,
    claude_seen_msgs: HashMap<String, ClaudeMsgUsage>,
    synthetic_msg_counter: u64,
    total_cache_read_tokens: u64,
    total_cache_write_tokens: u64,
    cost_usd: f64,
    cost_estimated: bool,
    /// Set when a response could not be priced, so a session total would be incomplete.
    cost_unpriced: bool,
    latest_output_tps: Option<f64>,
    latest_duration_ms: Option<u64>,
    timed_output_tokens: u64,
    timed_duration_ms: u64,
    last_user_ts_ms: Option<i64>,
    /// Antigravity response still waiting for its end time:
    /// (start ms, output tokens, has tool calls).
    open_planner_response: Option<(i64, u64, bool)>,
}

impl IncrementalAccum {
    fn record_ts(&mut self, ts: i64) {
        if self.first_ts_ms.is_none() {
            self.first_ts_ms = Some(ts);
        }
        self.latest_ts_ms = Some(ts);
    }

    fn record_cost(&mut self, cost: Option<(f64, bool)>) -> f64 {
        match cost {
            Some((usd, estimated)) => {
                self.cost_usd += usd;
                self.cost_estimated |= estimated;
                usd
            }
            None => {
                self.cost_unpriced = true;
                0.0
            }
        }
    }

    fn record_timing(&mut self, output: u64, duration_ms: u64) {
        self.latest_output_tps = tokens_per_sec(output, duration_ms);
        if self.latest_output_tps.is_some() {
            self.latest_duration_ms = Some(duration_ms);
            self.timed_output_tokens = self.timed_output_tokens.saturating_add(output);
            self.timed_duration_ms = self.timed_duration_ms.saturating_add(duration_ms);
        } else {
            self.latest_duration_ms = None;
        }
    }

    fn stats(&self, head_started_at_ms: Option<i64>) -> UsageStats {
        let latest_prompt = self
            .latest_input_tokens
            .unwrap_or(0)
            .saturating_add(self.latest_cache_read_tokens.unwrap_or(0))
            .saturating_add(self.latest_cache_write_tokens.unwrap_or(0));
        let complete = !self.partial_history;
        UsageStats {
            cache_hit_percent: compute_percent(self.latest_cache_read_tokens, Some(latest_prompt)),
            total_cache_hit_percent: complete
                .then(|| {
                    compute_percent(
                        Some(self.total_cache_read_tokens),
                        Some(self.total_input_tokens),
                    )
                })
                .flatten(),
            total_cache_read_tokens: (complete && self.total_input_tokens > 0)
                .then_some(self.total_cache_read_tokens),
            total_cache_write_tokens: (complete && self.total_cache_write_tokens > 0)
                .then_some(self.total_cache_write_tokens),
            output_tokens_per_sec: self.latest_output_tps,
            avg_output_tokens_per_sec: complete
                .then(|| tokens_per_sec(self.timed_output_tokens, self.timed_duration_ms))
                .flatten(),
            latest_duration_ms: self.latest_duration_ms,
            total_duration_ms: (complete && self.timed_duration_ms > 0)
                .then_some(self.timed_duration_ms),
            started_at_ms: head_started_at_ms.or(self.first_ts_ms),
            cost_usd: (complete && !self.cost_unpriced).then_some(self.cost_usd),
            cost_estimated: self.cost_estimated,
        }
    }
}

#[derive(Debug, Clone)]
struct CachedFileState {
    file_len: u64,
    mtime_ms: i64,
    parsed_offset: u64,
    accum: IncrementalAccum,
    snapshot: Option<ContextUsageSnapshot>,
}

#[derive(Debug, Clone)]
struct SessionBinding {
    cli_id: String,
    cwd_key: String,
    resume_id: Option<String>,
    path: PathBuf,
}

#[derive(Default)]
struct CacheInner {
    head_cache: HashMap<PathBuf, FileHeadMeta>,
    file_cache: HashMap<PathBuf, CachedFileState>,
    session_bindings: HashMap<u64, SessionBinding>,
}

#[derive(Clone, Default)]
pub struct ContextUsageCache {
    inner: Arc<Mutex<CacheInner>>,
}

impl ContextUsageCache {
    pub fn evict_session(&self, session_id: u64) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.session_bindings.remove(&session_id);
        }
    }

    /// Finds the log file behind a session the same way [`Self::query`] does.
    pub fn transcript_path(&self, home_dir: &Path, req: &ContextUsageRequest) -> Option<PathBuf> {
        self.query(home_dir, req);
        let guard = self.inner.lock().ok()?;
        guard.session_bindings.get(&req.session_id).map(|binding| binding.path.clone())
    }

    pub fn query(&self, home_dir: &Path, req: &ContextUsageRequest) -> ContextUsageSnapshot {
        let cli_id = req.cli_id.trim().to_ascii_lowercase();
        if !matches!(cli_id.as_str(), "codex" | "claude" | "antigravity" | "pi") {
            return ContextUsageSnapshot::unavailable(&cli_id);
        }

        let normalized_cwd = normalize_cwd_key(&req.cwd);
        let resume_id = req
            .resume_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let is_continue = matches!(req.mode.as_deref(), Some("continue") | Some("resume"));

        // Check existing session binding first.
        let mut target_file: Option<(PathBuf, u64, i64, Option<FileHeadMeta>)> = None;
        if req.session_id != 0 {
            let bound = self.inner.lock().ok().and_then(|g| {
                g.session_bindings.get(&req.session_id).and_then(|b| {
                    if b.cli_id == cli_id
                        && b.cwd_key == normalized_cwd
                        && b.resume_id == resume_id
                    {
                        Some(b.path.clone())
                    } else {
                        None
                    }
                })
            });
            if let Some(path) = bound {
                if let Some((len, mtime_ms)) = file_stat(&path) {
                    // Fast path: if unchanged and cached snapshot exists, return immediately.
                    if let Some(snap) = self.get_cached_snapshot_if_fresh(&path, len, mtime_ms) {
                        return snap;
                    }
                    let meta = self.get_head_meta(&cli_id, &path, len, mtime_ms);
                    target_file = Some((path, len, mtime_ms, meta));
                } else {
                    self.evict_session(req.session_id);
                }
            }
        }

        if target_file.is_none() {
            target_file = self.resolve_session_file(
                home_dir,
                &cli_id,
                &normalized_cwd,
                resume_id.as_deref(),
                req.started_at_ms,
                is_continue,
                req.session_id,
            );
        }

        let Some((path, len, mtime_ms, head_meta)) = target_file else {
            return ContextUsageSnapshot::unavailable(&cli_id);
        };

        // Fast path if unchanged and already parsed.
        if let Some(snap) = self.get_cached_snapshot_if_fresh(&path, len, mtime_ms) {
            self.bind_session(req.session_id, &cli_id, &normalized_cwd, &resume_id, &path);
            return snap;
        }

        let head = head_meta.or_else(|| self.get_head_meta(&cli_id, &path, len, mtime_ms));
        let session_ref = match cli_id.as_str() {
            "pi" => path.to_string_lossy().into_owned(),
            _ => head
                .as_ref()
                .map(|m| m.session_id.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| path.to_string_lossy().into_owned()),
        };

        let snapshot = match cli_id.as_str() {
            "codex" => self.parse_codex_file(&path, len, mtime_ms, &session_ref, head.as_ref()),
            "claude" => self.parse_incremental_file(
                "claude",
                "jsonl",
                &path,
                len,
                mtime_ms,
                &session_ref,
                head.as_ref(),
            ),
            "antigravity" => self.parse_incremental_file(
                "antigravity",
                "transcript",
                &path,
                len,
                mtime_ms,
                &session_ref,
                head.as_ref(),
            ),
            "pi" => self.parse_incremental_file(
                "pi",
                "jsonl",
                &path,
                len,
                mtime_ms,
                &session_ref,
                head.as_ref(),
            ),
            _ => ContextUsageSnapshot::unavailable(&cli_id),
        };

        // Bind session only once we have usage data or an explicit resumeId,
        // avoiding permanently sticking to an empty/unstarted stub file.
        if snapshot.available || resume_id.is_some() {
            self.bind_session(req.session_id, &cli_id, &normalized_cwd, &resume_id, &path);
        }

        snapshot
    }

    fn bind_session(
        &self,
        session_id: u64,
        cli_id: &str,
        cwd_key: &str,
        resume_id: &Option<String>,
        path: &Path,
    ) {
        if session_id == 0 {
            return;
        }
        if let Ok(mut guard) = self.inner.lock() {
            guard.session_bindings.insert(
                session_id,
                SessionBinding {
                    cli_id: cli_id.to_string(),
                    cwd_key: cwd_key.to_string(),
                    resume_id: resume_id.clone(),
                    path: path.to_path_buf(),
                },
            );
        }
    }

    fn get_cached_snapshot_if_fresh(
        &self,
        path: &Path,
        file_len: u64,
        mtime_ms: i64,
    ) -> Option<ContextUsageSnapshot> {
        let guard = self.inner.lock().ok()?;
        let cached = guard.file_cache.get(path)?;
        if cached.file_len == file_len && cached.mtime_ms == mtime_ms {
            cached.snapshot.clone()
        } else {
            None
        }
    }

    fn get_head_meta(
        &self,
        cli_id: &str,
        path: &Path,
        file_len: u64,
        mtime_ms: i64,
    ) -> Option<FileHeadMeta> {
        if let Ok(guard) = self.inner.lock() {
            if let Some(cached) = guard.head_cache.get(path) {
                // Re-read head only if metadata is still incomplete and the file grew.
                let model_settled = cli_id != "codex"
                    || cached.initial_model.is_some()
                    || cached.file_len >= CODEX_HEAD_BYTES as u64;
                let complete = !cached.session_id.is_empty()
                    && !cached.cwd_keys.is_empty()
                    && model_settled;
                if complete || (cached.file_len == file_len && cached.mtime_ms == mtime_ms) {
                    return Some(cached.clone());
                }
            }
        }

        let meta = match cli_id {
            "codex" => read_codex_head_meta(path, file_len, mtime_ms),
            "claude" => read_claude_head_meta(path, file_len, mtime_ms),
            "antigravity" => read_antigravity_head_meta(path, file_len, mtime_ms),
            "pi" => read_pi_head_meta(path, file_len, mtime_ms),
            _ => None,
        }?;

        if let Ok(mut guard) = self.inner.lock() {
            if guard.head_cache.len() >= MAX_HEAD_CACHE_ENTRIES {
                guard.head_cache.clear();
            }
            guard.head_cache.insert(path.to_path_buf(), meta.clone());
        }
        Some(meta)
    }

    fn resolve_session_file(
        &self,
        home_dir: &Path,
        cli_id: &str,
        normalized_cwd: &str,
        resume_id: Option<&str>,
        started_at_ms: i64,
        is_continue: bool,
        requesting_session_id: u64,
    ) -> Option<(PathBuf, u64, i64, Option<FileHeadMeta>)> {
        // Direct fast-path lookups when resume_id is provided.
        if let Some(rid) = resume_id {
            if cli_id == "antigravity" {
                for brain_sub in ["antigravity-cli", "antigravity"] {
                    let candidate = home_dir
                        .join(".gemini")
                        .join(brain_sub)
                        .join("brain")
                        .join(rid)
                        .join(".system_generated")
                        .join("logs")
                        .join("transcript.jsonl");
                    if let Some((len, mtime_ms)) = file_stat(&candidate) {
                        let meta = self.get_head_meta(cli_id, &candidate, len, mtime_ms);
                        return Some((candidate, len, mtime_ms, meta));
                    }
                }
            } else if cli_id == "pi" {
                let direct = PathBuf::from(rid);
                if direct.is_file() {
                    if let Some((len, mtime_ms)) = file_stat(&direct) {
                        let meta = self.get_head_meta(cli_id, &direct, len, mtime_ms);
                        return Some((direct, len, mtime_ms, meta));
                    }
                }
            }
        }

        let candidates = match cli_id {
            "codex" => collect_recent_jsonl(
                &home_dir.join(".codex").join("sessions"),
                4,
                MAX_SCAN_CANDIDATES,
                &[],
            ),
            "claude" => collect_recent_jsonl(
                &home_dir.join(".claude").join("projects"),
                3,
                MAX_SCAN_CANDIDATES,
                &["subagents"],
            ),
            "antigravity" => {
                let cli_brain = home_dir
                    .join(".gemini")
                    .join("antigravity-cli")
                    .join("brain");
                let cli_list = collect_antigravity_transcripts(&cli_brain, MAX_SCAN_CANDIDATES);
                if !cli_list.is_empty() {
                    cli_list
                } else {
                    collect_antigravity_transcripts(
                        &home_dir.join(".gemini").join("antigravity").join("brain"),
                        MAX_SCAN_CANDIDATES,
                    )
                }
            }
            "pi" => collect_recent_jsonl(
                &home_dir.join(".pi").join("agent").join("sessions"),
                3,
                MAX_SCAN_CANDIDATES,
                &[],
            ),
            _ => Vec::new(),
        };

        if candidates.is_empty() {
            return None;
        }

        // Exact resume_id match across candidates.
        if let Some(rid) = resume_id {
            let rid_lower = rid.to_ascii_lowercase();
            let rid_path_key = normalize_cwd_key(rid);
            for (path, len, mtime_ms) in &candidates {
                if cli_id == "pi" {
                    let p_key = normalize_cwd_key(&path.to_string_lossy());
                    let fname_match = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(|n| n.eq_ignore_ascii_case(rid))
                        .unwrap_or(false);
                    if p_key == rid_path_key || fname_match {
                        let meta = self.get_head_meta(cli_id, path, *len, *mtime_ms);
                        return Some((path.clone(), *len, *mtime_ms, meta));
                    }
                } else if cli_id == "codex" || cli_id == "claude" {
                    if let Some(fname) = path.file_name().and_then(|n| n.to_str()) {
                        if fname.to_ascii_lowercase().contains(&rid_lower) {
                            let meta = self.get_head_meta(cli_id, path, *len, *mtime_ms);
                            return Some((path.clone(), *len, *mtime_ms, meta));
                        }
                    }
                }
                if let Some(meta) = self.get_head_meta(cli_id, path, *len, *mtime_ms) {
                    if meta.session_id.eq_ignore_ascii_case(rid) {
                        return Some((path.clone(), *len, *mtime_ms, Some(meta)));
                    }
                }
            }
            return None;
        }

        if normalized_cwd.is_empty() {
            return None;
        }

        // Paths already bound to OTHER active sessions in AppState.
        let other_bound_paths: HashSet<PathBuf> = self
            .inner
            .lock()
            .ok()
            .map(|g| {
                g.session_bindings
                    .iter()
                    .filter(|(sid, b)| **sid != requesting_session_id && b.cli_id == cli_id)
                    .map(|(_, b)| b.path.clone())
                    .collect()
            })
            .unwrap_or_default();

        let cutoff_ms = started_at_ms.saturating_sub(SESSION_MATCH_GRACE_MS);
        let home_cwd_key = normalize_cwd_key(&home_dir.to_string_lossy());
        let requesting_home_dir = !home_cwd_key.is_empty() && normalized_cwd == home_cwd_key;

        struct ScoredCandidate {
            path: PathBuf,
            len: u64,
            mtime_ms: i64,
            meta: FileHeadMeta,
            already_bound_elsewhere: bool,
            start_after_cutoff: bool,
            start_distance: i64,
        }

        let mut matched: Vec<ScoredCandidate> = Vec::new();
        for (path, len, mtime_ms) in candidates {
            if !is_continue && started_at_ms > 0 && mtime_ms < cutoff_ms {
                // Candidates are sorted by mtime descending; older files cannot pass.
                break;
            }
            let Some(meta) = self.get_head_meta(cli_id, &path, len, mtime_ms) else {
                continue;
            };
            if meta.no_workspace && !requesting_home_dir {
                continue;
            }
            let cwd_matches = if meta.no_workspace && requesting_home_dir {
                true
            } else if meta.cwd_keys.is_empty() && cli_id == "antigravity" {
                antigravity_head_mentions_cwd(&path, normalized_cwd)
                    || (requesting_home_dir && !is_continue && started_at_ms > 0)
            } else {
                meta.cwd_keys.iter().any(|k| k == normalized_cwd)
            };
            if !cwd_matches {
                continue;
            }

            let effective_start = meta.started_at_ms.unwrap_or(mtime_ms);
            let start_after_cutoff = started_at_ms <= 0 || effective_start >= cutoff_ms;
            let start_distance = if started_at_ms > 0 {
                (effective_start - started_at_ms).abs()
            } else {
                0
            };

            matched.push(ScoredCandidate {
                already_bound_elsewhere: other_bound_paths.contains(&path),
                path,
                len,
                mtime_ms,
                meta,
                start_after_cutoff,
                start_distance,
            });
        }

        if matched.is_empty() {
            return None;
        }

        if is_continue || started_at_ms <= 0 {
            matched.sort_by(|a, b| {
                a.already_bound_elsewhere
                    .cmp(&b.already_bound_elsewhere)
                    .then_with(|| b.mtime_ms.cmp(&a.mtime_ms))
            });
        } else {
            // For new sessions:
            // 1. Prefer files not already claimed by another active session.
            // 2. Prefer files whose creation/header timestamp is >= startedAtMs - 15s.
            // 3. Among those, pick the one started closest to startedAtMs (disambiguates concurrent sessions in same cwd).
            // 4. Tie-break by newest mtime.
            matched.sort_by(|a, b| {
                a.already_bound_elsewhere
                    .cmp(&b.already_bound_elsewhere)
                    .then_with(|| b.start_after_cutoff.cmp(&a.start_after_cutoff))
                    .then_with(|| {
                        if a.start_after_cutoff && b.start_after_cutoff {
                            a.start_distance.cmp(&b.start_distance)
                        } else {
                            b.mtime_ms.cmp(&a.mtime_ms)
                        }
                    })
                    .then_with(|| b.mtime_ms.cmp(&a.mtime_ms))
            });
        }

        let best = matched.into_iter().next()?;
        Some((best.path, best.len, best.mtime_ms, Some(best.meta)))
    }

    fn parse_codex_file(
        &self,
        path: &Path,
        file_len: u64,
        mtime_ms: i64,
        session_ref: &str,
        head_meta: Option<&FileHeadMeta>,
    ) -> ContextUsageSnapshot {
        let mut parsed: Option<CodexTailData> = None;
        for &tail_size in CODEX_TAIL_STEPS {
            let (chunk, read_whole_file) = read_tail_chunk(path, file_len, tail_size);
            if chunk.is_empty() {
                // Nothing complete in this window: the last line is longer than `tail_size`, so
                // try the bigger window instead of giving up.
                if read_whole_file {
                    break;
                }
                continue;
            }
            let data = parse_codex_chunk(&chunk, read_whole_file);
            let found_tokens = data.has_token_count;
            parsed = Some(data);
            if found_tokens || read_whole_file {
                break;
            }
        }

        let Some(data) = parsed else {
            return ContextUsageSnapshot::unavailable("codex");
        };

        let model = data
            .model
            .or_else(|| head_meta.and_then(|m| m.initial_model.clone()));

        let snapshot = if !data.has_token_count {
            ContextUsageSnapshot {
                available: false,
                cli_id: "codex".to_string(),
                source: "jsonl".to_string(),
                session_ref: session_ref.to_string(),
                model,
                context_tokens: None,
                context_window: None,
                percent: None,
                window_estimated: false,
                input_tokens: None,
                cache_read_tokens: None,
                cache_write_tokens: None,
                output_tokens: None,
                reasoning_tokens: None,
                total_tokens: None,
                total_input_tokens: None,
                total_output_tokens: None,
                turns: None,
                rate_limit_used_percent: data.rate_limit_used_percent,
                rate_limit_resets_at: data.rate_limit_resets_at,
                updated_at_ms: data.updated_at_ms.unwrap_or(mtime_ms),
                stats: UsageStats::default(),
            }
        } else {
            let (context_window, window_estimated) = match data.model_context_window {
                Some(w) if w > 0 => (Some(w), false),
                _ => {
                    let inferred = model.as_deref().and_then(lookup_model_context_window);
                    (inferred, inferred.is_some())
                }
            };
            let percent = compute_percent(data.context_tokens, context_window);
            let latest_prompt = data
                .input_tokens
                .unwrap_or(0)
                .saturating_add(data.cache_read_tokens.unwrap_or(0));
            let total_cost = data.total_input_tokens.and_then(|total_in| {
                let price = lookup_model_price(model.as_deref()?)?;
                let cached = data.total_cached_input_tokens;
                let written = data.total_cache_write_tokens;
                let uncached = total_in.saturating_sub(cached).saturating_sub(written);
                Some(price.cost(uncached, cached, written, data.total_output_tokens.unwrap_or(0)))
            });
            let stats = UsageStats {
                cache_hit_percent: compute_percent(data.cache_read_tokens, Some(latest_prompt)),
                total_cache_hit_percent: data.total_input_tokens.and_then(|total_in| {
                    compute_percent(Some(data.total_cached_input_tokens), Some(total_in))
                }),
                total_cache_read_tokens: data
                    .total_input_tokens
                    .is_some()
                    .then_some(data.total_cached_input_tokens),
                total_cache_write_tokens: (data.total_input_tokens.is_some()
                    && data.total_cache_write_tokens > 0)
                    .then_some(data.total_cache_write_tokens),
                output_tokens_per_sec: data.latest_output_tps,
                avg_output_tokens_per_sec: data
                    .whole_file
                    .then(|| tokens_per_sec(data.timed_output_tokens, data.timed_duration_ms))
                    .flatten(),
                latest_duration_ms: data.latest_duration_ms,
                total_duration_ms: (data.whole_file && data.timed_duration_ms > 0)
                    .then_some(data.timed_duration_ms),
                started_at_ms: head_meta
                    .and_then(|m| m.started_at_ms)
                    .or(data.first_ts_ms),
                cost_estimated: total_cost.is_some(),
                cost_usd: total_cost,
            };
            ContextUsageSnapshot {
                available: true,
                cli_id: "codex".to_string(),
                source: "jsonl".to_string(),
                session_ref: session_ref.to_string(),
                model,
                context_tokens: data.context_tokens,
                context_window,
                percent,
                window_estimated,
                input_tokens: data.input_tokens,
                cache_read_tokens: data.cache_read_tokens,
                cache_write_tokens: data.cache_write_tokens,
                output_tokens: data.output_tokens,
                reasoning_tokens: data.reasoning_tokens,
                total_tokens: data.total_tokens,
                total_input_tokens: data.total_input_tokens,
                total_output_tokens: data.total_output_tokens,
                turns: data.turns,
                rate_limit_used_percent: data.rate_limit_used_percent,
                rate_limit_resets_at: data.rate_limit_resets_at,
                updated_at_ms: data.updated_at_ms.unwrap_or(mtime_ms),
                stats,
            }
        };

        self.store_file_cache(
            path,
            CachedFileState {
                file_len,
                mtime_ms,
                parsed_offset: file_len,
                accum: IncrementalAccum::default(),
                snapshot: Some(snapshot.clone()),
            },
        );

        snapshot
    }

    #[allow(clippy::too_many_arguments)]
    fn parse_incremental_file(
        &self,
        cli_id: &str,
        source: &str,
        path: &Path,
        file_len: u64,
        mtime_ms: i64,
        session_ref: &str,
        head_meta: Option<&FileHeadMeta>,
    ) -> ContextUsageSnapshot {
        let prev = self
            .inner
            .lock()
            .ok()
            .and_then(|g| g.file_cache.get(path).cloned());

        let (mut accum, start_offset) = match prev {
            Some(c) if c.parsed_offset <= file_len => (c.accum, c.parsed_offset),
            _ => {
                let mut fresh = IncrementalAccum::default();
                if let Some(m) = head_meta.and_then(|h| h.initial_model.clone()) {
                    fresh.model = Some(m);
                }
                if file_len > FULL_SCAN_MAX_BYTES {
                    fresh.partial_history = true;
                    (fresh, file_len.saturating_sub(LARGE_FILE_TAIL_BYTES))
                } else {
                    (fresh, 0)
                }
            }
        };

        let new_offset = read_and_fold_lines(path, start_offset, cli_id, &mut accum);
        if let Some((start_ms, output, _)) = accum.open_planner_response.take() {
            // The newest response is the last complete line, so the file was written when it ended.
            record_antigravity_timing(&mut accum, output, mtime_ms - start_ms);
        }

        let snapshot = if !accum.has_usage {
            ContextUsageSnapshot {
                available: false,
                cli_id: cli_id.to_string(),
                source: source.to_string(),
                session_ref: session_ref.to_string(),
                model: accum.model.clone(),
                context_tokens: None,
                context_window: None,
                percent: None,
                window_estimated: false,
                input_tokens: None,
                cache_read_tokens: None,
                cache_write_tokens: None,
                output_tokens: None,
                reasoning_tokens: None,
                total_tokens: None,
                total_input_tokens: None,
                total_output_tokens: None,
                turns: None,
                rate_limit_used_percent: None,
                rate_limit_resets_at: None,
                updated_at_ms: accum.latest_ts_ms.unwrap_or(mtime_ms),
                stats: UsageStats::default(),
            }
        } else {
            let (context_window, window_estimated) = match accum.explicit_context_window {
                Some(w) if w > 0 => (Some(w), false),
                _ => {
                    let inferred = accum
                        .model
                        .as_deref()
                        .and_then(lookup_model_context_window);
                    (inferred, inferred.is_some())
                }
            };
            let percent = compute_percent(accum.latest_context_tokens, context_window);
            ContextUsageSnapshot {
                available: true,
                cli_id: cli_id.to_string(),
                source: source.to_string(),
                session_ref: session_ref.to_string(),
                model: accum.model.clone(),
                context_tokens: accum.latest_context_tokens,
                context_window,
                percent,
                window_estimated,
                input_tokens: accum.latest_input_tokens,
                cache_read_tokens: accum.latest_cache_read_tokens,
                cache_write_tokens: accum.latest_cache_write_tokens,
                output_tokens: accum.latest_output_tokens,
                reasoning_tokens: accum.latest_reasoning_tokens,
                total_tokens: (!accum.partial_history).then_some(accum.total_tokens),
                total_input_tokens: (!accum.partial_history).then_some(accum.total_input_tokens),
                total_output_tokens: (!accum.partial_history).then_some(accum.total_output_tokens),
                turns: (!accum.partial_history && accum.turns > 0).then_some(accum.turns),
                rate_limit_used_percent: None,
                rate_limit_resets_at: None,
                updated_at_ms: accum.latest_ts_ms.unwrap_or(mtime_ms),
                stats: accum.stats(head_meta.and_then(|h| h.started_at_ms)),
            }
        };

        self.store_file_cache(
            path,
            CachedFileState {
                file_len,
                mtime_ms,
                parsed_offset: new_offset,
                accum,
                snapshot: Some(snapshot.clone()),
            },
        );

        snapshot
    }

    fn store_file_cache(&self, path: &Path, state: CachedFileState) {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.file_cache.len() >= MAX_FILE_CACHE_ENTRIES
                && !guard.file_cache.contains_key(path)
            {
                // Evict oldest mtime entry to stay bounded.
                if let Some(oldest_key) = guard
                    .file_cache
                    .iter()
                    .min_by_key(|(_, v)| v.mtime_ms)
                    .map(|(k, _)| k.clone())
                {
                    guard.file_cache.remove(&oldest_key);
                }
            }
            guard.file_cache.insert(path.to_path_buf(), state);
        }
    }
}

fn watch_root_dir(home_dir: &Path, cli_id: &str) -> Option<PathBuf> {
    match cli_id {
        "codex" => Some(home_dir.join(".codex").join("sessions")),
        "claude" => Some(home_dir.join(".claude").join("projects")),
        "pi" => Some(home_dir.join(".pi").join("agent").join("sessions")),
        "antigravity" => {
            let cli_brain = home_dir
                .join(".gemini")
                .join("antigravity-cli")
                .join("brain");
            if cli_brain.is_dir() {
                Some(cli_brain)
            } else {
                let ide_brain = home_dir.join(".gemini").join("antigravity").join("brain");
                if ide_brain.is_dir() {
                    Some(ide_brain)
                } else {
                    Some(cli_brain)
                }
            }
        }
        _ => None,
    }
}

fn snapshots_meaningfully_equal(a: &ContextUsageSnapshot, b: &ContextUsageSnapshot) -> bool {
    if !a.available && !b.available {
        return a.cli_id == b.cli_id
            && a.session_ref == b.session_ref
            && a.model == b.model;
    }
    a.available == b.available
        && a.cli_id == b.cli_id
        && a.source == b.source
        && a.session_ref == b.session_ref
        && a.model == b.model
        && a.context_tokens == b.context_tokens
        && a.context_window == b.context_window
        && a.percent == b.percent
        && a.window_estimated == b.window_estimated
        && a.input_tokens == b.input_tokens
        && a.cache_read_tokens == b.cache_read_tokens
        && a.cache_write_tokens == b.cache_write_tokens
        && a.output_tokens == b.output_tokens
        && a.reasoning_tokens == b.reasoning_tokens
        && a.total_tokens == b.total_tokens
        && a.total_input_tokens == b.total_input_tokens
        && a.total_output_tokens == b.total_output_tokens
        && a.turns == b.turns
        && a.rate_limit_used_percent == b.rate_limit_used_percent
        && a.rate_limit_resets_at == b.rate_limit_resets_at
        && a.stats == b.stats
}

#[cfg(windows)]
struct DirChangeWatch {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
impl DirChangeWatch {
    fn open(dir: &Path) -> Option<Self> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
        use windows_sys::Win32::Storage::FileSystem::{
            FindFirstChangeNotificationW, FILE_NOTIFY_CHANGE_DIR_NAME,
            FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
            FILE_NOTIFY_CHANGE_SIZE,
        };

        if !dir.is_dir() {
            return None;
        }
        let wide: Vec<u16> = dir
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let flags = FILE_NOTIFY_CHANGE_FILE_NAME
            | FILE_NOTIFY_CHANGE_DIR_NAME
            | FILE_NOTIFY_CHANGE_SIZE
            | FILE_NOTIFY_CHANGE_LAST_WRITE;
        let handle = unsafe { FindFirstChangeNotificationW(wide.as_ptr(), 1, flags) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self { handle })
        }
    }

    /// `Some(true)` when a change was signalled, `Some(false)` on timeout, and `None` when the
    /// watch cannot be re-armed (its directory was deleted or recreated). A handle left signalled
    /// would turn the poll loop into a busy loop, so callers drop the watch on `None`.
    fn wait(&self, timeout_ms: u32) -> Option<bool> {
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::Storage::FileSystem::FindNextChangeNotification;
        use windows_sys::Win32::System::Threading::WaitForSingleObject;

        let signaled = unsafe { WaitForSingleObject(self.handle, timeout_ms) } == WAIT_OBJECT_0;
        if signaled && unsafe { FindNextChangeNotification(self.handle) } == 0 {
            return None;
        }
        Some(signaled)
    }
}

#[cfg(windows)]
impl Drop for DirChangeWatch {
    fn drop(&mut self) {
        use windows_sys::Win32::Storage::FileSystem::FindCloseChangeNotification;
        unsafe {
            FindCloseChangeNotification(self.handle);
        }
    }
}

#[derive(Default)]
pub struct ContextUsageWatcher {
    generation: Arc<AtomicU64>,
    watched_session_id: Arc<AtomicU64>,
}

impl ContextUsageWatcher {
    pub fn watch(
        &self,
        app: AppHandle,
        cache: ContextUsageCache,
        home_dir: PathBuf,
        req: ContextUsageRequest,
    ) {
        let cli_id = req.cli_id.trim().to_ascii_lowercase();
        if req.session_id == 0
            || !matches!(cli_id.as_str(), "codex" | "claude" | "antigravity" | "pi")
        {
            self.stop();
            return;
        }

        let my_gen = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        self.watched_session_id
            .store(req.session_id, Ordering::Release);
        let generation = Arc::clone(&self.generation);

        std::thread::spawn(move || {
            let mut last_emitted: Option<ContextUsageSnapshot> = None;
            let emit_if_changed = |snap: ContextUsageSnapshot,
                                   last: &mut Option<ContextUsageSnapshot>| {
                let same = last
                    .as_ref()
                    .map(|prev| snapshots_meaningfully_equal(prev, &snap))
                    .unwrap_or(false);
                if !same {
                    let _ = app.emit(
                        "motion:context-usage",
                        serde_json::json!({
                            "sessionId": req.session_id,
                            "snapshot": &snap,
                        }),
                    );
                    *last = Some(snap);
                }
            };

            // Initial immediate emit so the UI hydrates right away.
            if generation.load(Ordering::Acquire) != my_gen {
                return;
            }
            let initial = cache.query(&home_dir, &req);
            emit_if_changed(initial, &mut last_emitted);

            let root_dir = watch_root_dir(&home_dir, &cli_id);
            #[cfg(windows)]
            let mut watcher = root_dir.as_deref().and_then(DirChangeWatch::open);

            while generation.load(Ordering::Acquire) == my_gen {
                #[cfg(windows)]
                {
                    if watcher.is_none() {
                        if let Some(dir) = root_dir.as_deref() {
                            watcher = DirChangeWatch::open(dir);
                        }
                    }
                    let signaled = watcher.as_ref().and_then(|w| w.wait(280));
                    match signaled {
                        // Brief coalesce window for multi-line JSONL flushes.
                        Some(true) => std::thread::sleep(Duration::from_millis(45)),
                        Some(false) => {}
                        // No watch (or a broken one): re-open it on the next iteration.
                        None => {
                            watcher = None;
                            std::thread::sleep(Duration::from_millis(320));
                        }
                    }
                }
                #[cfg(not(windows))]
                {
                    std::thread::sleep(Duration::from_millis(300));
                }

                if generation.load(Ordering::Acquire) != my_gen {
                    break;
                }
                let snap = cache.query(&home_dir, &req);
                emit_if_changed(snap, &mut last_emitted);
            }
        });
    }

    pub fn stop(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
        self.watched_session_id.store(0, Ordering::Release);
    }

    pub fn stop_if_session(&self, session_id: u64) {
        if session_id != 0
            && self.watched_session_id.load(Ordering::Acquire) == session_id
        {
            self.stop();
        }
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn compute_percent(context_tokens: Option<u64>, context_window: Option<u64>) -> Option<f64> {
    let used = context_tokens?;
    let window = context_window?;
    if window == 0 {
        return None;
    }
    let raw = (used as f64 / window as f64) * 100.0;
    let clamped = raw.clamp(0.0, 100.0);
    Some((clamped * 10.0).round() / 10.0)
}

pub fn normalize_cwd_key(raw: &str) -> String {
    let trimmed = raw
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
        .trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let stripped = trimmed
        .strip_prefix(r"\\?\")
        .or_else(|| trimmed.strip_prefix("//?/"))
        .unwrap_or(trimmed);
    let unified = stripped.replace('/', "\\");
    let mut normalized = PathBuf::new();
    for comp in Path::new(&unified).components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    let mut out = normalized.to_string_lossy().into_owned();
    while out.len() > 3 && out.ends_with('\\') {
        out.pop();
    }
    // Handle Unix-like root `/` vs trailing slash in cross-platform tests.
    if out.len() > 1 && out.ends_with('\\') && !out.ends_with(":\\") {
        out.pop();
    }
    out.to_ascii_lowercase()
}

pub fn lookup_model_context_window(model: &str) -> Option<u64> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or(&lower).trim();
    if base.is_empty() {
        return None;
    }

    // Explicit 1M context markers (e.g. claude-sonnet-4[1m], claude-opus-4-6-1m).
    if base.contains("[1m]")
        || base.contains("-1m")
        || base.contains("_1m")
        || base.contains(" 1m")
        || base.ends_with("1m")
    {
        return Some(1_000_000);
    }

    // Claude family
    if base.contains("claude") {
        if base.contains("opus")
            || base.contains("sonnet")
            || base.contains("haiku")
            || base.contains("claude-3")
            || base.contains("claude-4")
        {
            return Some(200_000);
        }
    }

    // Gemini family (including Antigravity gemini-4-neon / gemini-4-hydrogen)
    if base.contains("gemini") {
        if base.contains("1.5-pro") || base.contains("1.5_pro") {
            return Some(2_000_000);
        }
        if base.contains("2.5")
            || base.contains("2.0")
            || base.contains("1.5")
            || base.contains("gemini-3")
            || base.contains("gemini-4")
            || base.contains("neon")
            || base.contains("hydrogen")
            || base.contains("flash")
            || base.contains("pro")
        {
            return Some(1_000_000);
        }
    }

    // OpenAI GPT / o-series / Codex models
    if base.starts_with("gpt-5") || base.contains("gpt-5") {
        return Some(400_000);
    }
    if base.starts_with("gpt-4.1") || base.contains("gpt-4.1") {
        return Some(1_047_576);
    }
    if base.starts_with("gpt-4o") || base.starts_with("gpt-4-turbo") {
        return Some(128_000);
    }
    if base.starts_with("o3")
        || base.starts_with("o4")
        || base.starts_with("o1")
        || base.starts_with("codex")
        || base.contains("-codex")
    {
        return Some(200_000);
    }

    // DeepSeek
    if base.contains("deepseek") {
        return Some(128_000);
    }

    // Qwen
    if base.contains("qwen") {
        if base.contains("qwen-long") || base.contains("qwen-turbo") {
            return Some(1_000_000);
        }
        if base.contains("qwen3-coder") {
            return Some(262_144);
        }
        return Some(131_072);
    }

    // Kimi / Moonshot
    if base.contains("kimi") || base.contains("moonshot") {
        if base.contains("kimi-k2") {
            return Some(262_144);
        }
        if base.contains("32k") {
            return Some(32_768);
        }
        if base.contains("8k") {
            return Some(8_192);
        }
        return Some(131_072);
    }

    // GLM (Zhipu)
    if base.contains("glm-") || base.starts_with("glm") {
        if base.contains("glm-5")
            || base.contains("glm-4.5")
            || base.contains("glm-4.6")
            || base.contains("glm-4.7")
        {
            return Some(200_000);
        }
        if base.contains("glm-4") {
            return Some(128_000);
        }
    }

    // MiniMax
    if base.contains("minimax") {
        if base.contains("01") {
            return Some(1_000_000);
        }
        return Some(204_800);
    }

    None
}

/// USD per million tokens, standard tier, short-context rates.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ModelPrice {
    input: f64,
    output: f64,
    cache_read: f64,
    /// `None` when the provider does not bill cache writes separately.
    cache_write: Option<f64>,
}

impl ModelPrice {
    fn cost(&self, uncached: u64, cache_read: u64, cache_write: u64, output: u64) -> f64 {
        let per_token =
            |tokens: u64, usd_per_million: f64| tokens as f64 * usd_per_million / 1_000_000.0;
        per_token(uncached, self.input)
            + per_token(cache_read, self.cache_read)
            + per_token(cache_write, self.cache_write.unwrap_or(self.input))
            + per_token(output, self.output)
    }
}

const fn price(input: f64, output: f64, cache_read: f64, cache_write: Option<f64>) -> ModelPrice {
    ModelPrice { input, output, cache_read, cache_write }
}

/// List prices checked on 2026-11-30 against platform.claude.com/docs/en/about-claude/pricing,
/// developers.openai.com/api/docs/pricing and aistudio.google.com/docs/pricing.
/// Keys use `-` for `.`; the first key contained in the model name wins, so more specific
/// names come first (`gpt-5-4-mini` before `gpt-5-4`).
/// A key only matches when the name does not continue with another version number, so an
/// unlisted `gpt-5-3` stays unpriced instead of borrowing the `gpt-5` rate.
const MODEL_PRICES: &[(&str, ModelPrice)] = &[
    ("claude-opus-5-5", price(4.0, 20.0, 0.20, Some(5.0))),
    ("claude-opus-5", price(5.0, 25.0, 0.50, Some(6.25))),
    ("claude-opus-4-8", price(5.0, 25.0, 0.50, Some(6.25))),
    ("claude-opus-4-7", price(5.0, 25.0, 0.50, Some(6.25))),
    ("claude-opus-4-6", price(5.0, 25.0, 0.50, Some(6.25))),
    ("claude-opus-4-5", price(5.0, 25.0, 0.50, Some(6.25))),
    ("claude-sonnet-5-5", price(2.0, 10.0, 0.10, Some(2.5))),
    ("claude-sonnet-5", price(2.0, 10.0, 0.20, Some(2.5))),
    ("claude-sonnet-4-6", price(3.0, 15.0, 0.30, Some(3.75))),
    ("claude-sonnet-4-5", price(3.0, 15.0, 0.30, Some(3.75))),
    ("claude-sonnet-4", price(3.0, 15.0, 0.30, Some(3.75))),
    // Haiku 5.5 rate for prompts up to 100K tokens.
    ("claude-haiku-5-5", price(0.10, 0.50, 0.01, Some(0.125))),
    ("claude-haiku-4-5", price(1.0, 5.0, 0.10, Some(1.25))),
    ("gpt-6-2-astra", price(8.0, 40.0, 0.40, Some(10.0))),
    ("gpt-6-2-sol", price(2.0, 10.0, 0.10, Some(2.5))),
    ("gpt-6-1-sol", price(2.0, 10.0, 0.10, Some(2.5))),
    ("gpt-6-1-terra", price(1.0, 5.0, 0.05, Some(1.25))),
    ("gpt-6-astra", price(10.0, 50.0, 1.0, Some(12.5))),
    ("gpt-6-sol", price(2.0, 10.0, 0.20, Some(2.5))),
    ("gpt-6-luna", price(0.10, 0.50, 0.01, Some(0.125))),
    ("gpt-5-6-sol", price(4.0, 20.0, 0.40, Some(5.0))),
    ("gpt-5-6-terra", price(2.0, 12.0, 0.20, Some(2.5))),
    ("gpt-5-6-luna", price(0.20, 1.20, 0.02, Some(0.25))),
    ("gpt-5-5", price(5.0, 30.0, 0.50, None)),
    ("gpt-5-4-mini", price(0.75, 4.50, 0.075, None)),
    ("gpt-5-4-nano", price(0.20, 1.25, 0.02, None)),
    ("gpt-5-4", price(2.5, 15.0, 0.25, None)),
    ("gpt-5-2", price(1.75, 14.0, 0.175, None)),
    ("gpt-5-1", price(1.25, 10.0, 0.125, None)),
    ("gpt-5-mini", price(0.25, 2.0, 0.025, None)),
    ("gpt-5-nano", price(0.05, 0.40, 0.005, None)),
    ("gpt-5", price(1.25, 10.0, 0.125, None)),
    // Carbon and Argon rates effective 2026-12-01.
    ("gemini-4-carbon", price(4.0, 20.0, 0.20, None)),
    ("gemini-4-argon", price(4.0, 20.0, 0.20, None)),
    ("gemini-4-neon", price(3.0, 15.0, 0.15, None)),
    ("gemini-4-hydrogen", price(1.5, 7.5, 0.075, None)),
    ("gemini-3-8-flash", price(0.75, 3.75, 0.075, None)),
    ("gemini-3-6-flash", price(0.75, 3.75, 0.075, None)),
    ("gemini-3-5-flash-lite", price(0.30, 2.50, 0.03, None)),
];

pub fn lookup_model_price(model: &str) -> Option<ModelPrice> {
    let lower = model.trim().to_ascii_lowercase();
    let base = lower.rsplit('/').next().unwrap_or(&lower).replace(['.', '_'], "-");
    let matches_key = |key: &str| {
        base.match_indices(key).any(|(start, _)| {
            let rest = &base[start + key.len()..];
            let Some(segment) = rest.strip_prefix('-') else {
                return !rest.starts_with(|c: char| c.is_ascii_alphanumeric());
            };
            let segment = segment.split('-').next().unwrap_or("");
            // Date snapshots such as `-20251101` keep the base model's price.
            !segment.chars().all(|c| c.is_ascii_digit()) || segment.len() >= 6
        })
    };
    MODEL_PRICES
        .iter()
        .find(|(key, _)| matches_key(key))
        .map(|(_, price)| *price)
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

fn file_stat(path: &Path) -> Option<(u64, i64)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some((meta.len(), mtime_ms))
}

fn file_created_ms(path: &Path) -> Option<i64> {
    let meta = fs::metadata(path).ok()?;
    meta.created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
}

fn collect_recent_jsonl(
    root_dir: &Path,
    max_depth: usize,
    limit: usize,
    skip_dirs: &[&str],
) -> Vec<(PathBuf, u64, i64)> {
    fn walk(
        dir: &Path,
        depth: usize,
        max_depth: usize,
        skip_dirs: &[&str],
        found: &mut Vec<(PathBuf, u64, i64)>,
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
                    if skip_dirs.iter().any(|s| s.eq_ignore_ascii_case(name)) {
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
                if let Some((len, mtime_ms)) = file_stat(&path) {
                    found.push((path, len, mtime_ms));
                }
            }
        }
    }

    let mut found = Vec::new();
    walk(root_dir, 0, max_depth, skip_dirs, &mut found);
    found.sort_by(|a, b| b.2.cmp(&a.2));
    found.truncate(limit);
    found
}

fn collect_antigravity_transcripts(brain_dir: &Path, limit: usize) -> Vec<(PathBuf, u64, i64)> {
    let Ok(entries) = fs::read_dir(brain_dir) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let transcript = entry
            .path()
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        if let Some((len, mtime_ms)) = file_stat(&transcript) {
            found.push((transcript, len, mtime_ms));
        }
    }
    found.sort_by(|a, b| b.2.cmp(&a.2));
    found.truncate(limit);
    found
}

fn read_head_bytes(path: &Path, max_bytes: usize) -> String {
    let Ok(mut file) = File::open(path) else {
        return String::new();
    };
    let mut buf = vec![0u8; max_bytes];
    let Ok(n) = file.read(&mut buf) else {
        return String::new();
    };
    buf.truncate(n);
    String::from_utf8_lossy(&buf).into_owned()
}

fn read_first_line_and_head(path: &Path, extra_bytes: usize) -> Vec<String> {
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    let mut reader = BufReader::new(file);
    let mut lines = Vec::new();

    // First line can be large (session_meta with instructions), read in full up to 2 MiB.
    let mut first = Vec::new();
    let mut limited_first = (&mut reader).take(2 * 1024 * 1024);
    match limited_first.read_until(b'\n', &mut first) {
        Ok(0) | Err(_) => return lines,
        Ok(_) => {
            while matches!(first.last(), Some(b'\n' | b'\r')) {
                first.pop();
            }
            lines.push(String::from_utf8_lossy(&first).into_owned());
        }
    }

    let mut remaining = extra_bytes;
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

fn read_tail_chunk(path: &Path, file_len: u64, max_bytes: usize) -> (String, bool) {
    let Ok(mut file) = File::open(path) else {
        return (String::new(), false);
    };
    let max_u64 = max_bytes as u64;
    let read_whole = file_len <= max_u64;
    let start = if read_whole { 0 } else { file_len - max_u64 };
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return (String::new(), false);
    }
    let mut buf = Vec::with_capacity(file_len.min(max_u64) as usize);
    if file.read_to_end(&mut buf).is_err() {
        return (String::new(), false);
    }
    // If we sought into the middle of a line, discard the partial first line.
    if !read_whole {
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            buf.drain(..=pos);
        } else {
            return (String::new(), false);
        }
    }
    (String::from_utf8_lossy(&buf).into_owned(), read_whole)
}

fn read_codex_head_meta(path: &Path, file_len: u64, mtime_ms: i64) -> Option<FileHeadMeta> {
    let lines = read_first_line_and_head(path, CODEX_HEAD_BYTES);
    if lines.is_empty() {
        return None;
    }
    let mut session_id = String::new();
    let mut cwd_keys = Vec::new();
    let mut started_at_ms = None;
    let mut initial_model = None;

    for line in &lines {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        let payload = obj.get("payload");
        if kind == "session_meta" {
            if let Some(p) = payload {
                if session_id.is_empty() {
                    if let Some(id) = p
                        .get("id")
                        .and_then(Value::as_str)
                        .or_else(|| p.get("session_id").and_then(Value::as_str))
                    {
                        if !id.is_empty() {
                            session_id = id.to_string();
                        }
                    }
                }
                if cwd_keys.is_empty() {
                    if let Some(cwd) = p.get("cwd").and_then(Value::as_str) {
                        let key = normalize_cwd_key(cwd);
                        if !key.is_empty() {
                            cwd_keys.push(key);
                        }
                    }
                }
                if started_at_ms.is_none() {
                    started_at_ms = parse_timestamp_ms(
                        p.get("timestamp")
                            .and_then(Value::as_str)
                            .or_else(|| obj.get("timestamp").and_then(Value::as_str)),
                    );
                }
                if initial_model.is_none() {
                    if let Some(m) = p.get("model").and_then(Value::as_str) {
                        if !m.trim().is_empty() {
                            initial_model = Some(m.trim().to_string());
                        }
                    }
                }
            }
        } else if kind == "turn_context" {
            if let Some(p) = payload {
                if cwd_keys.is_empty() {
                    if let Some(cwd) = p.get("cwd").and_then(Value::as_str) {
                        let key = normalize_cwd_key(cwd);
                        if !key.is_empty() {
                            cwd_keys.push(key);
                        }
                    }
                }
                if initial_model.is_none() {
                    if let Some(m) = extract_codex_turn_model(p) {
                        initial_model = Some(m);
                    }
                }
            }
        }
        if !session_id.is_empty() && !cwd_keys.is_empty() && initial_model.is_some() {
            break;
        }
    }

    if started_at_ms.is_none() {
        started_at_ms = file_created_ms(path);
    }

    Some(FileHeadMeta {
        file_len,
        mtime_ms,
        session_id,
        cwd_keys,
        no_workspace: false,
        started_at_ms,
        initial_model,
    })
}

fn read_claude_head_meta(path: &Path, file_len: u64, mtime_ms: i64) -> Option<FileHeadMeta> {
    let head = read_head_bytes(path, 64 * 1024);
    if head.is_empty() {
        return None;
    }
    let mut session_id = String::new();
    let mut cwd_keys = Vec::new();
    let mut started_at_ms = None;

    for line in head.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if session_id.is_empty() {
            if let Some(s) = obj.get("sessionId").and_then(Value::as_str) {
                if !s.is_empty() {
                    session_id = s.to_string();
                }
            }
        }
        if cwd_keys.is_empty() {
            if let Some(c) = obj.get("cwd").and_then(Value::as_str) {
                let key = normalize_cwd_key(c);
                if !key.is_empty() {
                    cwd_keys.push(key);
                }
            }
        }
        if started_at_ms.is_none() {
            started_at_ms = parse_timestamp_ms(obj.get("timestamp").and_then(Value::as_str));
        }
        if !session_id.is_empty() && !cwd_keys.is_empty() && started_at_ms.is_some() {
            break;
        }
    }

    if session_id.is_empty() {
        if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
            session_id = stem.to_string();
        }
    }
    if started_at_ms.is_none() {
        started_at_ms = file_created_ms(path);
    }

    Some(FileHeadMeta {
        file_len,
        mtime_ms,
        session_id,
        cwd_keys,
        no_workspace: false,
        started_at_ms,
        initial_model: None,
    })
}

fn read_pi_head_meta(path: &Path, file_len: u64, mtime_ms: i64) -> Option<FileHeadMeta> {
    let head = read_head_bytes(path, 32 * 1024);
    if head.is_empty() {
        return None;
    }
    let mut session_id = String::new();
    let mut cwd_keys = Vec::new();
    let mut started_at_ms = None;
    let mut initial_model = None;

    for line in head.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        if kind == "session" {
            if let Some(id) = obj.get("id").and_then(Value::as_str) {
                if !id.is_empty() {
                    session_id = id.to_string();
                }
            }
            if let Some(cwd) = obj.get("cwd").and_then(Value::as_str) {
                let key = normalize_cwd_key(cwd);
                if !key.is_empty() {
                    cwd_keys.push(key);
                }
            }
            if started_at_ms.is_none() {
                started_at_ms = parse_timestamp_ms(obj.get("timestamp").and_then(Value::as_str));
            }
        } else if kind == "model_change" && initial_model.is_none() {
            if let Some(m) = obj
                .get("modelId")
                .and_then(Value::as_str)
                .or_else(|| obj.get("model").and_then(Value::as_str))
            {
                if !m.trim().is_empty() {
                    initial_model = Some(m.trim().to_string());
                }
            }
        }
        if !cwd_keys.is_empty() && !session_id.is_empty() && initial_model.is_some() {
            break;
        }
    }

    if started_at_ms.is_none() {
        started_at_ms = file_created_ms(path);
    }

    Some(FileHeadMeta {
        file_len,
        mtime_ms,
        session_id,
        cwd_keys,
        no_workspace: false,
        started_at_ms,
        initial_model,
    })
}

fn read_antigravity_head_meta(path: &Path, file_len: u64, mtime_ms: i64) -> Option<FileHeadMeta> {
    // Path shape: <brain>/<id>/.system_generated/logs/transcript.jsonl
    let session_id = path
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .and_then(Path::file_name)
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();

    let head = read_head_bytes(path, 64 * 1024);
    if head.is_empty() {
        return None;
    }

    let mut cwd_keys = Vec::new();
    let mut no_workspace = false;
    let mut started_at_ms = None;

    for line in head.lines().take(20) {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if started_at_ms.is_none() {
            started_at_ms = parse_timestamp_ms(
                obj.get("created_at")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("timestamp").and_then(Value::as_str)),
            );
        }
        if let Some(content) = obj.get("content").and_then(Value::as_str) {
            if content.contains("无活动项目工作区") {
                no_workspace = true;
            }
            extract_antigravity_workspaces_from_text(content, &mut cwd_keys);
        }
    }

    if started_at_ms.is_none() {
        started_at_ms = file_created_ms(path);
    }

    let no_workspace = no_workspace && cwd_keys.is_empty();
    Some(FileHeadMeta {
        file_len,
        mtime_ms,
        session_id,
        cwd_keys,
        no_workspace,
        started_at_ms,
        initial_model: None,
    })
}

fn push_unique_cwd(out: &mut Vec<String>, raw: &str) {
    let key = normalize_cwd_key(raw);
    if !key.is_empty() && !out.iter().any(|existing| existing == &key) {
        out.push(key);
    }
}

fn extract_antigravity_workspaces_from_text(text: &str, out: &mut Vec<String>) {
    let mut in_active_workspaces = false;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.starts_with("Active Workspaces:") {
            in_active_workspaces = true;
            let rest = line.trim_start_matches("Active Workspaces:").trim();
            if !rest.is_empty() && !rest.eq_ignore_ascii_case("none") {
                push_unique_cwd(out, rest.trim_start_matches('-').trim());
            }
            continue;
        }
        if in_active_workspaces {
            if let Some(item) = line.strip_prefix("- ") {
                let candidate = item.split(['（', '(', '\t']).next().unwrap_or(item).trim();
                push_unique_cwd(out, candidate);
                continue;
            } else {
                in_active_workspaces = false;
            }
        }
        if let Some(rest) = line.strip_prefix("Command Working Directory:") {
            let candidate = rest.split(['（', '(', '\t']).next().unwrap_or(rest).trim();
            push_unique_cwd(out, candidate);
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
                if candidate.contains('\\') || candidate.contains('/') || candidate.contains(':') {
                    push_unique_cwd(out, candidate);
                }
            }
        }
    }
}

fn antigravity_head_mentions_cwd(path: &Path, normalized_cwd: &str) -> bool {
    if normalized_cwd.is_empty() {
        return false;
    }
    let head = read_head_bytes(path, 64 * 1024);
    if head.is_empty() {
        return false;
    }
    let forward = normalized_cwd.replace('\\', "/");
    let escaped = normalized_cwd.replace('\\', "\\\\");
    let double_escaped = normalized_cwd.replace('\\', "\\\\\\\\");
    let head_lower = head.to_ascii_lowercase();
    for needle in [&normalized_cwd.to_string(), &forward, &escaped, &double_escaped] {
        let mut search_from = 0usize;
        while let Some(pos) = head_lower[search_from..].find(needle.as_str()) {
            let end = search_from + pos + needle.len();
            let next_ch = head_lower[end..].chars().next();
            let valid_boundary = matches!(
                next_ch,
                None | Some('\\' | '/' | '"' | '\'' | ' ' | '\n' | '\r' | '\t' | ',' | ')' | '}' | ']' | '（' | '。' | '，')
            );
            if valid_boundary {
                return true;
            }
            search_from = end;
        }
    }
    false
}

struct CodexTailData {
    has_token_count: bool,
    model: Option<String>,
    model_context_window: Option<u64>,
    context_tokens: Option<u64>,
    input_tokens: Option<u64>,
    cache_read_tokens: Option<u64>,
    cache_write_tokens: Option<u64>,
    output_tokens: Option<u64>,
    reasoning_tokens: Option<u64>,
    total_tokens: Option<u64>,
    total_input_tokens: Option<u64>,
    total_output_tokens: Option<u64>,
    turns: Option<u64>,
    rate_limit_used_percent: Option<f64>,
    rate_limit_resets_at: Option<i64>,
    first_ts_ms: Option<i64>,
    updated_at_ms: Option<i64>,
    total_cached_input_tokens: u64,
    total_cache_write_tokens: u64,
    latest_output_tps: Option<f64>,
    latest_duration_ms: Option<u64>,
    timed_output_tokens: u64,
    timed_duration_ms: u64,
    whole_file: bool,
}

fn extract_codex_turn_model(payload: &Value) -> Option<String> {
    payload
        .get("model")
        .and_then(Value::as_str)
        .or_else(|| {
            payload
                .get("collaboration_mode")
                .and_then(|c| c.get("settings"))
                .and_then(|s| s.get("model"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn parse_codex_chunk(chunk: &str, read_whole_file: bool) -> CodexTailData {
    let mut data = CodexTailData {
        has_token_count: false,
        model: None,
        model_context_window: None,
        context_tokens: None,
        input_tokens: None,
        cache_read_tokens: None,
        cache_write_tokens: None,
        output_tokens: None,
        reasoning_tokens: None,
        total_tokens: None,
        total_input_tokens: None,
        total_output_tokens: None,
        turns: None,
        rate_limit_used_percent: None,
        rate_limit_resets_at: None,
        first_ts_ms: None,
        updated_at_ms: None,
        total_cached_input_tokens: 0,
        total_cache_write_tokens: 0,
        latest_output_tps: None,
        latest_duration_ms: None,
        timed_output_tokens: 0,
        timed_duration_ms: 0,
        whole_file: read_whole_file,
    };

    let mut turn_count: u64 = 0;
    let mut last_total_sig: Option<(u64, u64)> = None;
    // When the latest model request was sent: the turn start or the last tool result handed back.
    let mut request_start_ms: Option<i64> = None;

    for line in chunk.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Tool outputs can be huge; their type and timestamp sit at the start of the line.
        let head = line_head(trimmed, 240);
        if head.contains("\"function_call_output\"")
            || head.contains("\"custom_tool_call_output\"")
        {
            if let Some(ts) = leading_timestamp_ms(trimmed) {
                request_start_ms = Some(ts);
            }
            continue;
        }
        // Quick pre-filter to skip giant response_item / tool-output lines without JSON parsing.
        let interesting = trimmed.contains("\"token_count\"")
            || trimmed.contains("\"turn_context\"")
            || trimmed.contains("\"session_meta\"")
            || head.contains("\"token_usage_record\"")
            || head.contains("\"task_started\"");
        if !interesting {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        let Some(payload) = obj.get("payload") else {
            continue;
        };
        let line_ts = parse_timestamp_ms(obj.get("timestamp").and_then(Value::as_str));
        if data.first_ts_ms.is_none() {
            data.first_ts_ms = line_ts;
        }

        if kind == "token_usage_record" {
            let output = payload
                .get("usage")
                .and_then(|u| u.get("output_tokens"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            if let (Some(start), Some(end)) = (request_start_ms, line_ts) {
                let duration_ms = u64::try_from(end - start).unwrap_or(0);
                data.latest_output_tps = tokens_per_sec(output, duration_ms);
                if data.latest_output_tps.is_some() {
                    data.latest_duration_ms = Some(duration_ms);
                    data.timed_output_tokens += output;
                    data.timed_duration_ms += duration_ms;
                } else {
                    data.latest_duration_ms = None;
                }
            }
            // The next request starts right away unless a tool result arrives first.
            request_start_ms = line_ts;
        } else if kind == "event_msg"
            && payload.get("type").and_then(Value::as_str) == Some("task_started")
        {
            request_start_ms = line_ts;
        } else if kind == "turn_context" {
            if let Some(m) = extract_codex_turn_model(payload) {
                data.model = Some(m);
            }
        } else if kind == "session_meta" && data.model.is_none() {
            if let Some(m) = payload
                .get("model")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                data.model = Some(m.to_string());
            }
        } else if kind == "event_msg"
            && payload.get("type").and_then(Value::as_str) == Some("token_count")
        {
            if let Some(rl) = payload.get("rate_limits").and_then(|r| r.get("primary")) {
                if let Some(pct) = rl.get("used_percent").and_then(Value::as_f64) {
                    data.rate_limit_used_percent = Some((pct * 10.0).round() / 10.0);
                }
                if let Some(resets) = rl.get("resets_at").and_then(Value::as_i64) {
                    data.rate_limit_resets_at = Some(resets);
                }
            }

            let Some(info) = payload.get("info").filter(|v| v.is_object()) else {
                continue;
            };

            if let Some(ts) = parse_timestamp_ms(obj.get("timestamp").and_then(Value::as_str)) {
                data.updated_at_ms = Some(ts);
            }

            if let Some(win) = info.get("model_context_window").and_then(Value::as_u64) {
                if win > 0 {
                    data.model_context_window = Some(win);
                }
            }

            if let Some(last) = info.get("last_token_usage").filter(|v| v.is_object()) {
                let raw_in = last.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                let cached = last
                    .get("cached_input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let cache_write = last.get("cache_write_input_tokens").and_then(Value::as_u64);
                let out = last.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                let reasoning = last.get("reasoning_output_tokens").and_then(Value::as_u64);
                let ctx_total = last
                    .get("total_tokens")
                    .and_then(Value::as_u64)
                    .filter(|&v| v > 0)
                    .unwrap_or_else(|| raw_in.saturating_add(out));

                if ctx_total > 0 || raw_in > 0 || out > 0 {
                    data.has_token_count = true;
                    data.context_tokens = Some(ctx_total);
                    data.input_tokens = Some(raw_in.saturating_sub(cached));
                    data.cache_read_tokens = Some(cached);
                    data.cache_write_tokens = cache_write;
                    data.output_tokens = Some(out);
                    data.reasoning_tokens = reasoning;
                }
            }

            if let Some(total) = info.get("total_token_usage").filter(|v| v.is_object()) {
                let t_in = total.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
                let t_out = total.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
                let t_all = total
                    .get("total_tokens")
                    .and_then(Value::as_u64)
                    .filter(|&v| v > 0)
                    .unwrap_or_else(|| t_in.saturating_add(t_out));
                if t_all > 0 || t_in > 0 || t_out > 0 {
                    data.total_tokens = Some(t_all);
                    data.total_input_tokens = Some(t_in);
                    data.total_output_tokens = Some(t_out);
                    data.total_cached_input_tokens = total
                        .get("cached_input_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    data.total_cache_write_tokens = total
                        .get("cache_write_input_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    if read_whole_file {
                        let sig = (t_in, t_out);
                        if last_total_sig != Some(sig) {
                            turn_count += 1;
                            last_total_sig = Some(sig);
                        }
                    }
                }
            }
        }
    }

    if read_whole_file && turn_count > 0 {
        data.turns = Some(turn_count);
    }

    data
}

fn read_and_fold_lines(
    path: &Path,
    start_offset: u64,
    cli_id: &str,
    accum: &mut IncrementalAccum,
) -> u64 {
    let Ok(mut file) = File::open(path) else {
        return start_offset;
    };
    let mut offset = start_offset;
    if offset > 0 && file.seek(SeekFrom::Start(offset)).is_err() {
        return start_offset;
    }

    let mut reader = BufReader::new(file);
    let mut skipped_partial_first = false;
    let mut buf = Vec::new();

    loop {
        buf.clear();
        let Ok(n) = reader.read_until(b'\n', &mut buf) else {
            break;
        };
        if n == 0 {
            break;
        }
        let ends_with_newline = buf.ends_with(b"\n");
        if !ends_with_newline {
            // Line may still be mid-write by the CLI; try parsing only if valid JSON,
            // otherwise stop before advancing offset so next poll reads the completed line.
            let line = String::from_utf8_lossy(&buf);
            if serde_json::from_str::<Value>(line.trim()).is_err() {
                break;
            }
        }
        offset += n as u64;

        // If we started in the middle of a giant file (partial_history) at a non-zero offset
        // on the first read, skip the potentially truncated first line.
        if start_offset > 0 && accum.partial_history && !skipped_partial_first && !accum.has_usage {
            skipped_partial_first = true;
            let text = String::from_utf8_lossy(&buf);
            if !text.trim_start().starts_with('{') {
                continue;
            }
        }

        let line = String::from_utf8_lossy(&buf);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        match cli_id {
            "claude" => fold_claude_line(trimmed, accum),
            "antigravity" => fold_antigravity_line(trimmed, accum),
            "pi" => fold_pi_line(trimmed, accum),
            _ => {}
        }
    }

    offset
}

fn fold_claude_line(line: &str, accum: &mut IncrementalAccum) {
    // User rows (prompts and tool results) mark when the next model request was sent.
    if line.contains("\"type\":\"user\"") {
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            return;
        };
        // Only a genuine user row ends here. An assistant row can carry this literal in its own
        // text (e.g. while editing a JSONL parser) and must still reach the usage handling below.
        if obj.get("type").and_then(Value::as_str) == Some("user") {
            let is_main_user = !obj
                .get("isSidechain")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let ts = parse_timestamp_ms(obj.get("timestamp").and_then(Value::as_str));
            if is_main_user && ts.is_some() {
                accum.last_user_ts_ms = ts;
            }
            return;
        }
    }
    // Fast pre-filter: only assistant entries carry usage.
    if !line.contains("\"assistant\"") || !line.contains("\"usage\"") {
        return;
    }
    let Ok(obj) = serde_json::from_str::<Value>(line) else {
        return;
    };
    if obj.get("type").and_then(Value::as_str) != Some("assistant") {
        return;
    }
    if obj
        .get("isSidechain")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return;
    }
    let Some(msg) = obj.get("message").filter(|v| v.is_object()) else {
        return;
    };
    let Some(usage) = msg.get("usage").filter(|v| v.is_object()) else {
        return;
    };

    let input = usage
        .get("input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read = usage
        .get("cache_read_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write = usage
        .get("cache_creation_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output = usage
        .get("output_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let ctx = input
        .saturating_add(cache_read)
        .saturating_add(cache_write);
    if ctx == 0 && output == 0 {
        return;
    }

    if let Some(m) = msg
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        accum.model = Some(m.to_string());
    }
    let row_ts = parse_timestamp_ms(obj.get("timestamp").and_then(Value::as_str));
    if let Some(ts) = row_ts {
        accum.record_ts(ts);
    }

    // Claude Code emits multiple JSONL rows per assistant message (one per content block)
    // sharing the same `message.id`. Deduplicate by `message.id` so totals & turns stay exact.
    let msg_key = msg
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            accum.synthetic_msg_counter += 1;
            format!("__anon_{}", accum.synthetic_msg_counter)
        });

    let logged_cost = obj.get("costUSD").and_then(Value::as_f64).map(|usd| (usd, false));
    let cost = logged_cost.or_else(|| {
        estimate_cost(accum.model.as_deref(), input, cache_read, cache_write, output)
    });

    let mut new_entry = ClaudeMsgUsage {
        input,
        cache_read,
        cache_write,
        output,
        cost_usd: 0.0,
        request_start_ms: accum.last_user_ts_ms,
        timed_ms: 0,
    };

    let prev = accum.claude_seen_msgs.get(&msg_key).cloned();
    if let Some(prev) = &prev {
        let prev_in = prev
            .input
            .saturating_add(prev.cache_read)
            .saturating_add(prev.cache_write);
        accum.total_input_tokens = accum.total_input_tokens.saturating_sub(prev_in);
        accum.total_output_tokens = accum.total_output_tokens.saturating_sub(prev.output);
        accum.total_tokens = accum
            .total_tokens
            .saturating_sub(prev_in.saturating_add(prev.output));
        accum.total_cache_read_tokens =
            accum.total_cache_read_tokens.saturating_sub(prev.cache_read);
        accum.total_cache_write_tokens =
            accum.total_cache_write_tokens.saturating_sub(prev.cache_write);
        accum.cost_usd -= prev.cost_usd;
        if prev.timed_ms > 0 {
            accum.timed_output_tokens = accum.timed_output_tokens.saturating_sub(prev.output);
            accum.timed_duration_ms = accum.timed_duration_ms.saturating_sub(prev.timed_ms);
        }
        new_entry.request_start_ms = prev.request_start_ms;
    } else {
        accum.turns += 1;
    }

    new_entry.cost_usd = accum.record_cost(cost);
    let duration_ms = new_entry
        .request_start_ms
        .zip(row_ts)
        .map_or(0, |(start, end)| u64::try_from(end - start).unwrap_or(0));
    accum.record_timing(output, duration_ms);
    if accum.latest_output_tps.is_some() {
        new_entry.timed_ms = duration_ms;
    }
    accum.claude_seen_msgs.insert(msg_key, new_entry);

    accum.total_input_tokens = accum.total_input_tokens.saturating_add(ctx);
    accum.total_output_tokens = accum.total_output_tokens.saturating_add(output);
    accum.total_tokens = accum
        .total_tokens
        .saturating_add(ctx.saturating_add(output));
    accum.total_cache_read_tokens = accum.total_cache_read_tokens.saturating_add(cache_read);
    accum.total_cache_write_tokens = accum.total_cache_write_tokens.saturating_add(cache_write);

    accum.has_usage = true;
    accum.latest_context_tokens = Some(ctx);
    accum.latest_input_tokens = Some(input);
    accum.latest_cache_read_tokens = Some(cache_read);
    accum.latest_cache_write_tokens = Some(cache_write);
    accum.latest_output_tokens = Some(output);
}

fn fold_antigravity_line(line: &str, accum: &mut IncrementalAccum) {
    // `created_at` is when a step started. A tool step starts as soon as the response that
    // requested it has finished, so it closes the pending response's timing.
    if let Some(ts) = antigravity_step_start_ms(line) {
        if let Some((start_ms, output, has_tool_calls)) = accum.open_planner_response.take() {
            if has_tool_calls {
                record_antigravity_timing(accum, output, ts - start_ms);
            }
        }
    }
    if !line.contains("\"PLANNER_RESPONSE\"") {
        return;
    }
    let Ok(obj) = serde_json::from_str::<Value>(line) else {
        return;
    };
    if obj.get("type").and_then(Value::as_str) != Some("PLANNER_RESPONSE") {
        return;
    }

    let in_opt = obj.get("input_tokens").and_then(Value::as_u64);
    let cr_opt = obj.get("cache_read_tokens").and_then(Value::as_u64);
    let cw_opt = obj.get("cache_write_tokens").and_then(Value::as_u64);
    let out_opt = obj.get("output_tokens").and_then(Value::as_u64);
    let reasoning_opt = obj
        .get("reasoning_tokens")
        .or_else(|| obj.get("thought_tokens"))
        .and_then(Value::as_u64);

    if in_opt.is_none() && cr_opt.is_none() && out_opt.is_none() {
        return;
    }

    let input = in_opt.unwrap_or(0);
    let cache_read = cr_opt.unwrap_or(0);
    let cache_write = cw_opt.unwrap_or(0);
    let output = out_opt.unwrap_or(0);

    // Verified against local Antigravity transcript.jsonl:
    // `input_tokens` is uncached (new) input and `cache_read_tokens` is separate cached input
    // (next turn's cache_read_tokens ≈ previous turn's input_tokens + cache_read_tokens).
    let ctx = input
        .saturating_add(cache_read)
        .saturating_add(cache_write);
    if ctx == 0 && output == 0 {
        return;
    }

    if let Some(m) = obj
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        accum.model = Some(m.to_string());
    }
    let step_start = parse_timestamp_ms(
        obj.get("created_at")
            .and_then(Value::as_str)
            .or_else(|| obj.get("timestamp").and_then(Value::as_str)),
    );
    if let Some(ts) = step_start {
        accum.record_ts(ts);
        let has_tool_calls = obj
            .get("tool_calls")
            .and_then(Value::as_array)
            .is_some_and(|calls| !calls.is_empty());
        accum.open_planner_response = Some((ts, output, has_tool_calls));
    }

    accum.has_usage = true;
    accum.turns += 1;
    accum.latest_context_tokens = Some(ctx);
    accum.latest_input_tokens = Some(input);
    accum.latest_cache_read_tokens = Some(cache_read);
    accum.latest_cache_write_tokens = cw_opt;
    accum.latest_output_tokens = Some(output);
    accum.latest_reasoning_tokens = reasoning_opt;
    accum.total_input_tokens = accum.total_input_tokens.saturating_add(ctx);
    accum.total_output_tokens = accum.total_output_tokens.saturating_add(output);
    accum.total_tokens = accum
        .total_tokens
        .saturating_add(ctx.saturating_add(output));
    accum.total_cache_read_tokens = accum.total_cache_read_tokens.saturating_add(cache_read);
    accum.total_cache_write_tokens = accum.total_cache_write_tokens.saturating_add(cache_write);
    let cost = estimate_cost(accum.model.as_deref(), input, cache_read, cache_write, output);
    accum.record_cost(cost);
}

fn fold_pi_line(line: &str, accum: &mut IncrementalAccum) {
    let interesting = line.contains("\"usage\"") || line.contains("\"model_change\"");
    if !interesting {
        return;
    }
    let Ok(obj) = serde_json::from_str::<Value>(line) else {
        return;
    };
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");

    if kind == "model_change" {
        if let Some(m) = obj
            .get("modelId")
            .and_then(Value::as_str)
            .or_else(|| obj.get("model").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            accum.model = Some(m.to_string());
        }
        if let Some(win) = obj.get("contextWindow").and_then(Value::as_u64) {
            if win > 0 {
                accum.explicit_context_window = Some(win);
            }
        }
        return;
    }

    let ts = parse_timestamp_ms(obj.get("timestamp").and_then(Value::as_str));

    if kind == "message" {
        let Some(msg) = obj.get("message").filter(|v| v.is_object()) else {
            return;
        };
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
        if role != "assistant" {
            // Optional toolResult usage contributes only to cumulative totals.
            if role == "toolResult" {
                if let Some(u) = msg.get("usage").filter(|v| v.is_object()) {
                    add_pi_cumulative_only(u, accum);
                }
            }
            return;
        }
        if matches!(
            msg.get("stopReason").and_then(Value::as_str),
            Some("aborted" | "error")
        ) {
            return;
        }
        let Some(usage) = msg.get("usage").filter(|v| v.is_object()) else {
            return;
        };
        let (input, cache_read, cache_write, output, reasoning, turn_total) =
            extract_pi_usage(usage);
        if turn_total == 0 {
            return;
        }
        if let Some(m) = msg
            .get("responseModel")
            .and_then(Value::as_str)
            .or_else(|| msg.get("model").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            accum.model = Some(m.to_string());
        }
        if let Some(win) = msg
            .get("contextWindow")
            .or_else(|| usage.get("contextWindow"))
            .or_else(|| obj.get("contextWindow"))
            .and_then(Value::as_u64)
        {
            if win > 0 {
                accum.explicit_context_window = Some(win);
            }
        }
        if let Some(t) = ts.or_else(|| {
            msg.get("timestamp")
                .and_then(Value::as_i64)
                .filter(|&v| v > 0)
        }) {
            accum.record_ts(t);
        }

        let in_sum = input
            .saturating_add(cache_read)
            .saturating_add(cache_write);
        accum.has_usage = true;
        accum.turns += 1;
        accum.latest_context_tokens = Some(turn_total);
        accum.latest_input_tokens = Some(input);
        accum.latest_cache_read_tokens = Some(cache_read);
        accum.latest_cache_write_tokens = Some(cache_write);
        accum.latest_output_tokens = Some(output);
        accum.latest_reasoning_tokens = reasoning;
        accum.total_input_tokens = accum.total_input_tokens.saturating_add(in_sum);
        accum.total_output_tokens = accum.total_output_tokens.saturating_add(output);
        accum.total_tokens = accum.total_tokens.saturating_add(turn_total);
        accum.total_cache_read_tokens = accum.total_cache_read_tokens.saturating_add(cache_read);
    accum.total_cache_write_tokens = accum.total_cache_write_tokens.saturating_add(cache_write);
        let cost = pi_logged_cost(usage).or_else(|| {
            estimate_cost(accum.model.as_deref(), input, cache_read, cache_write, output)
        });
        accum.record_cost(cost);
        let duration_ms = msg.get("durationMs").and_then(Value::as_u64).unwrap_or(0);
        accum.record_timing(output, duration_ms);
    } else if kind == "usage" || kind == "compaction" || kind == "branch_summary" {
        if let Some(usage) = obj.get("usage").filter(|v| v.is_object()) {
            if kind == "usage" {
                if let Some(m) = obj
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if accum.model.is_none() {
                        accum.model = Some(m.to_string());
                    }
                }
            }
            add_pi_cumulative_only(usage, accum);
            if let Some(t) = ts {
                accum.record_ts(t);
            }
        }
    }
}

fn extract_pi_usage(usage: &Value) -> (u64, u64, u64, u64, Option<u64>, u64) {
    let input = usage
        .get("input")
        .or_else(|| usage.get("input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read = usage
        .get("cacheRead")
        .or_else(|| usage.get("cache_read_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write = usage
        .get("cacheWrite")
        .or_else(|| usage.get("cache_creation_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output = usage
        .get("output")
        .or_else(|| usage.get("output_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let reasoning = usage
        .get("reasoning")
        .or_else(|| usage.get("reasoning_tokens"))
        .and_then(Value::as_u64);
    let total = usage
        .get("totalTokens")
        .or_else(|| usage.get("total_tokens"))
        .and_then(Value::as_u64)
        .filter(|&v| v > 0)
        .unwrap_or_else(|| {
            input
                .saturating_add(output)
                .saturating_add(cache_read)
                .saturating_add(cache_write)
        });
    (input, cache_read, cache_write, output, reasoning, total)
}

fn add_pi_cumulative_only(usage: &Value, accum: &mut IncrementalAccum) {
    let (input, cache_read, cache_write, output, _, turn_total) = extract_pi_usage(usage);
    if turn_total == 0 {
        return;
    }
    let in_sum = input
        .saturating_add(cache_read)
        .saturating_add(cache_write);
    accum.total_input_tokens = accum.total_input_tokens.saturating_add(in_sum);
    accum.total_output_tokens = accum.total_output_tokens.saturating_add(output);
    accum.total_tokens = accum.total_tokens.saturating_add(turn_total);
    accum.total_cache_read_tokens = accum.total_cache_read_tokens.saturating_add(cache_read);
    accum.total_cache_write_tokens = accum.total_cache_write_tokens.saturating_add(cache_write);
    let cost = pi_logged_cost(usage).or_else(|| {
        estimate_cost(accum.model.as_deref(), input, cache_read, cache_write, output)
    });
    accum.record_cost(cost);
}

/// Reads `created_at` from the start of an Antigravity transcript line without parsing the
/// whole line, which can carry large tool output.
fn antigravity_step_start_ms(line: &str) -> Option<i64> {
    let head = line_head(line, 240);
    let rest = &head[head.find("\"created_at\":\"")? + "\"created_at\":\"".len()..];
    parse_timestamp_ms(Some(&rest[..rest.find('"')?]))
}

fn record_antigravity_timing(accum: &mut IncrementalAccum, output: u64, duration_ms: i64) {
    // Step times only have whole-second precision; shorter spans are mostly rounding.
    if duration_ms >= 2_000 {
        accum.record_timing(output, duration_ms as u64);
    }
}

fn pi_logged_cost(usage: &Value) -> Option<(f64, bool)> {
    let total = usage.get("cost")?.get("total")?.as_f64()?;
    Some((total, false))
}

fn estimate_cost(
    model: Option<&str>,
    uncached: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
) -> Option<(f64, bool)> {
    let price = lookup_model_price(model?)?;
    Some((price.cost(uncached, cache_read, cache_write, output), true))
}

fn tokens_per_sec(output: u64, duration_ms: u64) -> Option<f64> {
    // Sub-50 ms gaps come from log batching and would produce absurd rates.
    if output == 0 || duration_ms < 50 {
        return None;
    }
    let rate = output as f64 * 1000.0 / duration_ms as f64;
    Some((rate * 10.0).round() / 10.0)
}

/// Up to `max_bytes` of `line`, cut on a char boundary.
pub(crate) fn line_head(line: &str, max_bytes: usize) -> &str {
    let mut end = line.len().min(max_bytes);
    while !line.is_char_boundary(end) {
        end -= 1;
    }
    &line[..end]
}

/// Reads the `timestamp` of a Codex rollout line, which is always its first key.
fn leading_timestamp_ms(line: &str) -> Option<i64> {
    let rest = line.strip_prefix("{\"timestamp\":\"")?;
    parse_timestamp_ms(Some(&rest[..rest.find('"')?]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn temp_home(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tm-ctx-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parses_codex_session_with_exact_window_and_uncached_math() {
        let home = temp_home("codex");
        let proj = home.join("work").join("app");
        let sessions = home.join(".codex").join("sessions").join("2026").join("11");
        fs::create_dir_all(&sessions).unwrap();

        let file = sessions.join("rollout-2026-11-29-cx-abc.jsonl");
        let lines = [
            json!({
                "timestamp": "2026-11-29T14:00:00Z",
                "type": "session_meta",
                "payload": {
                    "id": "cx-abc",
                    "cwd": proj.to_string_lossy(),
                    "timestamp": "2026-11-29T14:00:00Z"
                }
            }),
            json!({
                "timestamp": "2026-11-29T14:00:02Z",
                "type": "turn_context",
                "payload": {
                    "cwd": proj.to_string_lossy(),
                    "model": "gpt-6.2-sol"
                }
            }),
            json!({
                "timestamp": "2026-11-29T14:00:05Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": null,
                    "rate_limits": { "primary": { "used_percent": 40.0, "resets_at": 1796539901 } }
                }
            }),
            json!({
                "timestamp": "2026-11-29T14:00:30Z",
                "type": "event_msg",
                "payload": { "type": "task_started", "turn_id": "t1" }
            }),
            json!({
                "timestamp": "2026-11-29T14:00:35Z",
                "type": "token_usage_record",
                "payload": { "usage": { "input_tokens": 300000, "output_tokens": 100 } }
            }),
        ];
        // Real rollout lines start with the timestamp key; json! would sort it after `payload`.
        let tool_output = r#"{"timestamp":"2026-11-29T14:00:36Z","type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"ok"}}"#;
        let lines_after_tool = [
            json!({
                "timestamp": "2026-11-29T14:00:40Z",
                "type": "token_usage_record",
                "payload": { "usage": { "input_tokens": 341739, "output_tokens": 364 } }
            }),
            json!({
                "timestamp": "2026-11-29T14:01:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {
                            "input_tokens": 500000,
                            "cached_input_tokens": 450000,
                            "output_tokens": 2000,
                            "reasoning_output_tokens": 500,
                            "total_tokens": 502000
                        },
                        "last_token_usage": {
                            "input_tokens": 341739,
                            "cached_input_tokens": 334976,
                            "cache_write_input_tokens": 0,
                            "output_tokens": 364,
                            "reasoning_output_tokens": 133,
                            "total_tokens": 342103
                        },
                        "model_context_window": 475000
                    },
                    "rate_limits": {
                        "primary": { "used_percent": 88.24, "resets_at": 1796539901 }
                    }
                }
            }),
        ];
        let mut text: Vec<String> = lines.iter().map(|v| v.to_string()).collect();
        text.push(tool_output.to_string());
        text.extend(lines_after_tool.iter().map(|v| v.to_string()));
        fs::write(&file, text.join("\n") + "\n").unwrap();

        let cache = ContextUsageCache::default();
        let snap = cache.query(
            &home,
            &ContextUsageRequest {
                session_id: 1,
                cli_id: "codex".into(),
                cwd: proj.to_string_lossy().into_owned(),
                resume_id: Some("cx-abc".into()),
                started_at_ms: now_ms(),
                mode: Some("resume".into()),
            },
        );

        assert!(snap.available);
        assert_eq!(snap.source, "jsonl");
        assert_eq!(snap.session_ref, "cx-abc");
        assert_eq!(snap.model.as_deref(), Some("gpt-6.2-sol"));
        assert_eq!(snap.context_tokens, Some(342_103));
        assert_eq!(snap.context_window, Some(475_000));
        assert!(!snap.window_estimated);
        assert_eq!(snap.percent, Some(72.0));
        // Uncached input = 341739 - 334976 = 6763
        assert_eq!(snap.input_tokens, Some(6_763));
        assert_eq!(snap.cache_read_tokens, Some(334_976));
        assert_eq!(snap.cache_write_tokens, Some(0));
        assert_eq!(snap.output_tokens, Some(364));
        assert_eq!(snap.reasoning_tokens, Some(133));
        assert_eq!(snap.total_tokens, Some(502_000));
        assert_eq!(snap.total_input_tokens, Some(500_000));
        assert_eq!(snap.total_output_tokens, Some(2_000));
        assert_eq!(snap.turns, Some(1));
        assert_eq!(snap.rate_limit_used_percent, Some(88.2));
        assert_eq!(snap.rate_limit_resets_at, Some(1796539901));
        assert_eq!(snap.stats.cache_hit_percent, Some(98.0));
        assert_eq!(snap.stats.total_cache_hit_percent, Some(90.0));
        // 364 tokens between the tool result (14:00:36) and the record (14:00:40).
        assert_eq!(snap.stats.output_tokens_per_sec, Some(91.0));
        assert_eq!(snap.stats.avg_output_tokens_per_sec, Some(51.6));
        // gpt-6.2-sol: 50k uncached × $2 + 450k cached × $0.10 + 2k output × $10 per 1M.
        let cost = snap.stats.cost_usd.unwrap();
        assert!((cost - 0.165).abs() < 1e-9, "{cost}");
        assert!(snap.stats.cost_estimated);

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn codex_tail_grows_past_512kib_when_last_line_is_huge() {
        let home = temp_home("codex-big-tail");
        let proj = home.join("work");
        let sessions = home.join(".codex").join("sessions").join("2026").join("11");
        fs::create_dir_all(&sessions).unwrap();

        let file = sessions.join("rollout-2026-11-29-cx-big.jsonl");
        let head = [
            json!({
                "timestamp": "2026-11-29T14:00:00Z",
                "type": "session_meta",
                "payload": { "id": "cx-big", "cwd": proj.to_string_lossy() }
            }),
            json!({
                "timestamp": "2026-11-29T14:01:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": { "input_tokens": 1000, "output_tokens": 100, "total_tokens": 1100 },
                        "last_token_usage": { "input_tokens": 1000, "output_tokens": 100, "total_tokens": 1100 },
                        "model_context_window": 475000
                    }
                }
            }),
        ];
        // The final line (a big tool output) is longer than the first tail window, so that
        // window holds nothing but the tail of this line.
        let big_output = "x".repeat(600 * 1024);
        let last = format!(
            r#"{{"timestamp":"2026-11-29T14:01:05Z","type":"response_item","payload":{{"type":"function_call_output","call_id":"c1","output":"{big_output}"}}}}"#
        );
        let mut text: Vec<String> = head.iter().map(|v| v.to_string()).collect();
        text.push(last);
        fs::write(&file, text.join("\n") + "\n").unwrap();

        let cache = ContextUsageCache::default();
        let snap = cache.query(
            &home,
            &ContextUsageRequest {
                session_id: 1,
                cli_id: "codex".into(),
                cwd: proj.to_string_lossy().into_owned(),
                resume_id: Some("cx-big".into()),
                started_at_ms: now_ms(),
                mode: Some("resume".into()),
            },
        );

        assert!(snap.available);
        assert_eq!(snap.context_tokens, Some(1_100));
        assert_eq!(snap.context_window, Some(475_000));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn parses_claude_with_message_id_dedup_and_incremental_append() {
        let home = temp_home("claude");
        let proj = home.join("proj");
        let claude_dir = home.join(".claude").join("projects").join("p-test");
        let subagents_dir = claude_dir.join("cl-1").join("subagents");
        fs::create_dir_all(&subagents_dir).unwrap();

        // Subagent file should be ignored.
        fs::write(
            subagents_dir.join("agent-1.jsonl"),
            format!(
                "{}\n",
                json!({
                    "sessionId": "sub-1",
                    "cwd": proj.to_string_lossy(),
                    "type": "assistant",
                    "message": {
                        "id": "m-sub",
                        "model": "claude-haiku-4-5",
                        "usage": { "input_tokens": 999, "output_tokens": 10 }
                    }
                })
            ),
        )
        .unwrap();

        let file = claude_dir.join("cl-1.jsonl");
        let initial = [
            json!({
                "sessionId": "cl-1",
                "cwd": proj.to_string_lossy(),
                "type": "user",
                "isSidechain": false,
                "timestamp": "2026-11-29T14:59:58Z",
                "message": { "role": "user", "content": "hi" }
            }),
            json!({
                "sessionId": "cl-1",
                "cwd": proj.to_string_lossy(),
                "type": "assistant",
                "isSidechain": false,
                "timestamp": "2026-11-29T15:00:00Z",
                "message": {
                    "id": "msg-1",
                    "model": "claude-sonnet-4-5",
                    "usage": {
                        "input_tokens": 2000,
                        "cache_read_input_tokens": 10000,
                        "cache_creation_input_tokens": 500,
                        "output_tokens": 100
                    }
                }
            }),
            // Duplicate message.id (second content block of same turn) with updated output
            json!({
                "sessionId": "cl-1",
                "cwd": proj.to_string_lossy(),
                "type": "assistant",
                "isSidechain": false,
                "timestamp": "2026-11-29T15:00:01Z",
                "message": {
                    "id": "msg-1",
                    "model": "claude-sonnet-4-5",
                    "usage": {
                        "input_tokens": 2000,
                        "cache_read_input_tokens": 10000,
                        "cache_creation_input_tokens": 500,
                        "output_tokens": 250
                    }
                }
            }),
            // Sidechain entry should be ignored
            json!({
                "sessionId": "cl-1",
                "cwd": proj.to_string_lossy(),
                "type": "assistant",
                "isSidechain": true,
                "timestamp": "2026-11-29T15:00:02Z",
                "message": {
                    "id": "msg-side",
                    "model": "claude-haiku-4-5",
                    "usage": { "input_tokens": 50000, "output_tokens": 500 }
                }
            }),
        ];
        fs::write(
            &file,
            initial.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n") + "\n",
        )
        .unwrap();

        let cache = ContextUsageCache::default();
        let req = ContextUsageRequest {
            session_id: 2,
            cli_id: "claude".into(),
            cwd: proj.to_string_lossy().into_owned(),
            resume_id: None,
            started_at_ms: now_ms(),
            mode: Some("continue".into()),
        };

        let snap1 = cache.query(&home, &req);
        assert!(snap1.available);
        assert_eq!(snap1.session_ref, "cl-1");
        assert_eq!(snap1.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(snap1.context_tokens, Some(12_500));
        assert_eq!(snap1.context_window, Some(200_000));
        assert!(snap1.window_estimated);
        assert_eq!(snap1.percent, Some(6.3));
        assert_eq!(snap1.input_tokens, Some(2_000));
        assert_eq!(snap1.cache_read_tokens, Some(10_000));
        assert_eq!(snap1.cache_write_tokens, Some(500));
        assert_eq!(snap1.output_tokens, Some(250));
        assert_eq!(snap1.total_input_tokens, Some(12_500));
        assert_eq!(snap1.total_output_tokens, Some(250));
        assert_eq!(snap1.total_tokens, Some(12_750));
        assert_eq!(snap1.turns, Some(1));
        assert_eq!(snap1.stats.cache_hit_percent, Some(80.0));
        // The duplicate row replaces the first one: 250 tokens over 3 s.
        assert_eq!(snap1.stats.output_tokens_per_sec, Some(83.3));
        // claude-sonnet-4-5: 2k × $3 + 10k × $0.30 + 500 × $3.75 + 250 × $15 per 1M.
        assert!((snap1.stats.cost_usd.unwrap() - 0.014625).abs() < 1e-9);
        assert!(snap1.stats.cost_estimated);

        // Append turn 2 and verify incremental update works cleanly.
        let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
        writeln!(
            f,
            "{}",
            json!({
                "sessionId": "cl-1",
                "cwd": proj.to_string_lossy(),
                "type": "user",
                "isSidechain": false,
                "timestamp": "2026-11-29T15:00:50Z",
                "message": { "role": "user", "content": [{ "type": "tool_result", "content": "ok" }] }
            })
        )
        .unwrap();
        writeln!(
            f,
            "{}",
            json!({
                "sessionId": "cl-1",
                "cwd": proj.to_string_lossy(),
                "type": "assistant",
                "isSidechain": false,
                "timestamp": "2026-11-29T15:01:00Z",
                "message": {
                    "id": "msg-2",
                    "model": "claude-sonnet-4-5",
                    "usage": {
                        "input_tokens": 1000,
                        "cache_read_input_tokens": 13000,
                        "cache_creation_input_tokens": 0,
                        "output_tokens": 400
                    }
                }
            })
        )
        .unwrap();

        let snap2 = cache.query(&home, &req);
        assert_eq!(snap2.context_tokens, Some(14_000));
        assert_eq!(snap2.total_input_tokens, Some(26_500));
        assert_eq!(snap2.total_output_tokens, Some(650));
        assert_eq!(snap2.total_tokens, Some(27_150));
        assert_eq!(snap2.turns, Some(2));
        assert_eq!(snap2.stats.output_tokens_per_sec, Some(40.0));
        assert_eq!(snap2.stats.avg_output_tokens_per_sec, Some(50.0));
        assert_eq!(snap2.stats.total_cache_hit_percent, Some(86.8));
        assert!((snap2.stats.cost_usd.unwrap() - 0.027525).abs() < 1e-9);

        // Turn 3: the assistant row's own text contains the literal `"type":"user"`. It is still
        // an assistant row and its usage must be counted.
        writeln!(
            f,
            "{}",
            json!({
                "sessionId": "cl-1",
                "cwd": proj.to_string_lossy(),
                "type": "assistant",
                "isSidechain": false,
                "timestamp": "2026-11-29T15:02:00Z",
                "message": {
                    "id": "msg-3",
                    "model": "claude-sonnet-4-5",
                    "content": [{ "type": "text", "text": "if line.contains(\"type\":\"user\") { return; }" }],
                    "usage": {
                        "input_tokens": 1000,
                        "cache_read_input_tokens": 14000,
                        "cache_creation_input_tokens": 0,
                        "output_tokens": 100
                    }
                }
            })
        )
        .unwrap();
        drop(f);

        let snap3 = cache.query(&home, &req);
        assert_eq!(snap3.context_tokens, Some(15_000));
        assert_eq!(snap3.total_input_tokens, Some(41_500));
        assert_eq!(snap3.total_output_tokens, Some(750));
        assert_eq!(snap3.turns, Some(3));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn parses_antigravity_transcript_separate_cache_semantics() {
        let home = temp_home("agy");
        let proj = home.join("repo");
        let log_dir = home
            .join(".gemini")
            .join("antigravity")
            .join("brain")
            .join("conv-agy-1")
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&log_dir).unwrap();

        let lines = [
            json!({
                "step_index": 0,
                "type": "SYSTEM_MESSAGE",
                "created_at": "2026-11-29T15:24:30Z",
                "content": format!("Active Workspaces:\n- {}\nCommand Working Directory: {}", proj.to_string_lossy(), proj.to_string_lossy())
            }),
            json!({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-11-29T15:24:45Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 38651,
                "cache_read_tokens": 16288,
                "output_tokens": 288,
                "tool_calls": [{ "name": "run_command" }]
            }),
            json!({
                "step_index": 2,
                "type": "GENERIC",
                "status": "DONE",
                "created_at": "2026-11-29T15:24:51Z",
                "content": "tool output"
            }),
            json!({
                "step_index": 3,
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-11-29T15:25:03Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 37221,
                "cache_read_tokens": 54940,
                "output_tokens": 243
            }),
        ];
        let transcript = log_dir.join("transcript.jsonl");
        fs::write(
            &transcript,
            lines.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n") + "\n",
        )
        .unwrap();
        // The last response was written when it finished, 10 s after it started.
        let finished_ms = parse_timestamp_ms(Some("2026-11-29T15:25:13Z")).unwrap() as u64;
        File::options()
            .write(true)
            .open(&transcript)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_millis(finished_ms))
            .unwrap();

        let cache = ContextUsageCache::default();
        let snap = cache.query(
            &home,
            &ContextUsageRequest {
                session_id: 3,
                cli_id: "antigravity".into(),
                cwd: proj.to_string_lossy().into_owned(),
                resume_id: Some("conv-agy-1".into()),
                started_at_ms: now_ms(),
                mode: Some("resume".into()),
            },
        );

        assert!(snap.available);
        assert_eq!(snap.source, "transcript");
        assert_eq!(snap.session_ref, "conv-agy-1");
        assert_eq!(snap.model.as_deref(), Some("gemini-4-neon-high"));
        // 37221 + 54940 = 92161
        assert_eq!(snap.context_tokens, Some(92_161));
        assert_eq!(snap.context_window, Some(1_000_000));
        assert!(snap.window_estimated);
        assert_eq!(snap.percent, Some(9.2));
        assert_eq!(snap.input_tokens, Some(37_221));
        assert_eq!(snap.cache_read_tokens, Some(54_940));
        assert_eq!(snap.output_tokens, Some(243));
        // Total input = (38651+16288) + (37221+54940) = 54939 + 92161 = 147100
        assert_eq!(snap.total_input_tokens, Some(147_100));
        assert_eq!(snap.total_output_tokens, Some(531));
        assert_eq!(snap.total_tokens, Some(147_631));
        assert_eq!(snap.turns, Some(2));
        // Latest: 243 tokens from 15:25:03 to the file write at 15:25:13.
        assert_eq!(snap.stats.output_tokens_per_sec, Some(24.3));
        // First response: 288 tokens until its tool step started 6 s later.
        assert_eq!(snap.stats.avg_output_tokens_per_sec, Some(33.2));
        assert_eq!(snap.stats.total_cache_read_tokens, Some(16_288 + 54_940));
        assert_eq!(snap.stats.latest_duration_ms, Some(10_000));
        assert_eq!(snap.stats.total_duration_ms, Some(16_000));
        assert_eq!(
            snap.stats.started_at_ms,
            parse_timestamp_ms(Some("2026-11-29T15:24:30Z"))
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn parses_pi_session_and_unknown_model_fallback() {
        let home = temp_home("pi");
        let proj = home.join("pi-proj");
        let pi_dir = home
            .join(".pi")
            .join("agent")
            .join("sessions")
            .join("--pi-proj--");
        fs::create_dir_all(&pi_dir).unwrap();

        let file = pi_dir.join("2026-11-29_abc.jsonl");
        let lines = [
            json!({
                "type": "session",
                "version": 3,
                "id": "pi-uuid-1",
                "timestamp": "2026-11-29T15:00:00Z",
                "cwd": proj.to_string_lossy()
            }),
            json!({
                "type": "model_change",
                "id": "e1",
                "parentId": null,
                "timestamp": "2026-11-29T15:00:01Z",
                "provider": "local",
                "modelId": "custom-unlisted-model"
            }),
            // Aborted assistant message must be skipped.
            json!({
                "type": "message",
                "id": "e2",
                "parentId": "e1",
                "timestamp": "2026-11-29T15:00:02Z",
                "message": {
                    "role": "assistant",
                    "stopReason": "aborted",
                    "usage": { "input": 99999, "output": 10, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 100009 }
                }
            }),
            json!({
                "type": "message",
                "id": "e3",
                "parentId": "e1",
                "timestamp": "2026-11-29T15:00:10Z",
                "message": {
                    "role": "assistant",
                    "provider": "local",
                    "model": "custom-unlisted-model",
                    "stopReason": "stop",
                    "durationMs": 4000,
                    "usage": {
                        "input": 4200,
                        "output": 800,
                        "cacheRead": 15000,
                        "cacheWrite": 1000,
                        "reasoning": 300,
                        "totalTokens": 21000,
                        "cost": { "total": 0.0123 }
                    }
                }
            }),
        ];
        fs::write(
            &file,
            lines.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n") + "\n",
        )
        .unwrap();

        let cache = ContextUsageCache::default();
        let snap = cache.query(
            &home,
            &ContextUsageRequest {
                session_id: 4,
                cli_id: "pi".into(),
                cwd: proj.to_string_lossy().into_owned(),
                resume_id: Some(file.to_string_lossy().into_owned()),
                started_at_ms: now_ms(),
                mode: Some("resume".into()),
            },
        );

        assert!(snap.available);
        assert_eq!(snap.source, "jsonl");
        assert_eq!(snap.session_ref, file.to_string_lossy());
        assert_eq!(snap.model.as_deref(), Some("custom-unlisted-model"));
        assert_eq!(snap.context_tokens, Some(21_000));
        // Unknown model => contextWindow & percent are None, windowEstimated is false
        assert_eq!(snap.context_window, None);
        assert_eq!(snap.percent, None);
        assert!(!snap.window_estimated);
        assert_eq!(snap.input_tokens, Some(4_200));
        assert_eq!(snap.cache_read_tokens, Some(15_000));
        assert_eq!(snap.cache_write_tokens, Some(1_000));
        assert_eq!(snap.output_tokens, Some(800));
        assert_eq!(snap.reasoning_tokens, Some(300));
        assert_eq!(snap.total_tokens, Some(21_000));
        assert_eq!(snap.turns, Some(1));
        assert_eq!(snap.stats.cache_hit_percent, Some(74.3));
        assert_eq!(snap.stats.output_tokens_per_sec, Some(200.0));
        // Pi's own cost is used even for models missing from the price table.
        assert_eq!(snap.stats.cost_usd, Some(0.0123));
        assert!(!snap.stats.cost_estimated);

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn model_price_lookup_matches_versions_exactly() {
        let opus = lookup_model_price("kiro/claude-opus-5.5").unwrap();
        assert_eq!(opus, lookup_model_price("auto/claude-opus-5-5").unwrap());
        assert!((opus.cost(1_000_000, 0, 0, 0) - 4.0).abs() < 1e-9);
        assert_eq!(
            lookup_model_price("claude-opus-4-5-20251101"),
            lookup_model_price("claude-opus-4-5")
        );
        assert_eq!(lookup_model_price("claude-sonnet-4[1m]"), lookup_model_price("claude-sonnet-4"));
        assert_eq!(lookup_model_price("gemini-4-neon-high"), lookup_model_price("gemini-4-neon"));
        assert_ne!(lookup_model_price("gpt-6.2-sol"), lookup_model_price("gpt-6-sol"));
        assert_eq!(lookup_model_price("gpt-5-codex"), lookup_model_price("gpt-5"));
        assert!(lookup_model_price("gpt-5.3").is_none());
        assert!(lookup_model_price("deepseek-v4").is_none());
    }

    #[test]
    fn disambiguates_multiple_sessions_in_same_cwd() {
        let home = temp_home("disambig");
        let proj = home.join("shared-repo");
        let claude_dir = home.join(".claude").join("projects").join("shared");
        fs::create_dir_all(&claude_dir).unwrap();

        let t1_ms = now_ms() - 40_000;
        let t2_ms = now_ms() - 5_000;
        let t1_iso = chrono::DateTime::from_timestamp_millis(t1_ms)
            .unwrap()
            .to_rfc3339();
        let t2_iso = chrono::DateTime::from_timestamp_millis(t2_ms)
            .unwrap()
            .to_rfc3339();

        fs::write(
            claude_dir.join("sess-old.jsonl"),
            format!(
                "{}\n",
                json!({
                    "sessionId": "sess-old",
                    "cwd": proj.to_string_lossy(),
                    "type": "assistant",
                    "timestamp": t1_iso,
                    "message": {
                        "id": "m-old",
                        "model": "claude-opus-4-6",
                        "usage": { "input_tokens": 1111, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0, "output_tokens": 100 }
                    }
                })
            ),
        )
        .unwrap();

        fs::write(
            claude_dir.join("sess-new.jsonl"),
            format!(
                "{}\n",
                json!({
                    "sessionId": "sess-new",
                    "cwd": proj.to_string_lossy(),
                    "type": "assistant",
                    "timestamp": t2_iso,
                    "message": {
                        "id": "m-new",
                        "model": "claude-opus-4-6",
                        "usage": { "input_tokens": 9999, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0, "output_tokens": 200 }
                    }
                })
            ),
        )
        .unwrap();

        let cache = ContextUsageCache::default();

        // Session 10 started around t1_ms => matches sess-old (closest start timestamp)
        let snap1 = cache.query(
            &home,
            &ContextUsageRequest {
                session_id: 10,
                cli_id: "claude".into(),
                cwd: proj.to_string_lossy().into_owned(),
                resume_id: None,
                started_at_ms: t1_ms - 500,
                mode: Some("new".into()),
            },
        );
        assert_eq!(snap1.session_ref, "sess-old");
        assert_eq!(snap1.context_tokens, Some(1_111));

        // Session 20 started around t2_ms => matches sess-new (not already claimed + closest start)
        let snap2 = cache.query(
            &home,
            &ContextUsageRequest {
                session_id: 20,
                cli_id: "claude".into(),
                cwd: proj.to_string_lossy().into_owned(),
                resume_id: None,
                started_at_ms: t2_ms - 500,
                mode: Some("new".into()),
            },
        );
        assert_eq!(snap2.session_ref, "sess-new");
        assert_eq!(snap2.context_tokens, Some(9_999));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn mode_new_rejects_stale_files_while_continue_accepts_them() {
        let home = temp_home("mode-filter");
        let proj = home.join("stale-repo");
        let pi_dir = home.join(".pi").join("agent").join("sessions");
        fs::create_dir_all(&pi_dir).unwrap();

        let file = pi_dir.join("old.jsonl");
        fs::write(
            &file,
            format!(
                "{}\n{}\n",
                json!({ "type": "session", "id": "pi-old", "cwd": proj.to_string_lossy(), "timestamp": "2026-11-29T10:00:00Z" }),
                json!({
                    "type": "message",
                    "timestamp": "2026-11-29T10:05:00Z",
                    "message": {
                        "role": "assistant",
                        "model": "claude-sonnet-4-5",
                        "stopReason": "stop",
                        "usage": { "input": 1000, "output": 200, "cacheRead": 4000, "cacheWrite": 0, "totalTokens": 5200 }
                    }
                })
            ),
        )
        .unwrap();

        let cache = ContextUsageCache::default();
        // Simulate a brand-new session started 60s in the future relative to file mtime.
        let future_start = now_ms() + 60_000;
        let snap_new = cache.query(
            &home,
            &ContextUsageRequest {
                session_id: 40,
                cli_id: "pi".into(),
                cwd: proj.to_string_lossy().into_owned(),
                resume_id: None,
                started_at_ms: future_start,
                mode: Some("new".into()),
            },
        );
        assert!(!snap_new.available);

        let snap_cont = cache.query(
            &home,
            &ContextUsageRequest {
                session_id: 41,
                cli_id: "pi".into(),
                cwd: proj.to_string_lossy().into_owned(),
                resume_id: None,
                started_at_ms: future_start,
                mode: Some("continue".into()),
            },
        );
        assert!(snap_cont.available);
        assert_eq!(snap_cont.context_tokens, Some(5_200));
        assert_eq!(snap_cont.context_window, Some(200_000));
        assert!(snap_cont.window_estimated);

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn codex_head_finds_turn_context_past_128kib() {
        let home = temp_home("codex-head-180k");
        let proj = home.join("deep-head-repo");
        let sessions = home.join(".codex").join("sessions").join("2026").join("11");
        fs::create_dir_all(&sessions).unwrap();

        let file = sessions.join("rollout-2026-11-29-cx-head180k.jsonl");
        let mut f = File::create(&file).unwrap();
        // Line 0: ~30 KiB session_meta without `model`.
        writeln!(
            f,
            "{}",
            json!({
                "timestamp": "2026-11-29T14:09:41Z",
                "type": "session_meta",
                "payload": {
                    "id": "cx-head180k",
                    "cwd": proj.to_string_lossy(),
                    "timestamp": "2026-11-29T14:09:41Z",
                    "instructions": "i".repeat(30_000)
                }
            })
        )
        .unwrap();
        // Lines 1..6: ~160 KiB of initial response_item / world_state pushing turn_context past 180 KiB.
        let world_item = json!({
            "type": "response_item",
            "payload": { "role": "developer", "content": "w".repeat(32_000) }
        })
        .to_string();
        for _ in 0..5 {
            writeln!(f, "{world_item}").unwrap();
        }
        // Line 7: turn_context starting past 180 KiB (~190 KiB).
        writeln!(
            f,
            "{}",
            json!({
                "timestamp": "2026-11-29T14:09:44Z",
                "type": "turn_context",
                "payload": {
                    "cwd": proj.to_string_lossy(),
                    "model": "gpt-6.2-sol"
                }
            })
        )
        .unwrap();
        // Push token_count past 512 KiB tail so tail chunk alone does NOT contain turn_context.
        let body_filler = json!({
            "type": "response_item",
            "payload": { "role": "assistant", "content": "b".repeat(4_000) }
        })
        .to_string();
        for _ in 0..170 {
            writeln!(f, "{body_filler}").unwrap();
        }
        writeln!(
            f,
            "{}",
            json!({
                "timestamp": "2026-11-29T14:52:44Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": { "input_tokens": 42444764, "output_tokens": 47609, "total_tokens": 42492373 },
                        "last_token_usage": { "input_tokens": 341739, "cached_input_tokens": 334976, "output_tokens": 364, "total_tokens": 342103 },
                        "model_context_window": 475000
                    }
                }
            })
        )
        .unwrap();
        drop(f);

        let cache = ContextUsageCache::default();
        let snap = cache.query(
            &home,
            &ContextUsageRequest {
                session_id: 50,
                cli_id: "codex".into(),
                cwd: proj.to_string_lossy().into_owned(),
                resume_id: Some("cx-head180k".into()),
                started_at_ms: now_ms(),
                mode: Some("resume".into()),
            },
        );
        assert!(snap.available);
        assert_eq!(snap.model.as_deref(), Some("gpt-6.2-sol"));
        assert_eq!(snap.context_tokens, Some(342_103));
        assert_eq!(snap.context_window, Some(475_000));
        assert!(!snap.window_estimated);

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn matches_antigravity_no_workspace_session_only_for_home_dir() {
        let home = std::env::temp_dir().join(format!("tm-ctx-agy-home-{}", uuid::Uuid::new_v4()));
        let other_proj = home.join("other-proj");
        fs::create_dir_all(&other_proj).unwrap();

        let logs_dir = home
            .join(".gemini")
            .join("antigravity-cli")
            .join("brain")
            .join("16ed08f1-41f9-4a01-815a-03b34129dd02")
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&logs_dir).unwrap();
        let file = logs_dir.join("transcript.jsonl");

        let mut f = File::create(&file).unwrap();
        let start_ts = "2026-11-30T15:58:52Z";
        let end_ts = "2026-11-30T15:58:57Z";
        let started_ms = parse_timestamp_ms(Some(start_ts)).unwrap();
        writeln!(
            f,
            "{}",
            json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "created_at": start_ts,
                "content": "<USER_REQUEST>\nhello\n</USER_REQUEST>"
            })
        )
        .unwrap();
        writeln!(
            f,
            "{}",
            json!({
                "step_index": 1,
                "source": "SYSTEM_SDK",
                "type": "SYSTEM_MESSAGE",
                "created_at": start_ts,
                "content": "CodeGraph 状态：当前为平时对话（无活动项目工作区），已禁用 CodeGraph。"
            })
        )
        .unwrap();
        writeln!(
            f,
            "{}",
            json!({
                "step_index": 2,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "created_at": start_ts,
                "model": "gemini-4-neon-high",
                "input_tokens": 2706,
                "cache_read_tokens": 18586,
                "output_tokens": 627,
                "tool_calls": [{ "name": "run_command" }]
            })
        )
        .unwrap();
        writeln!(
            f,
            "{}",
            json!({
                "step_index": 3,
                "source": "MODEL",
                "type": "GENERIC",
                "created_at": end_ts,
                "content": "done"
            })
        )
        .unwrap();
        drop(f);

        let cache = ContextUsageCache::default();
        // Should NOT match an unrelated project directory
        let proj_snap = cache.query(
            &home,
            &ContextUsageRequest {
                session_id: 91,
                cli_id: "antigravity".into(),
                cwd: other_proj.to_string_lossy().into_owned(),
                resume_id: None,
                started_at_ms: started_ms,
                mode: Some("new".into()),
            },
        );
        assert!(!proj_snap.available);

        // SHOULD match when the session cwd is the home directory itself
        let home_snap = cache.query(
            &home,
            &ContextUsageRequest {
                session_id: 92,
                cli_id: "antigravity".into(),
                cwd: home.to_string_lossy().into_owned(),
                resume_id: None,
                started_at_ms: started_ms,
                mode: Some("new".into()),
            },
        );
        assert!(home_snap.available);
        assert_eq!(home_snap.source, "transcript");
        assert_eq!(home_snap.model.as_deref(), Some("gemini-4-neon-high"));
        assert_eq!(home_snap.cache_read_tokens, Some(18_586));
        assert_eq!(home_snap.stats.total_cache_read_tokens, Some(18_586));
        assert!(home_snap.stats.output_tokens_per_sec.unwrap_or(0.0) > 100.0);

        let _ = fs::remove_dir_all(&home);
    }
}
