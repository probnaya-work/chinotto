//! App-wide, device-local read permission. No biometric data enters Chinotto.
use serde::Serialize;
use std::{path::PathBuf, sync::Mutex};
use tauri::{Emitter, Manager};

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Snapshot {
    pub enabled: bool,
    pub locked: bool,
    pub epoch: u64,
    pub busy: bool,
}
struct Session {
    snapshot: Snapshot,
    path: PathBuf,
    authentication_interrupted: bool,
    #[cfg(target_os = "macos")]
    voice_permission_pending: bool,
}
pub struct Privacy(Mutex<Session>);

#[derive(Clone, Copy)]
enum LockReason {
    FocusLost,
    InterruptAuthentication,
}

impl Privacy {
    fn load(path: PathBuf) -> Self {
        // An unreadable existing setting must never silently turn protection off.
        let enabled = match std::fs::read_to_string(&path) {
            Ok(value) => value.trim() != "off",
            Err(error) => error.kind() != std::io::ErrorKind::NotFound,
        };
        Self(Mutex::new(Session {
            path,
            authentication_interrupted: false,
            #[cfg(target_os = "macos")]
            voice_permission_pending: false,
            snapshot: Snapshot {
                enabled,
                locked: enabled,
                epoch: 0,
                busy: false,
            },
        }))
    }
    pub fn snapshot(&self) -> Result<Snapshot, String> {
        self.0
            .lock()
            .map(|s| s.snapshot)
            .map_err(|_| "device protection unavailable".into())
    }
    #[cfg(target_os = "macos")]
    fn voice_permission_pending(&self) -> bool {
        self.0
            .lock()
            .is_ok_and(|session| session.voice_permission_pending)
    }
    fn lock(&self, reason: LockReason) {
        if let Ok(mut session) = self.0.lock() {
            if session.snapshot.enabled || session.snapshot.busy {
                session.snapshot.epoch += 1;
            }
            session.snapshot.locked = session.snapshot.enabled;
            if matches!(reason, LockReason::InterruptAuthentication) {
                session.authentication_interrupted = true;
            }
        }
    }
    fn begin(&self) -> Result<(), String> {
        let mut session = self.0.lock().map_err(|_| "device protection unavailable")?;
        if session.snapshot.busy {
            return Err("authentication already in progress".into());
        }
        session.authentication_interrupted = false;
        session.snapshot.busy = true;
        Ok(())
    }
    fn finish(&self, action: &str, authenticated: Result<(), &str>) -> Result<Snapshot, String> {
        let mut session = self.0.lock().map_err(|_| "device protection unavailable")?;
        session.snapshot.busy = false;
        authenticated?;
        if session.authentication_interrupted {
            return Err("auth_interrupted".into());
        }
        match action {
            "enable" | "disable" => {
                let enabled = action == "enable";
                // Atomic preference replacement; failed persistence retains the old choice.
                let temporary = session.path.with_extension("tmp");
                std::fs::write(&temporary, if enabled { "on" } else { "off" })
                    .map_err(|e| e.to_string())?;
                std::fs::rename(&temporary, &session.path).map_err(|e| e.to_string())?;
                if session.snapshot.enabled != enabled {
                    session.snapshot.epoch += 1;
                }
                session.snapshot.enabled = enabled;
            }
            "unlock" => {}
            _ => return Err("unknown protection action".into()),
        }
        session.snapshot.locked = false;
        Ok(session.snapshot)
    }
}

#[cfg(target_os = "macos")]
pub struct VoicePermissionPrompt(tauri::AppHandle);

#[cfg(target_os = "macos")]
pub fn begin_voice_permission_prompt(
    app: &tauri::AppHandle,
) -> Result<VoicePermissionPrompt, String> {
    let privacy = app.state::<Privacy>();
    let mut session = privacy
        .0
        .lock()
        .map_err(|_| "device protection unavailable")?;
    if session.voice_permission_pending {
        return Err("voice permission already in progress".into());
    }
    session.voice_permission_pending = true;
    Ok(VoicePermissionPrompt(app.clone()))
}

#[cfg(target_os = "macos")]
impl Drop for VoicePermissionPrompt {
    fn drop(&mut self) {
        let app = self.0.clone();
        let _ = self
            .0
            .run_on_main_thread(move || mac::end_voice_permission_prompt(&app));
    }
}

pub fn can_read(app: &tauri::AppHandle) -> bool {
    app.try_state::<Privacy>()
        .and_then(|p| p.snapshot().ok())
        .map(|s| !s.locked)
        .unwrap_or(false)
}

/// An export remains temporary until its originating read session is still valid.
pub struct ProtectedExport {
    pub temporary: PathBuf,
    staging_directory: Option<PathBuf>,
    destination: PathBuf,
    epoch: u64,
}
impl ProtectedExport {
    pub fn new(app: &tauri::AppHandle, destination: PathBuf) -> Result<Self, String> {
        let state = app.state::<Privacy>().snapshot()?;
        if state.locked {
            return Err("record_locked".into());
        }
        Self::stage(destination, state.epoch)
    }
    fn stage(destination: PathBuf, epoch: u64) -> Result<Self, String> {
        // A Save panel grants the chosen file, not a UUID-named sibling. Foundation
        // supplies a writable replacement directory on the destination's volume, so
        // the final rename stays atomic even for a sandboxed export to another disk.
        #[cfg(target_os = "macos")]
        let staging_directory = {
            use objc2_foundation::{
                NSFileManager, NSSearchPathDirectory, NSSearchPathDomainMask, NSString, NSURL,
            };
            let url = NSURL::fileURLWithPath(&NSString::from_str(
                destination.to_str().ok_or("invalid export destination")?,
            ));
            let directory = NSFileManager::defaultManager()
                .URLForDirectory_inDomain_appropriateForURL_create_error(
                    NSSearchPathDirectory::ItemReplacementDirectory,
                    NSSearchPathDomainMask::UserDomainMask,
                    Some(&url),
                    true,
                )
                .map_err(|e| e.to_string())?;
            Some(PathBuf::from(
                directory
                    .path()
                    .ok_or("invalid export staging directory")?
                    .to_string(),
            ))
        };
        #[cfg(not(target_os = "macos"))]
        let staging_directory: Option<PathBuf> = None;
        let temporary = staging_directory
            .as_ref()
            .map(|directory| directory.join("chinotto-export.zip"))
            .unwrap_or_else(|| destination.with_extension(format!("{}.tmp", uuid::Uuid::new_v4())));
        Ok(Self {
            temporary,
            staging_directory,
            destination,
            epoch,
        })
    }
    pub fn check(&self, app: &tauri::AppHandle) -> Result<(), String> {
        let state = app.state::<Privacy>().snapshot()?;
        if state.locked || state.epoch != self.epoch {
            Err("record_locked".into())
        } else {
            Ok(())
        }
    }
    pub fn commit(&self, app: &tauri::AppHandle) -> Result<(), String> {
        let privacy = app.state::<Privacy>();
        self.commit_for_session(&privacy)
    }
    fn commit_for_session(&self, privacy: &Privacy) -> Result<(), String> {
        let session = privacy
            .0
            .lock()
            .map_err(|_| "device protection unavailable")?;
        if session.snapshot.locked || session.snapshot.epoch != self.epoch {
            return Err("record_locked".into());
        }
        std::fs::rename(&self.temporary, &self.destination).map_err(|e| e.to_string())
    }
}
impl Drop for ProtectedExport {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.temporary);
        if let Some(directory) = &self.staging_directory {
            let _ = std::fs::remove_dir(directory);
        }
    }
}

// Default deny: legacy commands and future read surfaces cannot bypass the boundary.
pub fn allowed_while_locked(command: &str) -> bool {
    matches!(
        command,
        "privacy_state"
            | "discard_record_restore"
            | "privacy_authenticate"
            | "privacy_rendered"
            | "capture_fragment"
            | "capture_encounter"
            | "capture_voice"
            | "record_transcript"
            | "create_entry"
            | "start_voice_capture"
            | "stop_voice_capture"
            | "discard_voice_recording"
            | "voice_capture_permission_status"
            | "request_voice_capture_permissions"
            | "local_recognition_status"
            | "prepare_voice_access"
            | "run_native_speech_recognition"
            | "open_microphone_settings"
            | "open_tray_capture"
            | "fit_capture_popover"
            | "refresh_tray"
            | "set_app_icon"
            | "this_device"
            | "register_this_device"
            | "pending_record_sync_count"
            | "failed_record_sync_count"
            | "max_held"
            | "mirror_pending_fragments"
            | "project_entries_into_record"
            | "absorb_remote_deletes"
            | "apply_pending_record_sync_links"
            | "activate_record_sync_user"
            | "record_sync_error"
            | "hash_record_sync_value"
            | "commit_record_sync"
            | "acknowledge_record_sync"
            | "ingest_firestore_entries"
            | "delete_local_entries_for_sync"
            | "apply_remote_entry_theme"
            | "ingest_remote_user_themes"
            | "apply_remote_user_theme_tombstones"
            | "ensure_record_sync_fragment"
    )
}

fn lock_for(app: &tauri::AppHandle, reason: LockReason) {
    #[cfg(target_os = "macos")]
    if app
        .state::<Privacy>()
        .snapshot()
        .map(|s| s.enabled)
        .unwrap_or(true)
    {
        mac::conceal(app);
    }
    app.state::<Privacy>().lock(reason);
    announce(app);
}

pub fn lock_app(app: &tauri::AppHandle) {
    lock_for(app, LockReason::InterruptAuthentication);
}

fn announce(app: &tauri::AppHandle) {
    if let Ok(state) = app.state::<Privacy>().snapshot() {
        let _ = app.emit("chinotto-privacy", state);
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    crate::tray_capture::refresh(app);
}

#[tauri::command]
pub fn privacy_state(privacy: tauri::State<Privacy>) -> Result<Snapshot, String> {
    privacy.snapshot()
}

#[tauri::command]
pub async fn privacy_authenticate(
    app: tauri::AppHandle,
    action: String,
) -> Result<Snapshot, String> {
    let action = match action.as_str() {
        "unlock" => "unlock",
        "enable" => "enable",
        "disable" => "disable",
        _ => return Err("unknown protection action".into()),
    };
    app.state::<Privacy>().begin()?;
    announce(&app);
    let authenticated = tauri::async_runtime::spawn_blocking(authenticate)
        .await
        .unwrap_or(Err("auth_interrupted"));
    #[cfg(target_os = "macos")]
    return mac::finish_on_main_thread(app, action, authenticated).await;
    #[cfg(not(target_os = "macos"))]
    finish_authentication(&app, action, authenticated)
}

fn finish_authentication(
    app: &tauri::AppHandle,
    action: &str,
    authenticated: Result<(), &str>,
) -> Result<Snapshot, String> {
    let result = app.state::<Privacy>().finish(action, authenticated);
    announce(app);
    result
}

#[cfg(target_os = "macos")]
fn authenticate() -> Result<(), &'static str> {
    use block2::RcBlock;
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAError, LAErrorDomain, LAPolicy};
    let (tx, rx) = std::sync::mpsc::channel();
    // SAFETY: LAContext supports evaluation off the main thread. The sendable reply
    // captures only a channel sender and copies the result before the OS callback returns.
    unsafe {
        let context = LAContext::new();
        let policy = LAPolicy::DeviceOwnerAuthentication;
        context.canEvaluatePolicy_error(policy).map_err(|error| {
            log::warn!("Device authentication unavailable (code {})", error.code());
            "auth_unavailable"
        })?;
        let reply = RcBlock::new(move |success: Bool, error: *mut NSError| {
            let result = if success.as_bool() {
                Ok(())
            } else if let Some(error) = error
                .as_ref()
                .filter(|error| *error.domain() == *LAErrorDomain)
            {
                match LAError(error.code()) {
                    LAError::UserCancel => Err("auth_cancelled"),
                    LAError::SystemCancel | LAError::AppCancel => Err("auth_interrupted"),
                    _ => Err("auth_failed"),
                }
            } else {
                Err("auth_failed")
            };
            let _ = tx.send(result);
        });
        context.evaluatePolicy_localizedReason_reply(
            policy,
            &NSString::from_str("unlock your Record"),
            &reply,
        );
        // Retain the context until completion; dropping it would cancel the OS prompt.
        match rx.recv_timeout(std::time::Duration::from_secs(120)) {
            Ok(result) => result,
            Err(_) => {
                context.invalidate();
                Err("auth_interrupted")
            }
        }
    }
}
#[cfg(not(target_os = "macos"))]
fn authenticate() -> Result<(), &'static str> {
    Err("auth_unavailable")
}

#[tauri::command]
pub fn privacy_rendered(
    window: tauri::WebviewWindow,
    epoch: u64,
    locked: bool,
    app: tauri::AppHandle,
) {
    #[cfg(target_os = "macos")]
    {
        let label = window.label().to_string();
        let check = app.clone();
        let _ = app.run_on_main_thread(move || {
            // Recheck on the UI thread: a relock may have happened after this IPC arrived.
            if check
                .state::<Privacy>()
                .snapshot()
                .map(|s| s.epoch == epoch && s.locked == locked)
                .unwrap_or(false)
            {
                mac::reveal(&label, locked);
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (window, epoch, locked, app);
}

pub fn setup(app: &tauri::AppHandle) -> Result<(), String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    app.manage(Privacy::load(root.join("record-protection")));
    #[cfg(target_os = "macos")]
    mac::observe(app.clone());
    Ok(())
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use block2::RcBlock;
    use objc2::{rc::Retained, runtime::ProtocolObject, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSAccessibility, NSApplication, NSApplicationDidBecomeActiveNotification,
        NSApplicationWillHideNotification, NSApplicationWillResignActiveNotification,
        NSAutoresizingMaskOptions, NSBox, NSBoxType, NSColor, NSRunningApplication, NSWindow,
        NSWindowWillMiniaturizeNotification, NSWorkspace, NSWorkspaceApplicationKey,
        NSWorkspaceDidActivateApplicationNotification, NSWorkspaceScreensDidSleepNotification,
        NSWorkspaceSessionDidResignActiveNotification,
    };
    use objc2_foundation::{
        NSNotification, NSNotificationCenter, NSObjectProtocol, NSOperationQueue,
    };
    use std::cell::RefCell;

    thread_local! {
        static COVERS: RefCell<std::collections::HashMap<String, Retained<NSBox>>> = RefCell::new(Default::default());
        static OBSERVERS: RefCell<Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>> = const { RefCell::new(Vec::new()) };
    }
    pub(super) fn conceal(app: &tauri::AppHandle) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        crate::record_playback::stop(mtm);
        for (label, window) in app.webview_windows() {
            let Ok(raw) = window.ns_window() else {
                continue;
            };
            // SAFETY: Tauri owns this live NSWindow; all AppKit work is on the main thread.
            let native = unsafe { &*raw.cast::<NSWindow>() };
            let Some(content) = native.contentView() else {
                continue;
            };
            content.setAccessibilityHidden(true);
            COVERS.with_borrow_mut(|covers| {
                if covers.contains_key(&label) {
                    return;
                }
                let cover = NSBox::initWithFrame(NSBox::alloc(mtm), content.bounds());
                cover.setBoxType(NSBoxType::Custom);
                cover.setBorderWidth(0.0);
                cover.setFillColor(&NSColor::colorWithSRGBRed_green_blue_alpha(
                    20.0 / 255.0,
                    20.0 / 255.0,
                    22.0 / 255.0,
                    1.0,
                ));
                cover.setAutoresizingMask(
                    NSAutoresizingMaskOptions::ViewWidthSizable
                        | NSAutoresizingMaskOptions::ViewHeightSizable,
                );
                content.addSubview(&cover);
                content.displayIfNeeded();
                covers.insert(label, cover);
            });
        }
    }
    pub fn reveal(label: &str, locked: bool) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        // The tray is intentionally nonactivating; only its already-scrubbed capture UI
        // can be revealed without activating Chinotto.
        if !NSApplication::sharedApplication(mtm).isActive()
            && !(locked && label == "capture-popover")
        {
            return;
        }
        COVERS.with_borrow_mut(|covers| {
            if let Some(cover) = covers.remove(label) {
                // SAFETY: this retained view and its superview are accessed only on the main thread.
                if let Some(content) = unsafe { cover.superview() } {
                    content.setAccessibilityHidden(false);
                }
                cover.removeFromSuperview();
            }
        });
    }

    fn is_system_agent(app: &NSRunningApplication, identifier: &str) -> bool {
        app.bundleIdentifier()
            .is_some_and(|id| id.to_string() == identifier)
            && app
                .bundleURL()
                .and_then(|url| url.path())
                .is_some_and(|path| path.to_string().starts_with("/System/Library/"))
    }

    fn allows_authentication_focus(app: &NSRunningApplication) -> bool {
        app.processIdentifier() as u32 == std::process::id()
            || is_system_agent(app, "com.apple.LocalAuthentication.UIAgent")
    }

    fn is_voice_permission_agent(app: &NSRunningApplication) -> bool {
        is_system_agent(app, "com.apple.UserNotificationCenter")
    }

    fn lock_if_reading(app: &tauri::AppHandle) {
        let state = app.state::<Privacy>().snapshot();
        if state.map_or(true, |s| s.busy || s.enabled && !s.locked) {
            lock_app(app);
        }
    }

    pub(super) fn end_voice_permission_prompt(app: &tauri::AppHandle) {
        if let Ok(mut session) = app.state::<Privacy>().0.lock() {
            session.voice_permission_pending = false;
        }
        if NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .is_some_and(|frontmost| {
                !allows_authentication_focus(&frontmost) && !is_voice_permission_agent(&frontmost)
            })
        {
            lock_if_reading(app);
        }
    }

    pub async fn finish_on_main_thread(
        app: tauri::AppHandle,
        action: &'static str,
        authenticated: Result<(), &'static str>,
    ) -> Result<Snapshot, String> {
        let (reply, mut result) = tauri::async_runtime::channel(1);
        let on_main = app.clone();
        if app
            .run_on_main_thread(move || {
                let authenticated = authenticated.and_then(|()| {
                    NSWorkspace::sharedWorkspace()
                        .frontmostApplication()
                        .filter(|frontmost| allows_authentication_focus(frontmost))
                        .map(|_| ())
                        .ok_or("auth_interrupted")
                });
                let _ = reply.try_send(finish_authentication(&on_main, action, authenticated));
            })
            .is_err()
        {
            return finish_authentication(&app, action, Err("auth_interrupted"));
        }
        result.recv().await.ok_or("auth_interrupted")?
    }

    pub fn observe(app: tauri::AppHandle) {
        let center = NSNotificationCenter::defaultCenter();
        let workspace = NSWorkspace::sharedWorkspace().notificationCenter();
        let lost = app.clone();
        let resign = RcBlock::new(move |_| {
            let privacy = lost.state::<Privacy>();
            if privacy.voice_permission_pending() {
                // Cover private material during the focus handoff. Workspace activation
                // confirms whether the user left Chinotto or answered the permission sheet.
                if privacy.snapshot().map_or(true, |s| s.enabled) {
                    conceal(&lost);
                }
            } else {
                lock_for(&lost, LockReason::FocusLost);
            }
        });
        let interrupted = app.clone();
        let interrupt = RcBlock::new(move |_| lock_app(&interrupted));
        let switched = app.clone();
        let activate = RcBlock::new(move |notification: std::ptr::NonNull<NSNotification>| {
            // SAFETY: Notification Center supplies a live notification for this call.
            let notification = unsafe { notification.as_ref() };
            let next = notification
                .userInfo()
                .and_then(|info| info.objectForKey(unsafe { NSWorkspaceApplicationKey }))
                .and_then(|object| object.downcast::<NSRunningApplication>().ok());
            let voice_permission = switched.state::<Privacy>().voice_permission_pending();
            if !next.as_deref().is_some_and(|next| {
                allows_authentication_focus(next)
                    || (voice_permission && is_voice_permission_agent(next))
            }) {
                lock_if_reading(&switched);
            }
        });
        let active = RcBlock::new(move |_| announce(&app));
        // SAFETY: these AppKit notifications are delivered on the main operation queue.
        // Blocks own only Send AppHandles; observer tokens live until process termination.
        unsafe {
            OBSERVERS.with_borrow_mut(|tokens| {
                let queue = NSOperationQueue::mainQueue();
                for (center, name, block) in [
                    (&center, NSApplicationWillResignActiveNotification, &*resign),
                    (&center, NSApplicationDidBecomeActiveNotification, &*active),
                    (&center, NSApplicationWillHideNotification, &*interrupt),
                    (&center, NSWindowWillMiniaturizeNotification, &*interrupt),
                    (
                        &workspace,
                        NSWorkspaceDidActivateApplicationNotification,
                        &*activate,
                    ),
                    (
                        &workspace,
                        NSWorkspaceScreensDidSleepNotification,
                        &*interrupt,
                    ),
                    (
                        &workspace,
                        NSWorkspaceSessionDidResignActiveNotification,
                        &*interrupt,
                    ),
                ] {
                    tokens.push(center.addObserverForName_object_queue_usingBlock(
                        Some(name),
                        None,
                        Some(&queue),
                        block,
                    ));
                }
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn session(enabled: bool) -> Privacy {
        let path = std::env::temp_dir().join(format!("chinotto-privacy-{}", uuid::Uuid::new_v4()));
        let p = Privacy::load(path);
        p.0.lock().unwrap().snapshot = Snapshot {
            enabled,
            locked: enabled,
            epoch: 0,
            busy: false,
        };
        p
    }
    #[test]
    fn cold_start_defaults_off_but_invalid_preference_fails_closed() {
        let p = session(false);
        let path = p.0.lock().unwrap().path.clone();
        assert!(!Privacy::load(path.clone()).snapshot().unwrap().locked);
        std::fs::write(&path, "damaged").unwrap();
        assert!(Privacy::load(path.clone()).snapshot().unwrap().locked);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn auth_is_single_flight_and_old_success_cannot_unlock() {
        let p = session(true);
        p.begin().unwrap();
        assert!(p.begin().is_err());
        p.lock(LockReason::FocusLost);
        p.lock(LockReason::InterruptAuthentication);
        assert_eq!(p.finish("unlock", Ok(())).unwrap_err(), "auth_interrupted");
        assert!(p.snapshot().unwrap().locked);
        assert!(!p.snapshot().unwrap().busy);
    }
    #[test]
    fn system_prompt_focus_loss_keeps_reads_locked_until_authentication_succeeds() {
        let p = session(true);
        p.begin().unwrap();
        p.lock(LockReason::FocusLost);
        let locked = p.snapshot().unwrap();
        assert!(locked.locked);
        assert!(locked.busy);
        assert_eq!(locked.epoch, 1);
        let unlocked = p.finish("unlock", Ok(())).unwrap();
        assert!(!unlocked.locked);
        assert!(!unlocked.busy);
        assert_eq!(unlocked.epoch, locked.epoch);
    }
    #[test]
    fn background_does_not_interrupt_reading_with_protection_off() {
        let p = session(false);
        p.lock(LockReason::InterruptAuthentication);
        assert_eq!(p.snapshot().unwrap().epoch, 0);
        assert!(!p.snapshot().unwrap().locked);
        p.begin().unwrap();
        p.lock(LockReason::InterruptAuthentication);
        assert!(p.finish("enable", Ok(())).is_err());
        assert!(!p.snapshot().unwrap().enabled);
    }
    #[test]
    fn cancellations_keep_setting_and_success_persists() {
        let p = session(false);
        p.begin().unwrap();
        assert!(p.finish("enable", Err("auth_cancelled")).is_err());
        assert!(!p.snapshot().unwrap().enabled);
        p.begin().unwrap();
        p.lock(LockReason::FocusLost);
        p.finish("enable", Ok(())).unwrap();
        let path = p.0.lock().unwrap().path.clone();
        assert!(Privacy::load(path.clone()).snapshot().unwrap().locked);
        p.begin().unwrap();
        assert!(p.finish("disable", Err("auth_cancelled")).is_err());
        assert!(p.snapshot().unwrap().enabled);
        std::fs::remove_file(path).unwrap();
    }
    #[test]
    fn interrupted_export_removes_only_its_temporary_copy() {
        let destination =
            std::env::temp_dir().join(format!("chinotto-export-{}", uuid::Uuid::new_v4()));
        std::fs::write(&destination, "earlier export").unwrap();
        let export = ProtectedExport::stage(destination.clone(), 0).unwrap();
        let temporary = export.temporary.clone();
        let directory = export.staging_directory.clone();
        std::fs::write(&temporary, "unfinished private export").unwrap();
        drop(export);
        assert!(!temporary.exists());
        assert!(directory.map_or(true, |path| !path.exists()));
        assert_eq!(
            std::fs::read_to_string(&destination).unwrap(),
            "earlier export"
        );
        std::fs::remove_file(destination).unwrap();
    }
    #[test]
    fn relocking_before_export_commit_preserves_the_previous_file() {
        let p = session(false);
        let destination =
            std::env::temp_dir().join(format!("chinotto-export-{}", uuid::Uuid::new_v4()));
        std::fs::write(&destination, "earlier export").unwrap();
        let export =
            ProtectedExport::stage(destination.clone(), p.snapshot().unwrap().epoch).unwrap();
        std::fs::write(&export.temporary, "private replacement").unwrap();
        p.begin().unwrap();
        p.finish("enable", Ok(())).unwrap();
        assert!(export.commit_for_session(&p).is_err());
        assert_eq!(
            std::fs::read_to_string(&destination).unwrap(),
            "earlier export"
        );
        drop(export);
        std::fs::remove_file(destination).unwrap();
        std::fs::remove_file(p.0.lock().unwrap().path.clone()).unwrap();
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn sandboxed_export_needs_only_the_selected_destination() {
        let directory =
            std::env::temp_dir().join(format!("chinotto-save-panel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let directory = directory.canonicalize().unwrap();
        let destination = directory.join("мысли — record.zip");
        let quote = |path: &std::path::Path| {
            path.to_str()
                .unwrap()
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
        };
        let policy = format!(
            "(version 1)(allow default)(deny file-write* (subpath \"{}\"))(allow file-write* (literal \"{}\"))",
            quote(&directory), quote(&destination)
        );
        let result = std::process::Command::new("/usr/bin/sandbox-exec")
            .args(["-p", &policy])
            .arg(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "privacy::tests::sandboxed_export_child",
                "--nocapture",
            ])
            .env("CHINOTTO_EXPORT_SANDBOX_DESTINATION", &destination)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        assert_eq!(
            std::fs::read_to_string(destination).unwrap(),
            "replacement export"
        );
        std::fs::remove_dir_all(directory).unwrap();
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn sandboxed_export_child() {
        let Some(destination) = std::env::var_os("CHINOTTO_EXPORT_SANDBOX_DESTINATION") else {
            return;
        };
        let destination = PathBuf::from(destination);
        // Negative control: the original sibling-temp implementation must fail here.
        assert!(std::fs::write(destination.with_extension("tmp"), "not granted").is_err());
        let p = session(false);
        for content in ["first export", "replacement export"] {
            let export = ProtectedExport::stage(destination.clone(), 0).unwrap();
            let directory = export.staging_directory.clone().unwrap();
            std::fs::write(&export.temporary, content).unwrap();
            export.commit_for_session(&p).unwrap();
            drop(export);
            assert!(!directory.exists());
            assert_eq!(std::fs::read_to_string(&destination).unwrap(), content);
        }
        let export = ProtectedExport::stage(destination.clone(), 0).unwrap();
        let directory = export.staging_directory.clone().unwrap();
        std::fs::write(&export.temporary, "cancelled export").unwrap();
        drop(export);
        assert!(!directory.exists());
        assert_eq!(
            std::fs::read_to_string(destination).unwrap(),
            "replacement export"
        );
    }
    #[test]
    fn locked_command_boundary_excludes_all_private_entry_points() {
        for name in [
            "recent_fragments",
            "find_fragments",
            "fragment_history",
            "materials_for",
            "select_return",
            "list_entries",
            "get_entry",
            "search_entries",
            "export_record",
            "export_entries",
            "prepare_record_restore",
            "restore_record_archive",
            "record_sync_snapshot",
            "open_wording_conflicts",
            "create_backup",
            "write_utf8_file",
            "continue_fragment",
            "correct_fragment",
        ] {
            assert!(!allowed_while_locked(name), "{name}");
        }
        for name in [
            "capture_fragment",
            "capture_encounter",
            "capture_voice",
            "privacy_authenticate",
        ] {
            assert!(allowed_while_locked(name));
        }
    }
}
