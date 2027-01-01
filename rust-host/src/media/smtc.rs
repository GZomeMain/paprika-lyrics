//! WinRT GSMTC listener running on a dedicated MTA thread.
//!
//! * Calls `CoInitializeEx(None, COINIT_MULTITHREADED)` on thread entry and
//!   `CoUninitialize()` on exit.
//! * Subscribes to both `CurrentSessionChanged` and `SessionsChanged` and scores
//!   all sessions from `GetSessions()` (preferring actively `Playing` sessions
//!   with metadata and published timelines).
//! * Re-reads `Thumbnail()` on `MediaPropertiesChanged` / session switch even
//!   when `(title, artist, album)` is unchanged, deduplicated by content hash.
//! * `TypedEventHandler` callbacks only call `SyncSender::try_send` so WinRT
//!   threads can never block or deadlock against the UI thread.
//! * Tracks every `EventRegistrationToken` and revokes them on session switch
//!   and shutdown.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::mpsc::{self, Receiver, SyncSender, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use windows::Foundation::TypedEventHandler;
use windows::Media::Control::{
    CurrentSessionChangedEventArgs, GlobalSystemMediaTransportControlsSession,
    GlobalSystemMediaTransportControlsSessionManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus, MediaPropertiesChangedEventArgs,
    PlaybackInfoChangedEventArgs, SessionsChangedEventArgs, TimelinePropertiesChangedEventArgs,
};
use windows::Storage::Streams::{DataReader, IRandomAccessStreamReference};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use crate::media::source_detector::{detect_source, SourceInfo};

const MAX_COVER_BYTES: usize = 2 * 1024 * 1024;
const WINRT_UNIX_EPOCH_TICKS: i64 = 116_444_736_000_000_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SmtcSourceEntry {
    pub key: String,
    pub app_id: String,
    pub source: SourceInfo,
    pub title: String,
    pub artist: String,
    pub playing: bool,
    pub is_current: bool,
    pub is_locked: bool,
}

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
}

#[derive(Debug, Clone)]
pub enum SmtcEvent {
    Snapshot(SmtcSnapshot),
    SourcesUpdated {
        sources: Vec<SmtcSourceEntry>,
        locked_source_key: Option<String>,
    },
    CoverUpdated {
        sig: String,
        cover: Option<(String, Vec<u8>)>,
    },
    Cleared,
    SeekFailed,
}

#[derive(Debug, Clone)]
pub enum SmtcCommand {
    TogglePlayback,
    SkipNext,
    SkipPrevious,
    SeekPositionMs(i64),
    LockSource(Option<String>),
    Shutdown,
}

#[derive(Debug, Clone, Copy)]
enum WakeReason {
    MediaChanged,
    Command,
    Other,
}

fn ticks_to_ms(ticks: i64) -> f64 {
    (ticks as f64) / 10_000.0
}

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

fn hash_cover(bytes: &[u8]) -> u64 {
    let mut h = DefaultHasher::new();
    bytes.hash(&mut h);
    h.finish()
}

fn sniff_image_mime(bytes: &[u8], stream_content_type: &str) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        let ct = stream_content_type.to_ascii_lowercase();
        if ct.contains("png") {
            "image/png"
        } else if ct.contains("webp") {
            "image/webp"
        } else {
            "image/jpeg"
        }
    }
}

fn read_thumbnail_bytes(thumb_ref: &IRandomAccessStreamReference) -> Option<(String, Vec<u8>)> {
    let stream = thumb_ref.OpenReadAsync().ok()?.get().ok()?;
    let size = stream.Size().ok()? as usize;
    if size == 0 || size > MAX_COVER_BYTES {
        return None;
    }
    let content_type = stream
        .ContentType()
        .map(|s| s.to_string_lossy())
        .unwrap_or_default();
    let input = stream.GetInputStreamAt(0).ok()?;
    let reader = DataReader::CreateDataReader(&input).ok()?;

    let mut out = Vec::with_capacity(size);
    let mut remaining = size;
    while remaining > 0 {
        let chunk = remaining.min(64 * 1024) as u32;
        let loaded = reader.LoadAsync(chunk).ok()?.get().ok()? as usize;
        if loaded == 0 {
            break;
        }
        let mut tmp = vec![0u8; loaded];
        reader.ReadBytes(&mut tmp).ok()?;
        out.extend_from_slice(&tmp);
        remaining = remaining.saturating_sub(loaded);
    }
    if out.is_empty() {
        return None;
    }
    let mime = sniff_image_mime(&out, &content_type).to_string();
    Some((mime, out))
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
            let _ = tx1.try_send(WakeReason::MediaChanged);
            Ok(())
        }))
        .ok()?;

    let tx2 = wake_tx.clone();
    let playback_token = session
        .PlaybackInfoChanged(&TypedEventHandler::<
            GlobalSystemMediaTransportControlsSession,
            PlaybackInfoChangedEventArgs,
        >::new(move |_, _| {
            let _ = tx2.try_send(WakeReason::Other);
            Ok(())
        }))
        .ok()?;

    let tx3 = wake_tx.clone();
    let timeline_token = session
        .TimelinePropertiesChanged(&TypedEventHandler::<
            GlobalSystemMediaTransportControlsSession,
            TimelinePropertiesChangedEventArgs,
        >::new(move |_, _| {
            let _ = tx3.try_send(WakeReason::Other);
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

fn score_session(
    sess: &GlobalSystemMediaTransportControlsSession,
    current_aumid: &str,
) -> (u8, u8, u8, u8) {
    let playing = sess
        .GetPlaybackInfo()
        .ok()
        .and_then(|info| info.PlaybackStatus().ok())
        .map(|st| st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
        .unwrap_or(false) as u8;

    let has_meta = sess
        .TryGetMediaPropertiesAsync()
        .and_then(|op| op.get())
        .map(|p| {
            let t = p.Title().map(|s| s.to_string_lossy()).unwrap_or_default();
            let a = p.Artist().map(|s| s.to_string_lossy()).unwrap_or_default();
            (!t.trim().is_empty() || !a.trim().is_empty()) as u8
        })
        .unwrap_or(0);

    let has_timeline = sess
        .GetTimelineProperties()
        .ok()
        .map(|tl| {
            let start = tl.StartTime().map(|t| t.Duration).unwrap_or(0);
            let end = tl.EndTime().map(|t| t.Duration).unwrap_or(0);
            let pos = tl.Position().map(|t| t.Duration).unwrap_or(0);
            (end > start || pos > 0) as u8
        })
        .unwrap_or(0);

    let is_current = sess
        .SourceAppUserModelId()
        .map(|s| !current_aumid.is_empty() && s.to_string_lossy() == current_aumid)
        .unwrap_or(false) as u8;

    (playing, has_meta, has_timeline, is_current)
}

fn select_best_session(
    mgr: &GlobalSystemMediaTransportControlsSessionManager,
    locked_key: Option<&str>,
) -> Option<GlobalSystemMediaTransportControlsSession> {
    let current_aumid = mgr
        .GetCurrentSession()
        .ok()
        .and_then(|s| s.SourceAppUserModelId().ok())
        .map(|s| s.to_string_lossy())
        .unwrap_or_default();

    let Ok(list) = mgr.GetSessions() else {
        return mgr.GetCurrentSession().ok();
    };
    let count = list.Size().unwrap_or(0);
    if count == 0 {
        return mgr.GetCurrentSession().ok();
    }

    let mut locked_match: Option<GlobalSystemMediaTransportControlsSession> = None;
    let mut best: Option<(GlobalSystemMediaTransportControlsSession, (u8, u8, u8, u8))> = None;
    for i in 0..count {
        let Ok(sess) = list.GetAt(i) else {
            continue;
        };
        if let Some(lock) = locked_key {
            let app_id = sess
                .SourceAppUserModelId()
                .map(|s| s.to_string_lossy())
                .unwrap_or_default();
            if !app_id.is_empty() && (app_id == lock || app_id.eq_ignore_ascii_case(lock)) {
                locked_match = Some(sess);
                break;
            }
            let src = detect_source(&app_id, "", "");
            if src.id.eq_ignore_ascii_case(lock) {
                locked_match = Some(sess.clone());
            }
        }
        let sc = score_session(&sess, &current_aumid);
        if best.as_ref().map(|(_, bs)| sc > *bs).unwrap_or(true) {
            best = Some((sess, sc));
        }
    }
    locked_match.or_else(|| best.map(|(s, _)| s))
}

fn collect_available_sources(
    mgr: &GlobalSystemMediaTransportControlsSessionManager,
    active_aumid: &str,
    locked_key: Option<&str>,
) -> Vec<SmtcSourceEntry> {
    let Ok(list) = mgr.GetSessions() else {
        return Vec::new();
    };
    let count = list.Size().unwrap_or(0);
    let mut out = Vec::with_capacity(count as usize);
    for i in 0..count {
        let Ok(sess) = list.GetAt(i) else {
            continue;
        };
        let app_id = sess
            .SourceAppUserModelId()
            .map(|s| s.to_string_lossy())
            .unwrap_or_default();
        if app_id.trim().is_empty() {
            continue;
        }
        let (title, artist) = sess
            .TryGetMediaPropertiesAsync()
            .and_then(|op| op.get())
            .map(|p| {
                (
                    p.Title().map(|s| s.to_string_lossy()).unwrap_or_default(),
                    p.Artist().map(|s| s.to_string_lossy()).unwrap_or_default(),
                )
            })
            .unwrap_or_default();
        let playing = sess
            .GetPlaybackInfo()
            .ok()
            .and_then(|info| info.PlaybackStatus().ok())
            .map(|st| st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
            .unwrap_or(false);
        let source = detect_source(&app_id, &title, &artist);
        let is_locked = locked_key
            .map(|lk| {
                lk == app_id
                    || lk.eq_ignore_ascii_case(&app_id)
                    || lk.eq_ignore_ascii_case(&source.id)
            })
            .unwrap_or(false);
        let is_current = !active_aumid.is_empty() && app_id == active_aumid;
        out.push(SmtcSourceEntry {
            key: app_id.clone(),
            app_id,
            source,
            title,
            artist,
            playing,
            is_current,
            is_locked,
        });
    }
    out
}

type CoverData = (String, Vec<u8>);

fn read_snapshot(
    session: &GlobalSystemMediaTransportControlsSession,
    read_thumb: bool,
) -> Option<(SmtcSnapshot, Option<CoverData>)> {
    let source_app_id = session
        .SourceAppUserModelId()
        .map(|s| s.to_string_lossy())
        .unwrap_or_default();

    let (title, artist, album, cover) =
        match session.TryGetMediaPropertiesAsync().and_then(|op| op.get()) {
            Ok(props) => {
                let c = if read_thumb {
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
            let r = info.PlaybackRate().ok().and_then(|opt| opt.Value().ok());
            (is_playing, r)
        }
        Err(_) => (false, None),
    };

    let (position_ms, duration_ms, sample_age_ms, published) = match session.GetTimelineProperties()
    {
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

    Some((
        SmtcSnapshot {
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
        },
        cover,
    ))
}

pub struct SmtcService {
    cmd_tx: SyncSender<SmtcCommand>,
    wake_tx: SyncSender<WakeReason>,
    handle: Option<JoinHandle<()>>,
}

impl SmtcService {
    pub fn start<F>(on_event: F) -> Self
    where
        F: Fn(SmtcEvent) + Send + 'static,
    {
        let (cmd_tx, cmd_rx) = mpsc::sync_channel::<SmtcCommand>(64);
        let (wake_tx, wake_rx) = mpsc::sync_channel::<WakeReason>(32);
        let wake_for_loop = wake_tx.clone();
        let handle = thread::Builder::new()
            .name("paprika-smtc".to_string())
            .spawn(move || run_mta_loop(cmd_rx, wake_for_loop, wake_rx, on_event))
            .expect("spawn paprika-smtc thread");

        Self {
            cmd_tx,
            wake_tx,
            handle: Some(handle),
        }
    }

    pub fn send(&self, cmd: SmtcCommand) {
        let _ = self.cmd_tx.try_send(cmd);
        let _ = self.wake_tx.try_send(WakeReason::Command);
    }

    pub fn shutdown(&mut self) {
        let _ = self.cmd_tx.try_send(SmtcCommand::Shutdown);
        let _ = self.wake_tx.try_send(WakeReason::Command);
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

fn run_mta_loop<F>(
    cmd_rx: Receiver<SmtcCommand>,
    wake_tx: SyncSender<WakeReason>,
    wake_rx: Receiver<WakeReason>,
    on_event: F,
)
where
    F: Fn(SmtcEvent) + Send + 'static,
{
    let com_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let should_uninit = com_hr.is_ok();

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

    let wake_for_cur = wake_tx.clone();
    let cur_token = manager
        .CurrentSessionChanged(&TypedEventHandler::<
            GlobalSystemMediaTransportControlsSessionManager,
            CurrentSessionChangedEventArgs,
        >::new(move |_, _| {
            let _ = wake_for_cur.try_send(WakeReason::MediaChanged);
            Ok(())
        }))
        .ok();

    let wake_for_sess = wake_tx.clone();
    let sess_token = manager
        .SessionsChanged(&TypedEventHandler::<
            GlobalSystemMediaTransportControlsSessionManager,
            SessionsChangedEventArgs,
        >::new(move |_, _| {
            let _ = wake_for_sess.try_send(WakeReason::MediaChanged);
            Ok(())
        }))
        .ok();

    let mut active_tokens: Option<SessionTokens> = None;
    let mut current_session: Option<GlobalSystemMediaTransportControlsSession> = None;
    let mut current_aumid = String::new();
    let mut locked_source_key: Option<String> = None;
    let mut last_sources: Vec<SmtcSourceEntry> = Vec::new();
    let mut last_locked_pushed: Option<String> = None;
    let mut last_track_sig = String::new();
    let mut last_cover_hash: Option<u64> = None;
    let mut last_poll = Instant::now() - Duration::from_secs(10);
    let mut last_cover_retry = Instant::now() - Duration::from_secs(10);
    let mut followup_poll_at: Option<Instant> = None;
    let mut pending_wake = false;
    let mut pending_media = false;

    loop {
        let mut shutdown = false;
        let mut woke = std::mem::take(&mut pending_wake);
        let mut media_changed = std::mem::take(&mut pending_media);

        loop {
            match cmd_rx.try_recv() {
                Ok(SmtcCommand::TogglePlayback) => {
                    if let Some(ref s) = current_session {
                        let toggled = s
                            .TryTogglePlayPauseAsync()
                            .and_then(|op| op.get())
                            .unwrap_or(false);
                        if !toggled {
                            let is_playing = s
                                .GetPlaybackInfo()
                                .and_then(|p| p.PlaybackStatus())
                                .map(|st| {
                                    st == GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing
                                })
                                .unwrap_or(false);
                            if is_playing {
                                let _ = s.TryPauseAsync().and_then(|op| op.get());
                            } else {
                                let _ = s.TryPlayAsync().and_then(|op| op.get());
                            }
                        }
                    }
                    followup_poll_at = Some(Instant::now() + Duration::from_millis(250));
                    woke = true;
                }
                Ok(SmtcCommand::SkipNext) => {
                    if let Some(ref s) = current_session {
                        let _ = s.TrySkipNextAsync().and_then(|op| op.get());
                    }
                    followup_poll_at = Some(Instant::now() + Duration::from_millis(250));
                    woke = true;
                }
                Ok(SmtcCommand::SkipPrevious) => {
                    if let Some(ref s) = current_session {
                        let _ = s.TrySkipPreviousAsync().and_then(|op| op.get());
                    }
                    followup_poll_at = Some(Instant::now() + Duration::from_millis(250));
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
                Ok(SmtcCommand::LockSource(key)) => {
                    locked_source_key = key.filter(|s| !s.trim().is_empty());
                    media_changed = true;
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

        while let Ok(reason) = wake_rx.try_recv() {
            woke = true;
            if matches!(reason, WakeReason::MediaChanged) {
                media_changed = true;
            }
        }

        let followup_due = followup_poll_at
            .map(|due| Instant::now() >= due)
            .unwrap_or(false);
        if woke || followup_due || last_poll.elapsed() >= Duration::from_millis(500) {
            if followup_due {
                followup_poll_at = None;
            }
            last_poll = Instant::now();
            let next = select_best_session(&manager, locked_source_key.as_deref());
            let next_aumid = next
                .as_ref()
                .and_then(|s| s.SourceAppUserModelId().ok())
                .map(|s| s.to_string_lossy())
                .unwrap_or_default();

            let sources =
                collect_available_sources(&manager, &next_aumid, locked_source_key.as_deref());
            if sources != last_sources || locked_source_key != last_locked_pushed {
                last_sources = sources.clone();
                last_locked_pushed = locked_source_key.clone();
                on_event(SmtcEvent::SourcesUpdated {
                    sources,
                    locked_source_key: locked_source_key.clone(),
                });
            }

            let session_changed = match (&current_session, &next) {
                (None, None) => false,
                (Some(_), None) | (None, Some(_)) => true,
                (Some(_), Some(_)) => next_aumid != current_aumid,
            };

            if session_changed {
                if let Some(old) = active_tokens.take() {
                    old.revoke();
                }
                if let Some(ref sess) = next {
                    active_tokens = attach_session_handlers(sess, &wake_tx);
                }
                current_session = next;
                current_aumid = next_aumid;
                media_changed = true;
            }

            // Retry thumbnail every ~1.5s if we still don't have one for the active track
            let retry_missing_cover = last_cover_hash.is_none()
                && last_cover_retry.elapsed() >= Duration::from_millis(1500);
            let want_thumb = media_changed || retry_missing_cover;

            match current_session.as_ref().and_then(|s| read_snapshot(s, want_thumb)) {
                Some((snap, cover_opt)) => {
                    let sig = format!("{}|{}|{}", snap.title, snap.artist, snap.album);
                    let track_changed = sig != last_track_sig;
                    if track_changed {
                        last_track_sig = sig.clone();
                        last_cover_hash = None;
                        if !want_thumb {
                            // Ensure we read thumbnail immediately on track change even if no event fired
                            if let Some(ref sess) = current_session {
                                let late_cover = sess
                                    .TryGetMediaPropertiesAsync()
                                    .and_then(|op| op.get())
                                    .ok()
                                    .and_then(|p| p.Thumbnail().ok())
                                    .and_then(|t| read_thumbnail_bytes(&t));
                                last_cover_retry = Instant::now();
                                let new_hash = late_cover.as_ref().map(|(_, b)| hash_cover(b));
                                last_cover_hash = new_hash;
                                on_event(SmtcEvent::Snapshot(snap));
                                on_event(SmtcEvent::CoverUpdated {
                                    sig,
                                    cover: late_cover,
                                });
                                continue;
                            }
                        }
                    }

                    on_event(SmtcEvent::Snapshot(snap));

                    if want_thumb {
                        last_cover_retry = Instant::now();
                        let new_hash = cover_opt.as_ref().map(|(_, b)| hash_cover(b));
                        if track_changed || new_hash != last_cover_hash {
                            last_cover_hash = new_hash;
                            on_event(SmtcEvent::CoverUpdated {
                                sig,
                                cover: cover_opt,
                            });
                        }
                    }
                }
                None => {
                    if !last_track_sig.is_empty() {
                        last_track_sig.clear();
                        last_cover_hash = None;
                        on_event(SmtcEvent::Cleared);
                    }
                }
            }
        }

        let poll_interval = Duration::from_millis(500);
        let elapsed = last_poll.elapsed();
        let mut wait = poll_interval.saturating_sub(elapsed);
        if let Some(due) = followup_poll_at {
            let to_followup = due.saturating_duration_since(Instant::now());
            if to_followup < wait {
                wait = to_followup;
            }
        }
        if !wait.is_zero() {
            match wake_rx.recv_timeout(wait) {
                Ok(WakeReason::MediaChanged) => {
                    pending_wake = true;
                    pending_media = true;
                }
                Ok(WakeReason::Command) | Ok(WakeReason::Other) => {
                    pending_wake = true;
                }
                Err(_) => {}
            }
        }
    }

    if let Some(tokens) = active_tokens.take() {
        tokens.revoke();
    }
    if let Some(tok) = cur_token {
        let _ = manager.RemoveCurrentSessionChanged(tok);
    }
    if let Some(tok) = sess_token {
        let _ = manager.RemoveSessionsChanged(tok);
    }
    drop(manager);

    if should_uninit {
        unsafe { CoUninitialize() };
    }
}
