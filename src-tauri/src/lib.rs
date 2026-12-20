mod db;
mod record_commands;
mod privacy;
mod google_oauth;
mod record_archive;
mod record_playback;
mod embeddings;
mod keywords;
#[cfg(feature = "direct-distribution")]
mod oauth_dev_bridge;
#[cfg(not(feature = "direct-distribution"))]
mod oauth_dev_bridge {
    /// Keep one invoke-handler shape across distributions while compiling the loopback
    /// listener itself completely out of the App Store binary.
    #[tauri::command]
    pub fn start_oauth_dev_bridge_listener(
        _app: tauri::AppHandle,
        args: serde_json::Value,
    ) -> Result<u16, String> {
        let _ = args;
        Err("browser-loopback sign-in is unavailable in this distribution".to_string())
    }
}
mod recall;
mod themes;

#[cfg(all(feature = "direct-distribution", feature = "mas"))]
compile_error!("direct-distribution and mas are mutually exclusive build features");

#[cfg(test)]
mod thought_trail;

#[cfg(target_os = "macos")]
mod native_apple_sign_in;

#[cfg(target_os = "macos")]
mod speech;
mod transcript_retry;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod window_lifecycle;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod tray_capture;

use base64::Engine;
use chrono::TimeZone;
use db::{Db, SpaceFilter};
use keywords::{
    capture_continuation_max_days, capture_continuation_min_overlap, extract_keywords,
    keyword_overlap, shared_keywords, thought_trail_candidates, thought_trail_max_related,
    thought_trail_min_overlap, thought_trail_similarity,
};
use std::fs;
use std::fs::File;
use std::io::Write;
use std::path::PathBuf;
use std::sync::mpsc;
use rand::seq::SliceRandom;
#[cfg(target_os = "macos")]
use std::sync::Arc;
#[cfg(target_os = "macos")]
use tauri::Emitter;
use tauri::Manager;

fn resolve_space_filter(db: &Db, raw: Option<String>) -> Result<SpaceFilter, String> {
    match raw.as_deref() {
        None | Some("") => Ok(SpaceFilter::All),
        Some("inbox") => Ok(SpaceFilter::Inbox),
        Some(id) => {
            if db.space_id_valid(id).map_err(|e| e.to_string())? {
                Ok(SpaceFilter::Space(id.to_string()))
            } else {
                Err(format!("unknown space: {}", id))
            }
        }
    }
}

fn parse_created_at(iso: &str) -> Option<chrono::DateTime<chrono::Utc>> {
    chrono::DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.with_timezone(&chrono::Utc))
}

fn format_ago(
    created: chrono::DateTime<chrono::Utc>,
    now: chrono::DateTime<chrono::Utc>,
) -> String {
    let d = (now - created).num_days();
    if d >= 365 {
        let y = d / 365;
        format!("{} year{} ago", y, if y == 1 { "" } else { "s" })
    } else if d >= 30 {
        let m = d / 30;
        format!("{} month{} ago", m, if m == 1 { "" } else { "s" })
    } else if d >= 7 {
        let w = d / 7;
        format!("{} week{} ago", w, if w == 1 { "" } else { "s" })
    } else if d >= 1 {
        format!("{} day{} ago", d, if d == 1 { "" } else { "s" })
    } else {
        "earlier today".to_string()
    }
}

/// Memory-style reason for temporal recall (24h / 7d / 30d anchors).
fn temporal_reason_anchor(anchor: &str) -> &'static str {
    match anchor {
        "24h" => "From yesterday",
        "7d" => "From last week",
        "30d" => "From about a month ago",
        _ => "From a while ago",
    }
}

/// Simple importance score from existing signals: pinned, edited, opened.
/// Used only as a small ranking boost in recall (resurface, thought trail).
/// Formula: pin_weight (1 if pinned) + edit_weight (capped) + open_weight (capped).
const IMPORTANCE_PIN: f64 = 1.0;
const IMPORTANCE_EDIT_FACTOR: f64 = 0.5;
const IMPORTANCE_EDIT_CAP: f64 = 2.0;
const IMPORTANCE_OPEN_FACTOR: f64 = 0.2;
const IMPORTANCE_OPEN_CAP: f64 = 1.5;

fn importance_score(entry: &db::EntryRow, pinned_ids: &std::collections::HashSet<String>) -> f64 {
    let pin = if pinned_ids.contains(&entry.id) {
        IMPORTANCE_PIN
    } else {
        0.0
    };
    let edit = (entry.edit_count as f64 * IMPORTANCE_EDIT_FACTOR).min(IMPORTANCE_EDIT_CAP);
    let open = (entry.open_count as f64 * IMPORTANCE_OPEN_FACTOR).min(IMPORTANCE_OPEN_CAP);
    pin + edit + open
}

/// Boost factor for recall ranking: 1.0 + small weight * importance (max ~1.2).
const IMPORTANCE_BOOST_WEIGHT: f64 = 0.08;

fn importance_boost(importance: f64) -> f64 {
    1.0 + IMPORTANCE_BOOST_WEIGHT * importance
}

/// Native Sign in with Apple → Firebase `OAuthProvider.credentialFromJSON` (`idToken` + unhashed `nonce`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAppleSignInResult {
    pub id_token: String,
    pub raw_nonce: String,
}

#[tauri::command]
async fn native_apple_sign_in(app: tauri::AppHandle) -> Result<NativeAppleSignInResult, String> {
    #[cfg(target_os = "macos")]
    {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || native_apple_sign_in::run(&app))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("Native Sign in with Apple is only available on macOS.".to_string())
    }
}

#[tauri::command]
fn cancel_native_apple_sign_in(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        native_apple_sign_in::cancel(&app)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(())
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FirestoreEntryIn {
    shared_from: Option<String>,
    id: String,
    text: String,
    created_at: String,
}

/// Ingest remote entries (Firestore pull). Idempotent per mobile sync.md: existing `id` skipped.
#[tauri::command(async)]
fn ingest_firestore_entries(
    db: tauri::State<Db>,
    entries: Vec<FirestoreEntryIn>,
) -> Result<u32, String> {
    let senders: Vec<_> = entries.iter().filter_map(|row| {
        row.shared_from.as_ref().map(|name| (row.id.clone(), name.clone()))
    }).collect();
    let batch: Vec<(String, String, String)> = entries
        .into_iter()
        .map(|e| (e.id, e.text, e.created_at))
        .collect();
    let inserted = db
        .ingest_firestore_entries(&batch)
        .map_err(|e| e.to_string())?;
    // Anything that just arrived from mobile becomes a fragment, or the Record would
    // silently diverge from the table sync writes into.
    db.project_entries_into_record().map_err(|e| e.to_string())?;
    let attributed = db.apply_contact_senders(&senders).map_err(|e| e.to_string())?;
    Ok(inserted.max(attributed))
}

#[tauri::command(async)]
fn enqueue_sync_tombstone(db: tauri::State<Db>, entry_id: String) -> Result<(), String> {
    db.enqueue_sync_tombstone(&entry_id).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn list_sync_tombstone_outbox(db: tauri::State<Db>) -> Result<Vec<String>, String> {
    db.list_sync_tombstone_outbox().map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn list_due_sync_tombstone_outbox(
    db: tauri::State<Db>,
    min_age_secs: i64,
) -> Result<Vec<String>, String> {
    db.list_due_sync_tombstone_outbox(min_age_secs)
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn remove_sync_tombstone_outbox(db: tauri::State<Db>, entry_id: String) -> Result<(), String> {
    db.remove_sync_tombstone_outbox(&entry_id)
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn clear_sync_tombstone_outbox_all(db: tauri::State<Db>) -> Result<(), String> {
    db.clear_sync_tombstone_outbox_all().map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn clear_firestore_ingest_suppression(db: tauri::State<Db>, entry_id: String) -> Result<(), String> {
    db.clear_firestore_ingest_suppression(&entry_id)
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn delete_local_entries_for_sync(
    app: tauri::AppHandle,
    db: tauri::State<Db>,
    entry_ids: Vec<String>,
) -> Result<u32, String> {
    let removed = db.delete_local_entries_for_sync(&entry_ids).map_err(|e| e.to_string())?;
    let dir = audio_dir(&app)?;
    let cutoff = db::erasure::permanence_cutoff(chrono::Utc::now());
    let report = db::erasure::erase_removed_voice(&db, &dir, &cutoff);
    if !report.kept.is_empty() {
        eprintln!("[bridge] remote deletion file cleanup will retry for {} moments", report.kept.len());
    }
    Ok(removed)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteEntryThemeIn {
    theme_id: String,
    confidence: f64,
    source: String,
    locked: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyRemoteEntryThemeIn {
    entry_id: String,
    theme: Option<RemoteEntryThemeIn>,
}

#[tauri::command(async)]
fn apply_remote_entry_theme(
    db: tauri::State<Db>,
    input: ApplyRemoteEntryThemeIn,
) -> Result<bool, String> {
    let theme = input.theme.map(|t| crate::db::EntryThemeRow {
        theme_id: t.theme_id,
        confidence: t.confidence,
        source: t.source,
        locked: t.locked,
    });
    db.apply_remote_entry_theme(&input.entry_id, theme.as_ref())
        .map_err(|e| e.to_string())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteUserThemeIn {
    id: String,
    label: String,
    sort_order: i32,
}

#[tauri::command(async)]
fn ingest_remote_user_themes(
    db: tauri::State<Db>,
    rows: Vec<RemoteUserThemeIn>,
) -> Result<u32, String> {
    let batch: Vec<(String, String, i32)> = rows
        .into_iter()
        .map(|r| (r.id, r.label, r.sort_order))
        .collect();
    db.ingest_remote_user_themes(&batch)
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn apply_remote_user_theme_tombstones(
    db: tauri::State<Db>,
    theme_ids: Vec<String>,
) -> Result<u32, String> {
    db.apply_remote_user_theme_tombstones(&theme_ids)
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UserThemeOutboxRowOut {
    theme_id: String,
    op: String,
    label: Option<String>,
    sort_order: Option<i32>,
}

#[tauri::command(async)]
fn list_sync_user_theme_outbox(db: tauri::State<Db>) -> Result<Vec<UserThemeOutboxRowOut>, String> {
    db.list_sync_user_theme_outbox()
        .map(|rows| {
            rows.into_iter()
                .map(|(theme_id, op, label, sort_order)| UserThemeOutboxRowOut {
                    theme_id,
                    op,
                    label,
                    sort_order,
                })
                .collect()
        })
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn remove_sync_user_theme_outbox(db: tauri::State<Db>, theme_id: String) -> Result<(), String> {
    db.remove_sync_user_theme_outbox(&theme_id)
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn clear_sync_user_theme_outbox_all(db: tauri::State<Db>) -> Result<(), String> {
    db.clear_sync_user_theme_outbox_all()
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn clear_user_theme_ingest_suppression(db: tauri::State<Db>, theme_id: String) -> Result<(), String> {
    db.clear_user_theme_ingest_suppression(&theme_id)
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn enqueue_all_local_user_themes_for_sync(db: tauri::State<Db>) -> Result<(), String> {
    db.enqueue_all_local_user_themes_for_sync()
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn list_entry_ids_with_themes(db: tauri::State<Db>) -> Result<Vec<String>, String> {
    db.list_entry_ids_with_themes()
        .map_err(|e| e.to_string())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateEntryIn {
    text: String,
    #[serde(default)]
    space_id: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreEntryIn {
    id: String,
    text: String,
    created_at: String,
    #[serde(default)]
    space_id: Option<String>,
}

fn validated_space_for_write(db: &Db, space_id: &Option<String>) -> Result<Option<String>, String> {
    match space_id.as_deref() {
        None | Some("") => Ok(None),
        Some(id) => {
            if db.space_id_valid(id).map_err(|e| e.to_string())? {
                Ok(Some(id.to_string()))
            } else {
                Err(format!("unknown space: {}", id))
            }
        }
    }
}

#[tauri::command(async)]
fn create_entry(db: tauri::State<Db>, input: CreateEntryIn) -> Result<String, String> {
    let trimmed = input.text.trim();
    if trimmed.is_empty() {
        return Err("a thought cannot be empty".to_string());
    }
    let sid = validated_space_for_write(&db, &input.space_id)?;
    let id = uuid::Uuid::new_v4().to_string();
    let created_at = chrono::Utc::now().to_rfc3339();
    db.create_entry(&id, trimmed, &created_at, sid.as_deref())
        .map_err(|e| e.to_string())?;
    Ok(id)
}

#[tauri::command(async)]
fn restore_entry(db: tauri::State<Db>, input: RestoreEntryIn) -> Result<String, String> {
    let trimmed = input.text.trim();
    if trimmed.is_empty() {
        return Err("a thought cannot be empty".to_string());
    }
    let sid = validated_space_for_write(&db, &input.space_id)?;
    match db.create_entry(&input.id, trimmed, &input.created_at, sid.as_deref()) {
        Ok(()) => Ok(input.id),
        Err(e) => {
            if e.to_string().contains("UNIQUE constraint") {
                let new_id = uuid::Uuid::new_v4().to_string();
                db.create_entry(&new_id, trimmed, &input.created_at, sid.as_deref())
                    .map_err(|e| e.to_string())?;
                Ok(new_id)
            } else {
                Err(e.to_string())
            }
        }
    }
}

#[tauri::command(async)]
fn generate_embedding(app: tauri::AppHandle, entry_id: String) -> Result<(), String> {
    let text = {
        let db = app.state::<Db>();
        let entry = db
            .get_entry_by_id(&entry_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "thought not found".to_string())?;
        entry.text
    };
    std::thread::spawn(move || {
        let db = app.state::<Db>();
        if let Err(e) = store_embedding_for_entry(&db, &entry_id, &text) {
            log::warn!("embedding refresh failed for {}: {}", entry_id, e);
        }
    });
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct EntryThemeOut {
    theme_id: String,
    confidence: f64,
    source: String,
    locked: bool,
}

fn classify_entry_theme_for_entry(db: &Db, entry_id: &str) -> Result<(), String> {
    let entry = db
        .get_entry_by_id(entry_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "thought not found".to_string())?;
    if db
        .entry_theme_locked(entry_id)
        .map_err(|e| e.to_string())?
    {
        return Ok(());
    }
    if let Some(classification) = themes::classify_entry_text(&entry.text) {
        db.upsert_entry_theme(
            entry_id,
            &classification.theme_id,
            classification.confidence,
            classification.source,
        )
        .map_err(|e| e.to_string())?;
    } else {
        db.clear_entry_theme_if_unlocked(entry_id)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command(async)]
fn classify_entry_theme(db: tauri::State<Db>, entry_id: String) -> Result<(), String> {
    classify_entry_theme_for_entry(&db, &entry_id)
}

#[tauri::command(async)]
fn get_entry_theme(
    db: tauri::State<Db>,
    entry_id: String,
) -> Result<Option<EntryThemeOut>, String> {
    let row = db.get_entry_theme(&entry_id).map_err(|e| e.to_string())?;
    Ok(row.map(|r| EntryThemeOut {
        theme_id: r.theme_id,
        confidence: r.confidence,
        source: r.source,
        locked: r.locked,
    }))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetEntryThemeIn {
    entry_id: String,
    theme_id: Option<String>,
    locked: bool,
}

#[tauri::command(async)]
fn set_entry_theme(db: tauri::State<Db>, input: SetEntryThemeIn) -> Result<(), String> {
    if let Some(theme_id) = input.theme_id.as_deref() {
        if !db.theme_id_valid(theme_id).map_err(|e| e.to_string())? {
            return Err("invalid theme".into());
        }
    }
    db.set_entry_theme(
        &input.entry_id,
        input.theme_id.as_deref(),
        input.locked,
    )
    .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UserThemeOut {
    id: String,
    label: String,
    sort_order: i32,
}

fn user_theme_out(row: crate::db::UserThemeRow) -> UserThemeOut {
    UserThemeOut {
        id: row.id,
        label: row.label,
        sort_order: row.sort_order,
    }
}

#[tauri::command(async)]
fn list_user_themes(db: tauri::State<Db>) -> Result<Vec<UserThemeOut>, String> {
    let rows = db.list_user_themes().map_err(|e| e.to_string())?;
    Ok(rows.into_iter().map(user_theme_out).collect())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateUserThemeIn {
    label: String,
}

#[tauri::command(async)]
fn create_user_theme(
    db: tauri::State<Db>,
    input: CreateUserThemeIn,
) -> Result<UserThemeOut, String> {
    let row = db
        .create_user_theme(&input.label)
        .map_err(|e| e.to_string())?;
    Ok(user_theme_out(row))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateUserThemeIn {
    id: String,
    label: String,
}

#[tauri::command(async)]
fn update_user_theme(
    db: tauri::State<Db>,
    input: UpdateUserThemeIn,
) -> Result<UserThemeOut, String> {
    let row = db
        .update_user_theme(&input.id, &input.label)
        .map_err(|e| e.to_string())?;
    Ok(user_theme_out(row))
}

#[tauri::command(async)]
fn delete_user_theme(db: tauri::State<Db>, id: String) -> Result<(), String> {
    db.delete_user_theme(&id).map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ThemeCountOut {
    theme_id: String,
    count: i64,
}

#[tauri::command(async)]
fn list_theme_counts(db: tauri::State<Db>) -> Result<Vec<ThemeCountOut>, String> {
    let rows = db
        .list_theme_counts(crate::db::THEME_RECALL_MIN_CONFIDENCE)
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|(theme_id, count)| ThemeCountOut { theme_id, count })
        .collect())
}

#[tauri::command(async)]
fn list_theme_counts_recent(
    db: tauri::State<Db>,
    days: Option<u32>,
) -> Result<Vec<ThemeCountOut>, String> {
    let days = days.unwrap_or(7).max(1);
    let cutoff = chrono::Utc::now() - chrono::Duration::days(days as i64);
    let since = cutoff.to_rfc3339();
    let rows = db
        .list_theme_counts_since(crate::db::THEME_RECALL_MIN_CONFIDENCE, &since)
        .map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|(theme_id, count)| ThemeCountOut { theme_id, count })
        .collect())
}

/// Minimum cosine similarity for an entry to appear in "Related thoughts".
/// Without this, the top-N by score included weak matches (e.g. entry about Tauri → movie title).
/// Embedding similarity has no cutoff, so unrelated text can still score 0.2–0.4; we require ~0.5+.
const MIN_RELATED_SIMILARITY: f32 = 0.5;

/// Recent entries scanned for missing embeddings (aligned with thought-trail candidate window).
const RELATED_EMBED_BACKFILL_SCAN: usize = 250;
/// Cap embeddings computed per related lookup so first detail open stays responsive.
const RELATED_EMBED_BACKFILL_PER_CALL: usize = 32;

fn store_embedding_for_entry(db: &Db, entry_id: &str, text: &str) -> Result<(), String> {
    let vec = embeddings::embed_text(text).map_err(|e| e.to_string())?;
    db.insert_embedding(entry_id, &vec)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Index the current entry and recent rows missing embeddings (frontend `generate_embedding` is fire-and-forget and can fail silently).
fn ensure_embeddings_for_related_search(db: &Db, entry_id: &str) -> Result<(), String> {
    let current = db
        .get_entry_by_id(entry_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "thought not found".to_string())?;
    if db
        .get_embedding(entry_id)
        .map_err(|e| e.to_string())?
        .is_none()
    {
        store_embedding_for_entry(db, entry_id, &current.text)?;
    }

    let all = db.list_entries().map_err(|e| e.to_string())?;
    let mut embedded_this_call = 0usize;
    for row in all.into_iter().take(RELATED_EMBED_BACKFILL_SCAN) {
        if row.id == entry_id {
            continue;
        }
        if embedded_this_call >= RELATED_EMBED_BACKFILL_PER_CALL {
            break;
        }
        if db
            .get_embedding(&row.id)
            .map_err(|e| e.to_string())?
            .is_some()
        {
            continue;
        }
        match store_embedding_for_entry(db, &row.id, &row.text) {
            Ok(()) => embedded_this_call += 1,
            Err(e) => log::warn!("embedding backfill failed for {}: {}", row.id, e),
        }
    }
    Ok(())
}

/// Filter (id, similarity) pairs by min_sim, sort by score descending, take top `limit` ids.
/// Used by find_similar_entries so threshold is applied before sort/limit; testable in isolation.
fn top_related_ids(mut with_sim: Vec<(String, f32)>, min_sim: f32, limit: usize) -> Vec<String> {
    with_sim.retain(|(_, s)| *s >= min_sim);
    with_sim.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    with_sim.into_iter().take(limit).map(|(id, _)| id).collect()
}

#[tauri::command(async)]
fn find_similar_entries(
    db: tauri::State<Db>,
    entry_id: String,
    limit: u32,
) -> Result<Vec<EntryPayload>, String> {
    ensure_embeddings_for_related_search(&db, &entry_id)?;
    let query_embedding = match db.get_embedding(&entry_id).map_err(|e| e.to_string())? {
        Some(v) => v,
        None => return Ok(vec![]),
    };
    let others = db
        .get_all_embeddings_excluding(&entry_id)
        .map_err(|e| e.to_string())?;
    let limit = if limit == 0 {
        usize::MAX
    } else {
        limit as usize
    };
    let with_sim: Vec<(String, f32)> = others
        .into_iter()
        .map(|(id, emb)| {
            let sim = embeddings::cosine_similarity(&query_embedding, &emb);
            (id, sim)
        })
        .collect();
    let top_ids = top_related_ids(with_sim, MIN_RELATED_SIMILARITY, limit);
    let rows = db.get_entries_by_ids(&top_ids).map_err(|e| e.to_string())?;
    let by_id: std::collections::HashMap<String, db::EntryRow> =
        rows.into_iter().map(|r| (r.id.clone(), r)).collect();
    let out: Vec<EntryPayload> = top_ids
        .into_iter()
        .filter_map(|id| by_id.get(&id))
        .map(|r| entry_row_to_payload(r))
        .collect();
    Ok(out)
}

#[tauri::command(async)]
fn list_entries(
    db: tauri::State<Db>,
    space_filter: Option<String>,
) -> Result<Vec<EntryPayload>, String> {
    let filter = resolve_space_filter(&db, space_filter)?;
    let rows = db
        .list_entries_filtered(&filter)
        .map_err(|e| e.to_string())?;
    Ok(rows.into_iter().map(|r| entry_row_to_payload(&r)).collect())
}

#[tauri::command(async)]
fn list_spaces(db: tauri::State<Db>) -> Result<Vec<SpacePayload>, String> {
    let rows = db.list_spaces().map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|r| SpacePayload {
            id: r.id,
            label: r.label,
            sort_order: r.sort_order,
        })
        .collect())
}

#[tauri::command(async)]
fn get_entry(db: tauri::State<Db>, entry_id: String) -> Result<Option<EntryPayload>, String> {
    let row = db
        .get_entry_by_id(&entry_id)
        .map_err(|e| e.to_string())?;
    Ok(row.as_ref().map(entry_row_to_payload))
}

#[tauri::command(async)]
fn jump_dates_in_month(
    db: tauri::State<Db>,
    year: i32,
    month: u32,
    space_filter: Option<String>,
) -> Result<Vec<String>, String> {
    if !(1970..=2100).contains(&year) || !(1..=12).contains(&month) {
        return Err("invalid year or month".to_string());
    }
    let filter = resolve_space_filter(&db, space_filter)?;
    db.local_entry_dates_in_month(year, month, &filter)
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn jump_anchor_for_local_date(
    db: tauri::State<Db>,
    local_date: String,
    space_filter: Option<String>,
) -> Result<Option<String>, String> {
    let target = chrono::NaiveDate::parse_from_str(&local_date, "%Y-%m-%d")
        .map_err(|_| "invalid date (expected YYYY-MM-DD)".to_string())?;
    let filter = resolve_space_filter(&db, space_filter)?;
    db.jump_anchor_entry_id_for_local_date(target, &filter)
        .map_err(|e| e.to_string())
}

/// Temporal recall: try 24h, 7d, 30d anchors (±3h window); fallback to random past entry.
/// Delegates to recall::select_entry_for_resurface (pure, testable).
#[tauri::command(async)]
fn get_resurfaced_entry(
    db: tauri::State<Db>,
    exclude_ids: Vec<String>,
) -> Result<Option<ResurfacedPayload>, String> {
    get_resurfaced_entry_impl(&*db, exclude_ids, &mut rand::thread_rng())
}

/// Core resurface logic (DB + exclude list + RNG). Used by the command and by integration tests.
pub(crate) fn get_resurfaced_entry_impl<R: rand::RngCore>(
    db: &Db,
    exclude_ids: Vec<String>,
    rng: &mut R,
) -> Result<Option<ResurfacedPayload>, String> {
    let all_rows = db.list_entries().map_err(|e| e.to_string())?;
    let entries: Vec<recall::ResurfaceEntry> = all_rows
        .iter()
        .map(|r| recall::ResurfaceEntry {
            id: r.id.clone(),
            text: r.text.clone(),
            created_at: r.created_at.clone(),
            edit_count: r.edit_count,
            open_count: r.open_count,
            space_id: r.space_id.clone(),
        })
        .collect();
    let pinned_ids: std::collections::HashSet<String> = db
        .list_pinned_entry_ids()
        .map_err(|e| e.to_string())?
        .into_iter()
        .collect();
    let exclude: std::collections::HashSet<&str> = exclude_ids.iter().map(String::as_str).collect();
    let pinned_ref: std::collections::HashSet<&str> =
        pinned_ids.iter().map(String::as_str).collect();
    let now = chrono::Utc::now();
    let result = recall::select_entry_for_resurface(&entries, now, &exclude, &pinned_ref, rng);
    let (picked, anchor) = match result {
        Some(r) => r,
        None => return Ok(None),
    };
    let reason = match anchor {
        recall::Anchor::Anchor24h => temporal_reason_anchor("24h").to_string(),
        recall::Anchor::Anchor7d => temporal_reason_anchor("7d").to_string(),
        recall::Anchor::Anchor30d => temporal_reason_anchor("30d").to_string(),
        recall::Anchor::Fallback => {
            let created = parse_created_at(&picked.created_at).unwrap_or(now);
            format!("From {}.", format_ago(created, now))
        }
    };
    let row = db
        .get_entry_by_id(&picked.id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "thought not found".to_string())?;
    let linked = entries_with_trail_link_ids(&all_rows);
    let row = if linked.contains(&row.id) {
        row
    } else {
        let picked_ts = parse_created_at(&row.created_at).unwrap_or(now);
        let alts: Vec<&db::EntryRow> = all_rows
            .iter()
            .filter(|r| r.id != row.id && !exclude.contains(r.id.as_str()))
            .filter(|r| linked.contains(&r.id))
            .filter(|r| {
                let ts = parse_created_at(&r.created_at).unwrap_or(now);
                (picked_ts - ts).num_days().unsigned_abs() <= 30
            })
            .collect();
        if let Some(alt) = alts.choose(rng) {
            (*alt).clone()
        } else {
            row
        }
    };
    let trail_neighbor_count = thought_trail_neighbor_count_fast(&row, &all_rows);
    Ok(Some(ResurfacedPayload {
        entry: entry_row_to_payload(&row),
        reason,
        trail_neighbor_count: if trail_neighbor_count > 0 {
            Some(trail_neighbor_count)
        } else {
            None
        },
    }))
}

/// Thought trail: related entries ordered as earlier → current → later.
/// Scores by similarity (IDF-weighted keyword overlap) + temporal proximity; importance is a small boost.
#[tauri::command(async)]
fn get_thought_trail(db: tauri::State<Db>, entry_id: String) -> Result<Vec<EntryPayload>, String> {
    let current = db
        .get_entry_by_id(&entry_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "thought not found".to_string())?;
    let pinned_ids: std::collections::HashSet<String> = db
        .list_pinned_entry_ids()
        .map_err(|e| e.to_string())?
        .into_iter()
        .collect();
    let all = db.list_entries().map_err(|e| e.to_string())?;
    let rows = build_thought_trail_rows(&current, &all, &pinned_ids);
    Ok(rows
        .iter()
        .map(|r| {
            if r.id == current.id {
                entry_row_to_payload(r)
            } else {
                entry_row_to_trail_payload(r, &current.text)
            }
        })
        .collect())
}

/// Entry ids with enough keyword overlap for a stream trail dot (fast pairwise scan).
#[tauri::command(async)]
fn list_thought_trail_entry_ids(db: tauri::State<Db>) -> Result<Vec<String>, String> {
    let all = db.list_entries().map_err(|e| e.to_string())?;
    Ok(entries_with_trail_link_ids(&all).into_iter().collect())
}

fn entries_with_trail_link_ids(all: &[db::EntryRow]) -> std::collections::HashSet<String> {
    if all.len() < 2 {
        return std::collections::HashSet::new();
    }
    let min_overlap = thought_trail_min_overlap();
    let token_sets: Vec<std::collections::HashSet<String>> = all
        .iter()
        .map(|r| keywords::token_set(&r.text))
        .collect();
    let mut linked = std::collections::HashSet::new();
    for i in 0..all.len() {
        for j in (i + 1)..all.len() {
            if token_sets[i].intersection(&token_sets[j]).count() >= min_overlap {
                linked.insert(all[i].id.clone());
                linked.insert(all[j].id.clone());
            }
        }
    }
    linked
}

fn thought_trail_neighbor_count_fast(row: &db::EntryRow, all: &[db::EntryRow]) -> usize {
    let min_overlap = thought_trail_min_overlap();
    let max_related = thought_trail_max_related();
    select_thought_trail_candidate_rows(row, all)
        .into_iter()
        .filter(|r| keyword_overlap(&row.text, &r.text) >= min_overlap)
        .take(max_related)
        .count()
}

#[derive(serde::Serialize)]
struct CaptureContinuationHintPayload {
    entry_id: String,
    preview: String,
    days_earlier: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    shared_terms: Option<Vec<String>>,
}

/// Recent entry that strongly overlaps capture text (continuation nudge after save).
#[tauri::command(async)]
fn get_capture_continuation_hint(
    db: tauri::State<Db>,
    text: String,
    exclude_id: Option<String>,
) -> Result<Option<CaptureContinuationHintPayload>, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let min_overlap = capture_continuation_min_overlap();
    let max_days = capture_continuation_max_days();
    let now = chrono::Utc::now();
    let all = db.list_entries().map_err(|e| e.to_string())?;
    let mut best: Option<(db::EntryRow, usize, i64)> = None;
    for row in all {
        if exclude_id.as_deref() == Some(row.id.as_str()) {
            continue;
        }
        let overlap = keyword_overlap(trimmed, &row.text);
        if overlap < min_overlap {
            continue;
        }
        let ts = parse_created_at(&row.created_at).unwrap_or(now);
        let days = (now - ts).num_days();
        if days < 0 || days > max_days {
            continue;
        }
        let replace = match &best {
            None => true,
            Some((_prev, prev_overlap, prev_days)) => {
                overlap > *prev_overlap || (overlap == *prev_overlap && days < *prev_days)
            }
        };
        if replace {
            best = Some((row, overlap, days));
        }
    }
    Ok(best.map(|(row, _, days)| {
        let preview = if row.text.chars().count() > 80 {
            let end = row.text.char_indices().nth(80).map(|(i, _)| i).unwrap_or(row.text.len());
            format!("{}…", row.text[..end].trim_end())
        } else {
            row.text.clone()
        };
        let shared = shared_keywords(trimmed, &row.text, 5);
        CaptureContinuationHintPayload {
            entry_id: row.id,
            preview,
            days_earlier: days,
            shared_terms: if shared.is_empty() {
                None
            } else {
                Some(shared)
            },
        }
    }))
}

#[tauri::command(async)]
fn search_entries(
    db: tauri::State<Db>,
    query: String,
    space_filter: Option<String>,
    theme_filter: Option<String>,
) -> Result<Vec<SearchEntryPayload>, String> {
    let filter = resolve_space_filter(&db, space_filter)?;
    let rows = db
        .search_entries_filtered(&query, &filter, theme_filter.as_deref())
        .map_err(|e| e.to_string())?;
    let limit = keywords::default_topic_limit();
    Ok(rows
        .into_iter()
        .map(|r| {
            let topics = extract_keywords(&r.text, limit);
            SearchEntryPayload {
                id: r.id,
                text: r.text,
                created_at: r.created_at,
                highlighted: r.highlighted,
                topics: if topics.is_empty() {
                    None
                } else {
                    Some(topics)
                },
                space_id: r.space_id,
            }
        })
        .collect())
}

#[tauri::command(async)]
fn pin_entry(db: tauri::State<Db>, entry_id: String) -> Result<(), String> {
    db.get_entry_by_id(&entry_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "thought not found".to_string())?;
    db.insert_pinned(&entry_id).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn unpin_entry(db: tauri::State<Db>, entry_id: String) -> Result<(), String> {
    db.remove_pinned(&entry_id).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn get_pinned_entry_ids(db: tauri::State<Db>) -> Result<Vec<String>, String> {
    db.list_pinned_entry_ids().map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn mark_entry_continuation(
    db: tauri::State<Db>,
    entry_id: String,
    from_offset: i32,
    text: String,
) -> Result<Option<ContinuationMarkerPayload>, String> {
    db.get_entry_by_id(&entry_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "thought not found".to_string())?;
    let marked = db
        .mark_entry_continuation(&entry_id, from_offset, &text)
        .map_err(|e| e.to_string())?;
    Ok(marked.map(|(continuation_from, continuation_at)| ContinuationMarkerPayload {
        continuation_from,
        continuation_at,
    }))
}

#[derive(serde::Serialize)]
struct ContinuationMarkerPayload {
    continuation_from: i32,
    continuation_at: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateShareThreadInput {
    entry_ids: Vec<String>,
    context_note: Option<String>,
    #[serde(default = "default_share_expires_days")]
    expires_in_days: u32,
}

fn default_share_expires_days() -> u32 {
    14
}

#[derive(serde::Serialize)]
struct ShareThreadPayload {
    token: String,
    entry_ids: Vec<String>,
    context_note: Option<String>,
    created_at: String,
    expires_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    revoked_at: Option<String>,
}

fn share_thread_to_payload(row: db::ShareThreadRow) -> ShareThreadPayload {
    ShareThreadPayload {
        token: row.token,
        entry_ids: row.entry_ids,
        context_note: row.context_note,
        created_at: row.created_at,
        expires_at: row.expires_at,
        revoked_at: row.revoked_at,
    }
}

#[tauri::command(async)]
fn create_share_thread(
    db: tauri::State<Db>,
    input: CreateShareThreadInput,
) -> Result<ShareThreadPayload, String> {
    if input.entry_ids.is_empty() {
        return Err("select at least one thought".to_string());
    }
    if input.entry_ids.len() > db::MAX_SHARE_ENTRY_COUNT {
        return Err(format!(
            "at most {} thoughts per thread",
            db::MAX_SHARE_ENTRY_COUNT
        ));
    }
    let days = input.expires_in_days.clamp(1, 90);
    let rows = db
        .get_entries_by_ids(&input.entry_ids)
        .map_err(|e| e.to_string())?;
    if rows.len() != input.entry_ids.len() {
        return Err("one or more thoughts were not found".to_string());
    }
    let token = uuid::Uuid::new_v4().to_string();
    let created_at = chrono::Utc::now().to_rfc3339();
    let expires_at = (chrono::Utc::now() + chrono::Duration::days(days as i64)).to_rfc3339();
    let note = input
        .context_note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    db.insert_share_thread(&token, &input.entry_ids, note, &created_at, &expires_at)
        .map_err(|e| e.to_string())?;
    Ok(ShareThreadPayload {
        token,
        entry_ids: input.entry_ids,
        context_note: note.map(str::to_string),
        created_at,
        expires_at,
        revoked_at: None,
    })
}

#[tauri::command(async)]
fn get_share_thread(
    db: tauri::State<Db>,
    token: String,
) -> Result<Option<ShareThreadPayload>, String> {
    let row = db
        .get_share_thread_row(&token)
        .map_err(|e| e.to_string())?;
    Ok(row
        .filter(db::share_thread_is_active)
        .map(share_thread_to_payload))
}

#[tauri::command(async)]
fn list_share_threads(db: tauri::State<Db>) -> Result<Vec<ShareThreadPayload>, String> {
    let rows = db.list_share_thread_rows().map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .filter(db::share_thread_is_active)
        .map(share_thread_to_payload)
        .collect())
}

#[tauri::command(async)]
fn revoke_share_thread(db: tauri::State<Db>, token: String) -> Result<(), String> {
    if db.revoke_share_thread(&token).map_err(|e| e.to_string())? {
        Ok(())
    } else {
        Err("sharing link not found or already revoked".to_string())
    }
}

#[tauri::command(async)]
fn write_utf8_file(path: String, contents: String) -> Result<(), String> {
    std::fs::write(path, contents).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn update_entry(db: tauri::State<Db>, entry_id: String, text: String) -> Result<(), String> {
    db.get_entry_by_id(&entry_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "thought not found".to_string())?;
    db.update_entry_text(&entry_id, &text)
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command(async)]
fn set_entry_space(
    db: tauri::State<Db>,
    entry_id: String,
    space_id: Option<String>,
) -> Result<(), String> {
    db.get_entry_by_id(&entry_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "thought not found".to_string())?;
    let sid = validated_space_for_write(&db, &space_id)?;
    db.update_entry_space(&entry_id, sid.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn record_entry_open(db: tauri::State<Db>, entry_id: String) -> Result<(), String> {
    db.record_entry_open(&entry_id).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn delete_entry(db: tauri::State<Db>, entry_id: String) -> Result<(), String> {
    db.get_entry_by_id(&entry_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "thought not found".to_string())?;
    db.delete_entry(&entry_id).map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn delete_all_entries(db: tauri::State<Db>) -> Result<(), String> {
    db.delete_all_entries().map_err(|e| e.to_string())
}

#[tauri::command(async)]
fn export_entries(db: tauri::State<Db>, app: tauri::AppHandle, path: String) -> Result<(), String> {
    let mut rows = db.list_entries().map_err(|e| e.to_string())?;
    rows.reverse();
    let dest = PathBuf::from(&path);
    let export = privacy::ProtectedExport::new(&app, dest)?;
    let file = File::create(&export.temporary).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipWriter::new(file);
    let opts =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for row in rows {
        export.check(&app)?;
        let dt = parse_created_at(&row.created_at)
            .ok_or_else(|| format!("invalid created_at: {}", row.created_at))?;
        let filename = format!("{}.md", dt.format("%Y-%m-%d-%H-%M-%S"));
        let space_line = match &row.space_id {
            Some(s) => format!("space_id: {}\n", s),
            None => String::new(),
        };
        let frontmatter = format!(
            "---\ncreated_at: {}\n{}app: chinotto\nversion: {}\n---\n\n",
            row.created_at,
            space_line,
            env!("CARGO_PKG_VERSION")
        );
        let content = format!("{}{}", frontmatter, row.text);
        let entry_path = format!("chinotto-export/entries/{}", filename);
        zip.start_file(entry_path, opts)
            .map_err(|e| e.to_string())?;
        zip.write_all(content.as_bytes())
            .map_err(|e| e.to_string())?;
    }
    zip.finish().map_err(|e| e.to_string())?;
    export.commit(&app)?;
    Ok(())
}

/// The whole Record, as plain text and audio, in one zip in Downloads.
///
/// Plain text on purpose. An export exists so the record can outlive this program, and a
/// format only this program reads is not an escape hatch. The audio travels beside it
/// because the recording is the material — the transcript is derived from it, and an export
/// that kept only the derivation would be throwing the original away.
#[tauri::command(async)]
fn export_record(
    db: tauri::State<Db>,
    app: tauri::AppHandle,
    path: Option<String>,
) -> Result<String, String> {
    let dest = if let Some(path) = path {
        PathBuf::from(path)
    } else {
        let downloads = app
            .path()
            .download_dir()
            .map_err(|e| e.to_string())?;
        fs::create_dir_all(&downloads).map_err(|e| e.to_string())?;
        downloads.join("chinotto-record.zip")
    };
    let name = dest
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("export destination has no file name")?
        .to_string();

    let export = privacy::ProtectedExport::new(&app, dest)?;
    db.write_record_archive(&export.temporary, &audio_dir(&app)?, &|| export.check(&app))?;
    export.commit(&app)?;
    Ok(name)
}

/// When the most recent automatic backup was taken, so settings can say so truthfully.
#[tauri::command(async)]
fn last_backup_at(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let (_db_path, backups_dir) = backup_paths(&app)?;
    let Ok(entries) = fs::read_dir(&backups_dir) else {
        return Ok(None);
    };
    let mut newest: Option<std::time::SystemTime> = None;
    for e in entries.flatten() {
        let Ok(meta) = e.metadata() else { continue };
        let Ok(modified) = meta.modified() else { continue };
        if newest.map_or(true, |n| modified > n) {
            newest = Some(modified);
        }
    }
    Ok(newest.map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339()))
}

/// Opens System Settings at the microphone pane.
///
/// The product cannot grant itself the microphone and must not pretend otherwise: when the
/// mac has said no, the only honest affordance is the door to where the answer lives.
#[tauri::command(async)]
fn open_microphone_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::NSWorkspace;
        use objc2_foundation::{NSString, NSURL};

        let raw = NSString::from_str(
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
        );
        let url = NSURL::URLWithString(&raw).ok_or("invalid System Settings URL")?;
        if !NSWorkspace::sharedWorkspace().openURL(&url) {
            return Err("macOS did not open microphone settings".to_string());
        }
    }
    Ok(())
}

/// Shows the menu-bar capture panel, for settings' "try it".
///
/// It used to emit the capture shortcut, which focuses the window's own edge — so "try it"
/// demonstrated the thing you were already looking at and never the panel it names. The
/// panel is its own surface and this is the one place that says so from inside the app.
#[tauri::command(async)]
fn open_tray_capture(app: tauri::AppHandle) -> Result<(), String> {
    tray_capture::show_capture_popover(&app, None);
    Ok(())
}

const BACKUP_RETENTION_COUNT: usize = 7;
const AUTO_BACKUP_COOLDOWN_HOURS: i64 = 24;

fn backup_paths(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let db_path = base.join("chinotto.db");
    let backups_dir = base.join("chinotto-backups");
    Ok((db_path, backups_dir))
}

fn prune_old_backups(backups_dir: &std::path::Path) -> Result<(), String> {
    let mut entries: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for e in fs::read_dir(backups_dir).map_err(|e| e.to_string())? {
        let e = e.map_err(|e| e.to_string())?;
        let path = e.path();
        if path.extension().map_or(false, |e| e == "db") {
            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                if let Some(suffix) = stem.strip_prefix("chinotto-") {
                    if chrono::NaiveDateTime::parse_from_str(suffix, "%Y-%m-%d-%H-%M").is_ok() {
                        if let Ok(meta) = e.metadata() {
                            if let Ok(modified) = meta.modified() {
                                entries.push((modified, path));
                            }
                        }
                    }
                }
            }
        }
    }
    if entries.len() <= BACKUP_RETENTION_COUNT {
        return Ok(());
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in entries.into_iter().skip(BACKUP_RETENTION_COUNT) {
        let _ = fs::remove_file(&path);
    }
    Ok(())
}

#[tauri::command(async)]
fn create_backup(app: tauri::AppHandle) -> Result<(), String> {
    let (db_path, backups_dir) = backup_paths(&app)?;
    if !db_path.exists() {
        return Err("Database file not found.".to_string());
    }
    fs::create_dir_all(&backups_dir).map_err(|e| e.to_string())?;
    let timestamp = chrono::Utc::now().format("%Y-%m-%d-%H-%M");
    let backup_name = format!("chinotto-{}.db", timestamp);
    let backup_path = backups_dir.join(&backup_name);
    fs::copy(&db_path, &backup_path).map_err(|e| e.to_string())?;
    prune_old_backups(&backups_dir)?;
    Ok(())
}

#[tauri::command(async)]
fn create_backup_if_needed(app: tauri::AppHandle) -> Result<(), String> {
    let (db_path, backups_dir) = backup_paths(&app)?;
    if !db_path.exists() {
        return Ok(());
    }
    if !backups_dir.exists() {
        return create_backup(app);
    }
    let mut latest: Option<chrono::DateTime<chrono::Utc>> = None;
    for e in fs::read_dir(&backups_dir).map_err(|e| e.to_string())? {
        let e = e.map_err(|e| e.to_string())?;
        let path = e.path();
        if path.extension().map_or(false, |e| e == "db") {
            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                if let Some(suffix) = stem.strip_prefix("chinotto-") {
                    if let Ok(naive) =
                        chrono::NaiveDateTime::parse_from_str(suffix, "%Y-%m-%d-%H-%M")
                    {
                        let dt = chrono::Utc.from_utc_datetime(&naive);
                        if latest.map_or(true, |l| dt > l) {
                            latest = Some(dt);
                        }
                    }
                }
            }
        }
    }
    let need = match latest {
        None => true,
        Some(l) => {
            chrono::Utc::now().signed_duration_since(l).num_hours() >= AUTO_BACKUP_COOLDOWN_HOURS
        }
    };
    if need {
        create_backup(app)
    } else {
        Ok(())
    }
}

#[derive(serde::Serialize)]
struct EntryPayload {
    id: String,
    text: String,
    created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    continuation_from: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    continuation_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    topics: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    space_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    trail_shared: Option<Vec<String>>,
}

fn entry_row_to_payload(r: &db::EntryRow) -> EntryPayload {
    let limit = keywords::default_topic_limit();
    let topics = extract_keywords(&r.text, limit);
    EntryPayload {
        id: r.id.clone(),
        text: r.text.clone(),
        created_at: r.created_at.clone(),
        updated_at: if r.updated_at.is_empty() {
            None
        } else {
            Some(r.updated_at.clone())
        },
        continuation_from: r.continuation_from,
        continuation_at: r.continuation_at.clone(),
        topics: if topics.is_empty() {
            None
        } else {
            Some(topics)
        },
        space_id: r.space_id.clone(),
        trail_shared: None,
    }
}

fn entry_row_to_trail_payload(r: &db::EntryRow, current_text: &str) -> EntryPayload {
    let mut payload = entry_row_to_payload(r);
    let shared = shared_keywords(current_text, &r.text, 5);
    if !shared.is_empty() {
        payload.trail_shared = Some(shared);
    }
    payload
}

fn thought_trail_score_row(
    current: &db::EntryRow,
    current_ts: chrono::DateTime<chrono::Utc>,
    r: &db::EntryRow,
    corpus: &[std::collections::HashSet<String>],
    pinned_ids: &std::collections::HashSet<String>,
) -> f64 {
    let sim = thought_trail_similarity(&current.text, &r.text, corpus, 15);
    let other_ts = parse_created_at(&r.created_at).unwrap_or(current_ts);
    let days = (current_ts - other_ts).num_days().unsigned_abs() as f64;
    let time_score = 1.0 / (1.0 + days);
    let mut base = 0.6 * sim + 0.4 * time_score;
    let continuation_active =
        current.continuation_from.is_some() || r.continuation_from.is_some();
    if continuation_active && days <= 7.0 {
        base *= 1.08;
    }
    base * importance_boost(importance_score(r, pinned_ids))
}

fn select_thought_trail_candidate_rows<'a>(
    current: &'a db::EntryRow,
    all: &'a [db::EntryRow],
) -> Vec<db::EntryRow> {
    let mut others: Vec<&db::EntryRow> = all.iter().filter(|r| r.id != current.id).collect();
    others.sort_by(|a, b| {
        keyword_overlap(&current.text, &b.text)
            .cmp(&keyword_overlap(&current.text, &a.text))
            .then_with(|| b.created_at.cmp(&a.created_at))
    });
    others
        .into_iter()
        .take(thought_trail_candidates())
        .cloned()
        .collect()
}

fn build_thought_trail_rows(
    current: &db::EntryRow,
    all: &[db::EntryRow],
    pinned_ids: &std::collections::HashSet<String>,
) -> Vec<db::EntryRow> {
    let current_ts = parse_created_at(&current.created_at).unwrap_or_else(chrono::Utc::now);
    let candidates = select_thought_trail_candidate_rows(current, all);
    let corpus: Vec<std::collections::HashSet<String>> = candidates
        .iter()
        .map(|r| keywords::token_set(&r.text))
        .collect();
    let min_overlap = thought_trail_min_overlap();
    let max_related = thought_trail_max_related();

    let mut scored: Vec<(db::EntryRow, f64)> = candidates
        .into_iter()
        .filter(|r| keyword_overlap(&current.text, &r.text) >= min_overlap)
        .map(|r| {
            let score = thought_trail_score_row(current, current_ts, &r, &corpus, pinned_ids);
            (r, score)
        })
        .collect();
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

    let top: Vec<db::EntryRow> = scored
        .into_iter()
        .take(max_related)
        .map(|(row, _)| row)
        .collect();

    let (mut before, mut after): (Vec<db::EntryRow>, Vec<db::EntryRow>) = top.into_iter().partition(|r| {
        parse_created_at(&r.created_at)
            .map(|t| t < current_ts)
            .unwrap_or(false)
    });
    before.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    after.sort_by(|a, b| a.created_at.cmp(&b.created_at));

    let mut out = before;
    out.push(current.clone());
    out.extend(after);
    out
}

#[derive(serde::Serialize)]
struct SearchEntryPayload {
    id: String,
    text: String,
    created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    highlighted: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    topics: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    space_id: Option<String>,
}

#[derive(serde::Serialize)]
struct SpacePayload {
    id: String,
    label: String,
    sort_order: i32,
}

#[derive(serde::Serialize)]
struct ResurfacedPayload {
    entry: EntryPayload,
    reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    trail_neighbor_count: Option<usize>,
}

#[cfg(target_os = "macos")]
struct SpeechCommandTx(Arc<mpsc::SyncSender<speech::SpeechCommand>>);

/// What a finished capture left behind, for the surface to turn into a fragment.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCaptureResult {
    pub audio_path: String,
    pub duration_ms: u64,
    /// `null` when nothing was transcribed. The recording is still there.
    pub transcript: Option<String>,
    /// Why there are none, when the mac said. Attached to the fragment as the reason.
    pub transcript_failure: Option<String>,
    /// `on_device` · `unavailable` · `denied` · `failed`. Recognition never leaves the Mac,
    /// so there is no other value; the transcript is labelled from this.
    pub recognition: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceAccessResult {
    /// `granted` or `denied`. On macOS 12/13 the audio engine remains the compatibility
    /// permission path, so this is `legacy` and capture proceeds as it did before.
    microphone: &'static str,
    /// True when this gesture had to present either of macOS's voice permission sheets.
    /// That gesture never becomes a recording: the person must deliberately hold again.
    prompted: bool,
}

/// Resolve macOS's two voice permissions before a recording exists.
///
/// Starting AVAudioEngine first made the permission sheet part of the recording gesture:
/// the intended words happened while macOS supplied no buffers, then the one or two seconds
/// after the sheet closed became a junk fragment. Asking here makes that first gesture a
/// permission gesture only and leaves no file or fragment behind.
#[tauri::command(async)]
#[cfg(target_os = "macos")]
async fn prepare_voice_access(app: tauri::AppHandle) -> Result<VoiceAccessResult, String> {
    use speech::PermissionState;

    let microphone_state = speech::microphone_permission_state();
    let speech_needs_permission = microphone_state != PermissionState::Denied
        && speech::speech_permission_state() == PermissionState::Undetermined;
    let _permission_prompt =
        if microphone_state == PermissionState::Undetermined || speech_needs_permission {
            Some(privacy::begin_voice_permission_prompt(&app)?)
        } else {
            None
        };
    let mut prompted = false;
    let microphone = match microphone_state {
        PermissionState::Granted => "granted",
        PermissionState::Denied => "denied",
        PermissionState::Legacy => "legacy",
        PermissionState::Undetermined => {
            prompted = true;
            let (tx, rx) = mpsc::sync_channel(1);
            app.run_on_main_thread(move || speech::request_microphone_permission(tx))
                .map_err(|e| e.to_string())?;
            let granted = tauri::async_runtime::spawn_blocking(move || {
                rx.recv_timeout(std::time::Duration::from_secs(300))
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|_| "the microphone permission question did not come back".to_string())?;
            if granted {
                "granted"
            } else {
                "denied"
            }
        }
    };

    // There is no point presenting a second sheet after the microphone was refused.
    if microphone != "denied" && speech_needs_permission {
        prompted = true;
        let (tx, rx) = mpsc::sync_channel(1);
        app.run_on_main_thread(move || speech::request_speech_permission(tx))
            .map_err(|e| e.to_string())?;
        // A refusal still permits the canonical audio recording. It simply has no derived
        // words until the person enables Speech Recognition later.
        let _ = tauri::async_runtime::spawn_blocking(move || {
            rx.recv_timeout(std::time::Duration::from_secs(300))
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "the speech permission question did not come back".to_string())?;
    }

    Ok(VoiceAccessResult {
        microphone,
        prompted,
    })
}

#[tauri::command(async)]
#[cfg(not(target_os = "macos"))]
async fn prepare_voice_access() -> Result<VoiceAccessResult, String> {
    Err("Voice capture is available on macOS only.".into())
}

/// Where recordings live. Beside the record, because they are part of it.
fn audio_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("audio");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// A recording on disk that no fragment claims.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrphanedRecording {
    pub audio_path: String,
    /// RFC3339, from the file's last write — the moment the recording stopped.
    pub ended_at: String,
    pub duration_ms: u64,
}

/// Recordings the Record has lost sight of.
///
/// The pipeline's whole claim is that the audio is the material and survives everything
/// that can go wrong after it. It did — into a directory nothing pointed at. Quitting the
/// app mid-recording, which is exactly what somebody does when a recording will not stop,
/// left a complete file on disk and no fragment anywhere.
///
/// This lists rather than adopts. The fragment is then made through the same call a live
/// capture makes, so there is one way a recording becomes material and not two.
///
/// `ended_at` comes from the file's modification time, which for a file written buffer by
/// buffer is the last moment audio arrived. Checked against the two that were found: 31 s
/// and 47 s of wall clock against 30.2 s and 47.3 s of audio.
#[tauri::command(async)]
#[cfg(target_os = "macos")]
fn orphaned_recordings(
    app: tauri::AppHandle,
    db: tauri::State<Db>,
) -> Result<Vec<OrphanedRecording>, String> {
    let dir = audio_dir(&app)?;
    let claimed = db.claimed_audio_paths().map_err(|e| e.to_string())?;

    let mut found: Vec<OrphanedRecording> = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("caf") {
            continue;
        }
        let as_string = path.to_string_lossy().into_owned();
        if claimed.contains(&as_string) {
            continue;
        }

        // A file that cannot be opened is left alone rather than adopted with a guessed
        // length: a recording's duration is a fact about it, and inventing one would put
        // something into the Record that the Record cannot show.
        let duration_ms = match speech::duration_ms_of(&path) {
            Some(ms) => ms,
            None => continue,
        };
        let modified = entry
            .metadata()
            .and_then(|m| m.modified())
            .map_err(|e| e.to_string())?;
        found.push(OrphanedRecording {
            audio_path: as_string,
            ended_at: chrono::DateTime::<chrono::Utc>::from(modified).to_rfc3339(),
            duration_ms,
        });
    }

    // Oldest first, so adopting them lands them in the record in the order they happened.
    found.sort_by(|a, b| a.ended_at.cmp(&b.ended_at));
    Ok(found)
}

#[tauri::command(async)]
#[cfg(not(target_os = "macos"))]
fn orphaned_recordings() -> Result<Vec<OrphanedRecording>, String> {
    Ok(Vec::new())
}

/// Hold to speak. Records to a file and transcribes it if it can.
///
/// The recording is the material and it is written as it arrives, so a recogniser that is
/// unauthorised, fails or times out costs the words but never the audio. Only a failure to
/// record at all is an error here.
#[tauri::command(async)]
fn run_native_speech_recognition(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    max_ms: Option<u64>,
    on_transcript: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<VoiceCaptureResult, String> {
    #[cfg(target_os = "macos")]
    {
        let max_ms = max_ms.unwrap_or(120_000);
        let path = audio_dir(&app)?.join(format!("{}.caf", uuid::Uuid::new_v4()));

        let (result_tx, result_rx) = mpsc::sync_channel(1);
        let (event_tx, event_rx) = mpsc::sync_channel(4);
        let app_handle = app.clone();
        std::thread::spawn(move || {
            while let Ok(state) = event_rx.recv() {
                let _ = app_handle.emit("chinotto-speech-state", state);
            }
        });
        // Before the command is queued, so a release that arrives while the recogniser is
        // being created or the mac is asking about the microphone is still seen.
        speech::arm_stop();
        let cmd_tx = app.state::<SpeechCommandTx>().0.clone();
        let on_transcript = on_transcript.map(|id| id.channel_on(webview));
        cmd_tx
            .send((max_ms, path, result_tx, Some(event_tx), on_transcript))
            .map_err(|_| "the voice pipeline is not running".to_string())?;
        match result_rx.recv_timeout(std::time::Duration::from_secs(180)) {
            Ok(Ok(capture)) => Ok(VoiceCaptureResult {
                audio_path: capture.audio_path.to_string_lossy().into_owned(),
                duration_ms: capture.duration_ms,
                transcript: capture.transcript,
                transcript_failure: capture.transcript_failure,
                recognition: capture.recognition.as_str().to_string(),
            }),
            Ok(Err(e)) => Err(e),
            Err(_) => Err("the recording did not come back".to_string()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, webview, max_ms, on_transcript);
        Err("Voice capture is only available on macOS".to_string())
    }
}

/// What a pass over recordings still waiting for words did.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptRetryReport {
    pub ran: bool,
    pub why: Option<String>,
    pub transcribed: usize,
    pub heard_nothing: usize,
    pub still_waiting: usize,
}

#[cfg(target_os = "macos")]
struct MacRecogniser;

#[cfg(target_os = "macos")]
impl transcript_retry::Recogniser for MacRecogniser {
    fn status(&self) -> &'static str {
        speech::local_recognition_status()
    }
    fn read(&self, audio_path: &std::path::Path) -> transcript_retry::Reading {
        speech::transcribe_file(audio_path)
    }
    fn capturing(&self) -> bool {
        speech::is_capturing()
    }
}

/// Reads recordings that are still waiting for words back on this Mac, once each — see
/// `transcript_retry`. `fresh` forgets the backoff after a capture recognised locally.
#[tauri::command(async)]
fn retry_transcripts(db: tauri::State<Db>, fresh: Option<bool>) -> Result<TranscriptRetryReport, String> {
    #[cfg(target_os = "macos")]
    {
        let pass = transcript_retry::run_once(&db, &MacRecogniser, fresh.unwrap_or(false));
        Ok(match pass {
            transcript_retry::RetryPass::Skipped { why } => TranscriptRetryReport {
                ran: false,
                why: Some(why),
                transcribed: 0,
                heard_nothing: 0,
                still_waiting: 0,
            },
            transcript_retry::RetryPass::Ran { transcribed, heard_nothing, still_waiting, changed } => {
                // Words are text the legacy sync can carry, exactly as a live capture's are.
                for id in changed {
                    if let Err(e) = db.mirror_fragment_to_entry(&id) {
                        eprintln!("[bridge] mirror failed for {id}: {e}");
                    }
                }
                TranscriptRetryReport { ran: true, why: None, transcribed, heard_nothing, still_waiting }
            }
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (db, fresh);
        Ok(TranscriptRetryReport {
            ran: false,
            why: Some("unavailable".into()),
            transcribed: 0,
            heard_nothing: 0,
            still_waiting: 0,
        })
    }
}

/// Finishes removals that can no longer be undone: a voice moment's recording, then its
/// words. See `db::erasure`. Idempotent; safe to call on a timer.
#[tauri::command(async)]
fn erase_removed_voice(
    app: tauri::AppHandle,
    db: tauri::State<Db>,
) -> Result<db::erasure::ErasureReport, String> {
    let dir = audio_dir(&app)?;
    let cutoff = db::erasure::permanence_cutoff(chrono::Utc::now());
    Ok(db::erasure::erase_removed_voice(&db, &dir, &cutoff))
}

/// The hold was released. Ends the recording that is running, if any.
#[tauri::command(async)]
fn stop_voice_capture() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    speech::request_stop();
    Ok(())
}

/// Explicit discard of a finished, unclaimed capture.
///
/// Rename first: orphan recovery only considers `.caf`, so even if unlinking is interrupted
/// after the rename, a recording the person dropped can never reappear in the Record.
#[tauri::command(async)]
fn discard_voice_recording(app: tauri::AppHandle, audio_path: String) -> Result<(), String> {
    let dir = audio_dir(&app)?;
    let path = PathBuf::from(audio_path);
    if !db::erasure::is_retained_recording(&path, &dir) {
        return Err("refusing to discard a file outside chinotto's audio directory".into());
    }
    if !path.exists() {
        return Ok(());
    }

    let discarded = path.with_extension("discarded");
    fs::rename(&path, &discarded).map_err(|e| e.to_string())?;
    match fs::remove_file(&discarded) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        // The renamed file is intentionally left outside orphan recovery.
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn set_app_icon(app: tauri::AppHandle, png_base64: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let _ = &app;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png_base64.trim())
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    set_macos_dock_icon(&bytes)?;
    #[cfg(not(target_os = "macos"))]
    {
        let window = app
            .get_webview_window("main")
            .ok_or("main window not found")?;
        let icon = tauri::image::Image::from_bytes(&bytes).map_err(|e| e.to_string())?;
        window
            .set_icon(icon)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn set_windows_taskbar_icon(window: &tauri::WebviewWindow) -> Result<(), String> {
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{LoadIconW, SendMessageW, ICON_BIG, WM_SETICON};

    // tauri-build embeds icons/icon.ico under the Windows application icon resource ID.
    const APP_ICON_RESOURCE: usize = 32512;
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    // SAFETY: A null module name selects the process executable. The resource ID is
    // encoded as a Win32 integer resource. LoadIconW returns a shared handle that the
    // system retains, and hwnd belongs to the live Tauri window on this GUI thread.
    unsafe {
        let module = GetModuleHandleW(std::ptr::null());
        if module.is_null() {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let icon = LoadIconW(module, APP_ICON_RESOURCE as *const u16);
        if icon.is_null() {
            return Err(std::io::Error::last_os_error().to_string());
        }
        SendMessageW(hwnd.0, WM_SETICON, ICON_BIG as usize, icon as isize);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn set_macos_dock_icon(png_bytes: &[u8]) -> Result<(), String> {
    use objc2::rc::Allocated;
    use objc2::{msg_send, ClassType, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::{NSData, NSSize};

    unsafe {
        let mtm = MainThreadMarker::new().ok_or("Not on main thread")?;
        let app = NSApplication::sharedApplication(mtm);
        let data = NSData::with_bytes(png_bytes);
        let alloc: Allocated<NSImage> = msg_send![NSImage::class(), alloc];
        let image = NSImage::initWithData(alloc, &data).ok_or("NSImage initWithData failed")?;
        // PNG is 1024×1024 px. Without setSize, AppKit maps ~1 px = 1 pt (Dock tile too large).
        // 512×512 pt is the logical size for a 1024 px @2x app icon (matches bundle safe-area artwork).
        const DOCK_ICON_LOGICAL_PTS: f64 = 512.0;
        image.setSize(NSSize::new(DOCK_ICON_LOGICAL_PTS, DOCK_ICON_LOGICAL_PTS));
        app.setApplicationIconImage(Some(&image));
    }
    Ok(())
}

/// Speak from anywhere on the mac.
///
/// Hold is the model, so there is one voice chord and it is a hold. `⌘⇧V` is gone: a
/// press-to-start/press-to-stop shortcut taught a different gesture from the one at the
/// edge, and two gestures for one action is one too many.
const VOICE_HOLD: &str = "Alt+Space";
const CAPTURE_SHORTCUT: &str = "CommandOrControl+Shift+K";

/// Show `main` or recreate it from config if the webview was torn down.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub(crate) fn ensure_main_window_focus(app: &tauri::AppHandle) {
    window_lifecycle::reopen_main_window(app);
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub(crate) fn ensure_main_window_focus(_app: &tauri::AppHandle) {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use std::str::FromStr;
    use tauri::Emitter;
    use tauri::Manager;
    use tauri_plugin_global_shortcut::{Shortcut, ShortcutState};

    let voice_hold_id = if cfg!(target_os = "windows") {
        None
    } else {
        Shortcut::from_str(VOICE_HOLD).ok().map(|s| s.id())
    };
    let capture_shortcut_id = Shortcut::from_str(CAPTURE_SHORTCUT).ok().map(|s| s.id());

    let voice_handler =
        move |app: &tauri::AppHandle,
              shortcut: &tauri_plugin_global_shortcut::Shortcut,
              event: tauri_plugin_global_shortcut::ShortcutEvent| {
            let id = shortcut.id();
            // Hold is the model: press starts the recording, release ends it. There is no
            // press-to-start/press-to-stop variant, here or at the edge.
            //
            // Which surface speaks is decided by which one you are looking at. With the
            // menu-bar panel open the chord belongs to the panel, and the main window is
            // deliberately left where it is: dragging a window out in front of whatever you
            // were doing is the opposite of what a menu-bar capture is for. The release
            // goes to both, because only the surface that started is holding a recording
            // and the other one's `stop` is a no-op.
            let _ = match (voice_hold_id, &event.state) {
                (Some(hid), ShortcutState::Pressed) if id == hid => {
                    if tray_capture::popover_is_open(app) {
                        app.emit_to("capture-popover", "chinotto-voice-hold-start", ())
                    } else {
                        ensure_main_window_focus(app);
                        app.emit_to("main", "chinotto-voice-hold-start", ())
                    }
                }
                (Some(hid), ShortcutState::Released) if id == hid => {
                    app.emit("chinotto-voice-hold-stop", ())
                }
                _ => Ok(()),
            };

            if matches!(event.state, ShortcutState::Pressed) && Some(id) == capture_shortcut_id {
                ensure_main_window_focus(app);
                let _ = app.emit("chinotto-capture-shortcut", ());
            }
        };

    let plugin_builder = tauri_plugin_global_shortcut::Builder::new().with_handler(voice_handler);
    let plugin_builder = if cfg!(target_os = "windows") {
        plugin_builder
    } else {
        plugin_builder
            .with_shortcuts([CAPTURE_SHORTCUT, VOICE_HOLD])
            .expect("shortcuts")
    };

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(google_oauth::GoogleOAuthState::default());
    #[cfg(feature = "direct-distribution")]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());
    let builder = builder.plugin(plugin_builder.build());
    #[cfg(all(target_os = "macos", feature = "mas"))]
    let builder = builder
        .menu(window_lifecycle::mas_menu)
        .on_menu_event(window_lifecycle::on_mas_menu_event);

    builder
        .setup(|app| {
            privacy::setup(app.handle())?;
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            let path = app
                .handle()
                .path()
                .app_data_dir()
                .map_err(|e| e.to_string())?;
            fs::create_dir_all(&path).map_err(|e| e.to_string())?;
            let db_path = path.join("chinotto.db");
            let db = Db::open(db_path).map_err(|e| e.to_string())?;
            db.recover_restore_audio(&path.join("recovery"), &audio_dir(app.handle())?)?;
            record_archive::setup(app.handle())?;
            app.manage(db);
            // Before anything can ask for a guess. fastembed would otherwise cache the
            // weights beside the working directory, which for an app opened from Finder is
            // `/` — so they would be fetched, fail to store, and be fetched again forever.
            #[cfg(feature = "mas")]
            let model_cache = app
                .handle()
                .path()
                .resource_dir()
                .map_err(|e| e.to_string())?
                .join("models");
            #[cfg(not(feature = "mas"))]
            let model_cache = path.join("models");
            embeddings::set_cache_dir(model_cache);
            #[cfg(target_os = "macos")]
            {
                let (cmd_tx, cmd_rx) = mpsc::sync_channel(0);
                app.manage(SpeechCommandTx(Arc::new(cmd_tx)));
                std::thread::spawn(move || speech::run_speech_loop(cmd_rx));
            }
            #[cfg(not(any(target_os = "android", target_os = "ios", target_os = "windows")))]
            tray_capture::setup(app)?;
            #[cfg(target_os = "windows")]
            {
                use tauri_plugin_global_shortcut::GlobalShortcutExt;
                if let Err(error) = app.global_shortcut().register(CAPTURE_SHORTCUT) {
                    log::warn!("Could not register the capture shortcut: {error}");
                }
            }
            // After in-app update (`install` + `relaunch`), macOS can restore the main window
            // minimized or behind other apps; force a visible, focused main window on startup.
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            if let Some(main) = app.handle().get_webview_window("main") {
                #[cfg(target_os = "windows")]
                if let Err(error) = set_windows_taskbar_icon(&main) {
                    log::warn!("Could not set the Windows taskbar icon: {error}");
                }
                let _ = main.unminimize();
                let _ = main.show();
                let _ = main.set_focus();
            }
            Ok(())
        })
        .invoke_handler(|invoke: tauri::ipc::Invoke<tauri::Wry>| {
            if !privacy::can_read(invoke.message.webview().app_handle()) && !privacy::allowed_while_locked(invoke.message.command()) {
                invoke.resolver.reject("record_locked");
                return true;
            }
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
            privacy::privacy_state,
            privacy::privacy_authenticate,
            privacy::privacy_rendered,
            // The Record
            record_commands::capture_fragment,
            record_commands::continue_fragment,
            record_commands::link_continuation,
            record_commands::correct_fragment,
            record_commands::fragment_history,
            record_commands::line_for,
            record_commands::hold_fragment,
            record_commands::max_held,
            record_commands::release_fragment,
            record_commands::held_fragments,
            record_commands::recent_fragments,
            record_commands::fragments_before,
            record_commands::fragments_between,
            record_commands::find_fragments,
            record_commands::record_sync_snapshot,
            record_commands::commit_record_sync,
            record_commands::pending_record_sync_ids,
            record_commands::acknowledge_record_sync,
            record_commands::ensure_record_sync_fragment,
            record_commands::apply_pending_record_sync_links,
            record_commands::hash_record_sync_value,
            record_commands::activate_record_sync_user,
            record_commands::pending_record_sync_count,
            record_commands::record_sync_error,
            record_commands::failed_record_sync_count,
            record_commands::month_density,
            record_commands::record_span,
            record_commands::select_return,
            record_commands::record_return_outcome,
            record_commands::find_by_meaning,
            record_commands::reject_guess,
            record_commands::embed_pending,
            record_commands::pending_embedding_count,
            record_commands::capture_encounter,
            record_commands::encounter_for,
            record_commands::same_source_encounters,
            record_commands::encounters_awaiting_enrichment,
            record_commands::record_enrichment,
            record_commands::capture_voice,
            record_commands::record_transcript,
            retry_transcripts,
            erase_removed_voice,
            record_commands::voice_for,
            record_playback::toggle_recording_playback,
            record_playback::recording_playback_status,
            record_commands::mark_audio_missing,
            record_commands::materials_for,
            record_commands::mirror_pending_fragments,
            record_commands::fragments_awaiting_mirror,
            record_commands::absorb_remote_deletes,
            record_commands::project_entries_into_record,
            record_commands::this_device,
            record_commands::open_wording_conflicts,
            record_commands::resolve_wording_conflict,
            record_commands::restore_fragment,
            record_commands::remove_fragment,
            native_apple_sign_in,
            cancel_native_apple_sign_in,
            google_oauth::google_oauth_available,
            google_oauth::start_google_oauth,
            google_oauth::cancel_google_oauth,
            oauth_dev_bridge::start_oauth_dev_bridge_listener,
            ingest_firestore_entries,
            enqueue_sync_tombstone,
            list_sync_tombstone_outbox,
            list_due_sync_tombstone_outbox,
            remove_sync_tombstone_outbox,
            clear_sync_tombstone_outbox_all,
            clear_firestore_ingest_suppression,
            delete_local_entries_for_sync,
            apply_remote_entry_theme,
            ingest_remote_user_themes,
            apply_remote_user_theme_tombstones,
            list_sync_user_theme_outbox,
            remove_sync_user_theme_outbox,
            clear_sync_user_theme_outbox_all,
            clear_user_theme_ingest_suppression,
            enqueue_all_local_user_themes_for_sync,
            list_entry_ids_with_themes,
            create_entry,
            restore_entry,
            update_entry,
            mark_entry_continuation,
            set_entry_space,
            list_entries,
            list_spaces,
            get_entry,
            jump_dates_in_month,
            jump_anchor_for_local_date,
            search_entries,
            prepare_voice_access,
            run_native_speech_recognition,
            orphaned_recordings,
            stop_voice_capture,
            discard_voice_recording,
            generate_embedding,
            classify_entry_theme,
            get_entry_theme,
            set_entry_theme,
            list_user_themes,
            create_user_theme,
            update_user_theme,
            delete_user_theme,
            list_theme_counts,
            list_theme_counts_recent,
            find_similar_entries,
            get_resurfaced_entry,
            get_thought_trail,
            list_thought_trail_entry_ids,
            get_capture_continuation_hint,
            pin_entry,
            unpin_entry,
            get_pinned_entry_ids,
            record_entry_open,
            delete_entry,
            delete_all_entries,
            export_entries,
            export_record,
            record_archive::prepare_record_restore,
            record_archive::restore_record_archive,
            record_archive::discard_record_restore,
            last_backup_at,
            open_microphone_settings,
            open_tray_capture,
            tray_capture::fit_capture_popover,
            tray_capture::refresh_tray,
            create_share_thread,
            get_share_thread,
            list_share_threads,
            revoke_share_thread,
            write_utf8_file,
            create_backup,
            create_backup_if_needed,
            set_app_icon,
        ];
            handler(invoke)
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            #[cfg(not(any(target_os = "android", target_os = "ios", target_os = "windows")))]
            match &event {
                tauri::RunEvent::WindowEvent { label, event: win_evt, .. }
                    if label == "main" =>
                {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = win_evt {
                        api.prevent_close();
                        window_lifecycle::hide_main_window(app);
                    }
                }
                _ => {}
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = &event {
                ensure_main_window_focus(app);
            }
            #[cfg(any(target_os = "android", target_os = "ios", target_os = "windows"))]
            let _ = (app, event);
        });
}

#[cfg(test)]
mod related_entries_tests {
    use super::*;

    #[test]
    fn threshold_filters_low_similarity_before_sort_and_limit() {
        let with_sim = vec![
            ("weak".to_string(), 0.35),
            ("strong".to_string(), 0.72),
            ("boundary".to_string(), 0.5),
            ("noise".to_string(), 0.41),
            ("good".to_string(), 0.58),
        ];
        let ids = top_related_ids(with_sim, MIN_RELATED_SIMILARITY, 3);
        assert_eq!(ids, ["strong", "good", "boundary"]);
    }

    #[test]
    fn no_results_when_all_below_threshold() {
        let with_sim = vec![("a".to_string(), 0.3), ("b".to_string(), 0.4)];
        let ids = top_related_ids(with_sim, MIN_RELATED_SIMILARITY, 5);
        assert!(ids.is_empty());
    }

    #[test]
    fn limit_respected_after_filtering() {
        let with_sim = vec![
            ("1".to_string(), 0.9),
            ("2".to_string(), 0.8),
            ("3".to_string(), 0.7),
            ("4".to_string(), 0.6),
            ("5".to_string(), 0.55),
        ];
        let ids = top_related_ids(with_sim, MIN_RELATED_SIMILARITY, 2);
        assert_eq!(ids.len(), 2);
        assert_eq!(ids, ["1", "2"]);
    }

    #[test]
    fn find_similar_indexes_missing_embeddings_then_matches_pair() {
        let db = Db::open(std::path::PathBuf::from(":memory:")).unwrap();
        let t1 = "2026-05-25T22:34:00Z";
        let t2 = "2026-05-25T22:37:00Z";
        let a = "Working on the Chinotto macOS app today. Tauri 2 shell, React UI, SQLite with FTS5 for search.";
        let b = "Chinotto desktop: Tauri backend, React frontend, local SQLite. Testing whether embedding similarity shows related entries in the detail view.";
        db.create_entry("a", a, t1, None).unwrap();
        db.create_entry("b", b, t2, None).unwrap();
        ensure_embeddings_for_related_search(&db, "b").unwrap();
        let query = db.get_embedding("b").unwrap();
        assert!(query.is_some(), "current entry should be embedded");
        let others = db.get_all_embeddings_excluding("b").unwrap();
        assert!(!others.is_empty(), "peer entry should be embedded");
        let with_sim: Vec<(String, f32)> = others
            .into_iter()
            .map(|(id, emb)| {
                let sim = embeddings::cosine_similarity(query.as_ref().unwrap(), &emb);
                (id, sim)
            })
            .collect();
        let ids = top_related_ids(with_sim, MIN_RELATED_SIMILARITY, 5);
        assert_eq!(ids, vec!["a"]);
    }
}

#[cfg(test)]
mod resurface_integration {
    use super::*;
    use rand::SeedableRng;
    use rand_chacha::ChaCha8Rng;
    use std::path::PathBuf;

    fn open_memory_db() -> Db {
        Db::open(PathBuf::from(":memory:")).expect("in-memory db")
    }

    #[test]
    fn at_most_one_entry_returned_per_call() {
        let db = open_memory_db();
        let now = chrono::Utc::now();
        let t24 = (now - chrono::Duration::days(1)).to_rfc3339();
        db.create_entry("a", "entry a", &t24, None).unwrap();
        let mut rng = ChaCha8Rng::seed_from_u64(1);
        let r = get_resurfaced_entry_impl(&db, vec![], &mut rng).unwrap();
        assert!(r.is_some());
        assert_eq!(r.as_ref().map(|p| p.entry.id.as_str()), Some("a"));
    }

    #[test]
    fn excluded_ids_never_returned() {
        let db = open_memory_db();
        let now = chrono::Utc::now();
        let t24 = (now - chrono::Duration::days(1)).to_rfc3339();
        let t7d = (now - chrono::Duration::days(7)).to_rfc3339();
        db.create_entry("id-24h", "thought 24h", &t24, None).unwrap();
        db.create_entry("id-7d", "thought 7d", &t7d, None).unwrap();
        let mut rng = ChaCha8Rng::seed_from_u64(2);
        let with_exclude =
            get_resurfaced_entry_impl(&db, vec!["id-24h".to_string()], &mut rng).unwrap();
        assert!(with_exclude.is_some());
        assert_eq!(with_exclude.as_ref().unwrap().entry.id, "id-7d");
    }

    #[test]
    fn cooldown_excluding_only_candidate_returns_none() {
        let db = open_memory_db();
        let now = chrono::Utc::now();
        let t24 = (now - chrono::Duration::days(1)).to_rfc3339();
        db.create_entry("only", "only entry", &t24, None).unwrap();
        let mut rng = ChaCha8Rng::seed_from_u64(3);
        let r = get_resurfaced_entry_impl(&db, vec!["only".to_string()], &mut rng).unwrap();
        assert!(r.is_none());
    }

    #[test]
    fn empty_db_returns_none() {
        let db = open_memory_db();
        let mut rng = ChaCha8Rng::seed_from_u64(4);
        let r = get_resurfaced_entry_impl(&db, vec![], &mut rng).unwrap();
        assert!(r.is_none());
    }
}
