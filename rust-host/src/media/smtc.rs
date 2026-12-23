//! WinRT GSMTC listener running on a dedicated MTA thread.
//!
//! * Calls `CoInitializeEx(None, COINIT_MULTITHREADED)` on thread entry and
//!   `CoUninitialize()` on exit.
//! * `TypedEventHandler` callbacks only call `SyncSender::try_send` so WinRT
//!   threads can never block or deadlock against the UI thread.
//! * Tracks every `EventRegistrationToken` and revokes them on session switch
//!   and shutdown.

use std::sync::mpsc::{self, Receiver, SyncSender, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use windows::Foundation::TypedEventHandler;
use windows::Media::Control::{
    CurrentSessionChangedEventArgs, GlobalSystemMediaTransportControlsSession,
    GlobalSystemMediaTransportControlsSessionManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus, MediaPropertiesChangedEventArgs,
    PlaybackInfoChangedEventArgs, TimelinePropertiesChangedEventArgs,
};
use windows::Storage::Streams::{DataReader, IRandomAccessStreamReference};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

const MAX_COVER_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct SmtcSnapshot {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub source_app_id: String,
    pub playing: bool,
    pub position_ms: Option<f64>,
    pub duration_ms: Option<f64>,
    pub sample_age_ms: Option<f64>,
    pub rate: Option<f64>,
    pub published: bool,
    pub cover: Option<(String, Vec<u8>)>,
}

#[derive(Debug, Clone)]
pub enum SmtcEvent {
    Snapshot(SmtcSnapshot),
    Cleared,
    SeekFailed,
}

#[derive(Debug, Clone)]
pub enum SmtcCommand {
    TogglePlayback,
    SkipNext,
    SkipPrevious,
    SeekPositionMs(i64),
    Shutdown,
}

enum WakeReason {
    Changed,
}

/// Convert WinRT `TimeSpan.Duration` (100-ns ticks) to milliseconds.
fn ticks_to_ms(ticks: i64) -> f64 {
    (ticks as f64) / 10_000.0
}

/// WinRT `DateTime.UniversalTime` is 100-ns intervals since 1601-01-01T00:00:00Z.
/// Unix epoch offset in 100-ns intervals is 116_444_736_000_000_000.
const WINRT_UNIX_EPOCH_TICKS: i64 = 116_444_736_000_000_000;

fn compute_sample_age_ms(universal_time: i64) -> Option<f64> {
    if universal_time <= 0 {
        return None;
    }
    let unix_ticks = universal_time.checked_sub(WINRT_UNIX_EPOCH_TICKS)?;
    if unix_ticks <= 0 {
        return None;
    }
    let now_ticks = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_nanos() as i128
        / 100;
    let age_ms = ((now_ticks - unix_ticks as i128) as f64) / 10_000.0;
    if !age_ms.is_finite() || age_ms < -500.0 || age_ms > 60_000.0 {
        return None;
    }
    Some(age_ms.max(0.0))
}

struct SessionTokens {
    session: GlobalSystemMediaTransportControlsSession,
    media_token: i64,
    playback_token: i64,
    timeline_token: i64,
}

impl SessionTokens {
    fn revoke(self) {
        let _ = self.session.RemoveMediaPropertiesChanged(self.media_token);
        let _ = self.session.RemovePlaybackInfoChanged(self.playback_token);
        let _ = self.session.RemoveTimelinePropertiesChanged(self.timeline_token);
    }
}

fn attach_session_handlers(
    session: &GlobalSystemMediaTransportControlsSession,
    wake_tx: &SyncSender<WakeReason>,
) -> Option<SessionTokens> {
    let tx1 = wake_tx.clone();
    let media_token = session
        .MediaPropertiesChanged(&TypedEventHandler::<
            GlobalSystemMediaTransportControlsSession,
            MediaPropertiesChangedEventArgs,
        >::new(move |_, _| {
            let _ = tx1.try_send(WakeReason::Changed);
            Ok(())
        }))
        .ok()?;

    let tx2 = wake_tx.clone();
    let playback_token = session
        .PlaybackInfoChanged(&TypedEventHandler::<
            GlobalSystemMediaTransportControlsSession,
            PlaybackInfoChangedEventArgs,
        >::new(move |_, _| {
            let _ = tx2.try_send(WakeReason::Changed);
            Ok(())
        }))
        .ok()?;

    let tx3 = wake_tx.clone();
    let timeline_token = session
        .TimelinePropertiesChanged(&TypedEventHandler::<
            GlobalSystemMediaTransportControlsSession,
            TimelinePropertiesChangedEventArgs,
        >::new(move |_, _| {
            let _ = tx3.try_send(WakeReason::Changed);
            Ok(())
        }))
        .ok()?;

    Some(SessionTokens {
        session: session.clone(),
        media_token,
        playback_token,
        timeline_token,
    })
}

fn sniff_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "application/octet-stream"
    }
}

fn read_thumbnail_bytes(thumb_ref: &IRandomAccessStreamReference) -> Option<(String, Vec<u8>)> {
    let stream = thumb_ref.OpenReadAsync().ok()?.get().ok()?;
    let size = stream.Size().ok()? as usize;
    if size == 0 || size > MAX_COVER_BYTES {
        return None;
    }
    let input = stream.GetInputStreamAt(0).ok()?;
    let reader = DataReader::CreateDataReader(&input).ok()?;
    let loaded = reader.LoadAsync(size as u32).ok()?.get().ok()? as usize;
    if loaded == 0 {
        return None;
    }
    let mut buf = vec![0u8; loaded];
    reader.ReadBytes(&mut buf).ok()?;
    let mime = sniff_image_mime(&buf).to_string();
    Some((mime, buf))
}

fn read_snapshot(
    session: &GlobalSystemMediaTransportControlsSession,
    fetch_cover: bool,
) -> Option<SmtcSnapshot> {
    let source_app_id = session
        .SourceAppUserModelId()
        .map(|s| s.to_string_lossy())
        .unwrap_or_default();

    let (title, artist, album, cover) =
        match session.TryGetMediaPropertiesAsync().and_then(|op| op.get()) {
            Ok(props) => {
                let c = if fetch_cover {
                    props.Thumbnail().ok().and_then(|t| read_thumbnail_bytes(&t))
                } else {
                    None
                };
                (
                    props.Title().map(|s| s.to_string_lossy()).unwrap_or_default(),
                    props.Artist().map(|s| s.to_string_lossy()).unwrap_or_default(),
                    props
                        .AlbumTitle()
                        .map(|s| s.to_string_lossy())
                        .unwrap_or_default(),
                    c,
                )
            }
            Err(_) => (String::new(), String::new(), String::new(), None),
        };

    let (playing, rate) = match session.GetPlaybackInfo() {
        Ok(info) => {
            let is_playing = info
                .PlaybackStatus()
                .map(|st| st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
                .unwrap_or(false);
            let r = info
                .PlaybackRate()
                .ok()
                .and_then(|opt| opt.Value().ok());
            (is_playing, r)
        }
        Err(_) => (false, None),
    };

    let (position_ms, duration_ms, sample_age_ms, published) = match session.GetTimelineProperties() {
        Ok(tl) => {
            let start = tl.StartTime().map(|t| ticks_to_ms(t.Duration)).unwrap_or(0.0);
            let end = tl.EndTime().map(|t| ticks_to_ms(t.Duration)).unwrap_or(0.0);
            let raw_pos = tl.Position().map(|t| ticks_to_ms(t.Duration)).unwrap_or(0.0);
            let max_seek = tl.MaxSeekTime().map(|t| ticks_to_ms(t.Duration)).unwrap_or(0.0);
            let updated_ticks = tl.LastUpdatedTime().map(|d| d.UniversalTime).unwrap_or(0);

            let dur = if end - start > 0.0 {
                Some(end - start)
            } else {
                None
            };
            let pos = (raw_pos - start).max(0.0);
            let is_pub = dur.unwrap_or(0.0) > 0.0 || pos > 0.0 || max_seek > 0.0;
            let age = compute_sample_age_ms(updated_ticks);
            (Some(pos), dur, age, is_pub)
        }
        Err(_) => (None, None, None, false),
    };

    if title.is_empty() && artist.is_empty() {
        return None;
    }

    Some(SmtcSnapshot {
        title,
        artist,
        album,
        source_app_id,
        playing,
        position_ms,
        duration_ms,
        sample_age_ms,
        rate,
        published,
        cover,
    })
}

pub struct SmtcService {
    cmd_tx: SyncSender<SmtcCommand>,
    handle: Option<JoinHandle<()>>,
}

impl SmtcService {
    pub fn start<F>(on_event: F) -> Self
    where
        F: Fn(SmtcEvent) + Send + 'static,
    {
        let (cmd_tx, cmd_rx) = mpsc::sync_channel::<SmtcCommand>(64);
        let handle = thread::Builder::new()
            .name("paprika-smtc".to_string())
            .spawn(move || run_mta_loop(cmd_rx, on_event))
            .expect("spawn paprika-smtc thread");

        Self {
            cmd_tx,
            handle: Some(handle),
        }
    }

    pub fn send(&self, cmd: SmtcCommand) {
        let _ = self.cmd_tx.try_send(cmd);
    }

    pub fn shutdown(&mut self) {
        let _ = self.cmd_tx.try_send(SmtcCommand::Shutdown);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for SmtcService {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn run_mta_loop<F>(cmd_rx: Receiver<SmtcCommand>, on_event: F)
where
    F: Fn(SmtcEvent) + Send + 'static,
{
    let com_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let should_uninit = com_hr.is_ok();

    let (wake_tx, wake_rx) = mpsc::sync_channel::<WakeReason>(32);

    let manager = match GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
        .and_then(|op| op.get())
    {
        Ok(m) => m,
        Err(err) => {
            eprintln!("[smtc] Failed to acquire GSMTC SessionManager: {err}");
            if should_uninit {
                unsafe { CoUninitialize() };
            }
            return;
        }
    };

    let wake_for_mgr = wake_tx.clone();
    let mgr_token = manager
        .CurrentSessionChanged(&TypedEventHandler::<
            GlobalSystemMediaTransportControlsSessionManager,
            CurrentSessionChangedEventArgs,
        >::new(move |_, _| {
            let _ = wake_for_mgr.try_send(WakeReason::Changed);
            Ok(())
        }))
        .ok();

    let mut active_tokens: Option<SessionTokens> = None;
    let mut current_session: Option<GlobalSystemMediaTransportControlsSession> = None;
    let mut current_aumid = String::new();
    let mut last_track_sig = String::new();
    let mut last_poll = Instant::now() - Duration::from_secs(10);

    let refresh_session =
        |mgr: &GlobalSystemMediaTransportControlsSessionManager,
         active_tokens: &mut Option<SessionTokens>,
         current_session: &mut Option<GlobalSystemMediaTransportControlsSession>,
         current_aumid: &mut String| {
            let next = mgr.GetCurrentSession().ok();
            let next_aumid = next
                .as_ref()
                .and_then(|s| s.SourceAppUserModelId().ok())
                .map(|s| s.to_string_lossy())
                .unwrap_or_default();

            let changed = match (&*current_session, &next) {
                (None, None) => false,
                (Some(_), None) | (None, Some(_)) => true,
                (Some(_), Some(_)) => next_aumid != *current_aumid,
            };

            if changed {
                if let Some(old) = active_tokens.take() {
                    old.revoke();
                }
                if let Some(ref sess) = next {
                    *active_tokens = attach_session_handlers(sess, &wake_tx);
                }
                *current_session = next;
                *current_aumid = next_aumid;
            }
        };

    loop {
        let mut shutdown = false;
        let mut woke = false;

        loop {
            match cmd_rx.try_recv() {
                Ok(SmtcCommand::TogglePlayback) => {
                    if let Some(ref s) = current_session {
                        let _ = s.TryTogglePlayPauseAsync();
                    }
                    woke = true;
                }
                Ok(SmtcCommand::SkipNext) => {
                    if let Some(ref s) = current_session {
                        let _ = s.TrySkipNextAsync();
                    }
                    woke = true;
                }
                Ok(SmtcCommand::SkipPrevious) => {
                    if let Some(ref s) = current_session {
                        let _ = s.TrySkipPreviousAsync();
                    }
                    woke = true;
                }
                Ok(SmtcCommand::SeekPositionMs(ms)) => {
                    if let Some(ref s) = current_session {
                        let ticks = ms.max(0).saturating_mul(10_000);
                        let ok = s
                            .TryChangePlaybackPositionAsync(ticks)
                            .and_then(|op| op.get())
                            .unwrap_or(false);
                        if !ok {
                            on_event(SmtcEvent::SeekFailed);
                        }
                    } else {
                        on_event(SmtcEvent::SeekFailed);
                    }
                    woke = true;
                }
                Ok(SmtcCommand::Shutdown) | Err(TryRecvError::Disconnected) => {
                    shutdown = true;
                    break;
                }
                Err(TryRecvError::Empty) => break,
            }
        }

        if shutdown {
            break;
        }

        while wake_rx.try_recv().is_ok() {
            woke = true;
        }

        if woke || last_poll.elapsed() >= Duration::from_millis(500) {
            last_poll = Instant::now();
            refresh_session(
                &manager,
                &mut active_tokens,
                &mut current_session,
                &mut current_aumid,
            );
            match current_session.as_ref().and_then(|s| read_snapshot(s, false)) {
                Some(mut snap) => {
                    let sig = format!("{}|{}|{}", snap.title, snap.artist, snap.album);
                    if sig != last_track_sig {
                        last_track_sig = sig;
                        if let Some(ref sess) = current_session {
                            if let Ok(props) =
                                sess.TryGetMediaPropertiesAsync().and_then(|op| op.get())
                            {
                                snap.cover = props
                                    .Thumbnail()
                                    .ok()
                                    .and_then(|t| read_thumbnail_bytes(&t));
                            }
                        }
                    }
                    on_event(SmtcEvent::Snapshot(snap));
                }
                None => {
                    last_track_sig.clear();
                    on_event(SmtcEvent::Cleared);
                }
            }
        }

        thread::sleep(Duration::from_millis(50));
    }

    if let Some(tokens) = active_tokens.take() {
        tokens.revoke();
    }
    if let Some(tok) = mgr_token {
        let _ = manager.RemoveCurrentSessionChanged(tok);
    }
    drop(manager);

    if should_uninit {
        unsafe { CoUninitialize() };
    }
}
