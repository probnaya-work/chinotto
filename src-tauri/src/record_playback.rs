use crate::db::Db;

#[tauri::command]
pub fn toggle_recording_playback(
    app: tauri::AppHandle,
    db: tauri::State<Db>,
    fragment_id: String,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let mtm = objc2::MainThreadMarker::new().ok_or("Playback requires the app thread.")?;
        if !crate::privacy::can_read(&app) {
            return Err("record_locked".into());
        }
        let previous = mac::playing(mtm);
        mac::stop(mtm);
        if previous.as_deref() == Some(fragment_id.as_str()) {
            return Ok(None);
        }

        let path = db
            .recording_path(&fragment_id)
            .map_err(|_| "Couldn’t open this recording.")?
            .and_then(|path| std::fs::canonicalize(path).ok())
            .ok_or("The audio for this recording is unavailable.")?;
        let audio_dir = crate::audio_dir(&app)?
            .canonicalize()
            .map_err(|_| "The audio for this recording is unavailable.")?;
        if path.parent() != Some(audio_dir.as_path()) || !path.is_file() {
            return Err("The audio for this recording is unavailable.".into());
        }
        mac::play(mtm, path, &fragment_id)?;
        Ok(Some(fragment_id))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, db, fragment_id);
        Err("Recording playback is available on macOS.".into())
    }
}

#[tauri::command]
pub fn recording_playback_status() -> Option<String> {
    #[cfg(target_os = "macos")]
    return objc2::MainThreadMarker::new().and_then(mac::playing);
    #[cfg(not(target_os = "macos"))]
    None
}

#[cfg(target_os = "macos")]
pub(crate) use mac::stop;

#[cfg(target_os = "macos")]
mod mac {
    use objc2::{rc::Retained, AnyThread, MainThreadMarker};
    use objc2_app_kit::NSSound;
    use objc2_foundation::NSString;
    use std::{cell::RefCell, path::PathBuf};

    type Playback = (String, Retained<NSSound>);

    thread_local! {
        static PLAYBACK: RefCell<Option<Playback>> = const { RefCell::new(None) };
    }

    pub fn play(_: MainThreadMarker, path: PathBuf, fragment_id: &str) -> Result<(), String> {
        let failure = "Couldn’t play this recording.";
        let path = NSString::from_str(path.to_str().ok_or(failure)?);
        let sound = NSSound::initWithContentsOfFile_byReference(NSSound::alloc(), &path, true)
            .ok_or(failure)?;
        if !sound.play() {
            return Err(failure.into());
        }
        PLAYBACK.replace(Some((fragment_id.to_owned(), sound)));
        Ok(())
    }

    pub fn playing(_: MainThreadMarker) -> Option<String> {
        PLAYBACK.with_borrow_mut(|playback| {
            if let Some((id, sound)) = playback.as_ref() {
                if sound.isPlaying() {
                    return Some(id.clone());
                }
            }
            *playback = None;
            None
        })
    }

    pub fn stop(_: MainThreadMarker) {
        if let Some((_, sound)) = PLAYBACK.take() {
            sound.stop();
        }
    }
}
