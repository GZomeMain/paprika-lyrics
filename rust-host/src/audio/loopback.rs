//! Opt-in Windows WASAPI loopback audio-reactivity engine matching
//! `core/audio_reactive.py`.
//!
//! * Pure DSP (`AudioAnalyzer` + `SilenceGate`) uses `realfft` with
//!   pre-allocated scratch buffers (zero per-frame heap allocations).
//! * Lowered adaptive peak floors: `sub: 0.015`, `mid: 0.010` (with
//!   `sub_rms * 0.25` skirt floor), `high: 0.006`, `flux: 0.008`.
//! * `20–500 Hz` `2.5x` spectral-flux weighting.
//! * Capture handles both `WAVEFORMATEXTENSIBLE` 32-bit float and 16-bit PCM,
//!   downmixes N channels to mono, derives FFT bins from the device's actual
//!   `nSamplesPerSec`, zero-fills `AUDCLNT_BUFFERFLAGS_SILENT` packets, and
//!   recovers cleanly from `AUDCLNT_E_DEVICE_INVALIDATED`.

use std::f32::consts::PI;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crossbeam_channel::{bounded, Receiver, Sender};
use realfft::num_complex::Complex;
use realfft::{RealFftPlanner, RealToComplex};
use serde::{Deserialize, Serialize};
use windows::core::GUID;
use windows::Win32::Media::Audio::{
    eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
    MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_E_DEVICE_INVALIDATED,
    AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, WAVEFORMATEX,
    WAVEFORMATEXTENSIBLE,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{
    GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
};

pub const DEFAULT_FFT_SIZE: usize = 512;
pub const DEFAULT_DECIMATE: usize = 2;
pub const PUSH_INTERVAL: Duration = Duration::from_millis(33); // ~30 Hz
pub const SILENCE_THRESHOLD: f64 = 0.015;
pub const SILENCE_GATE_S: f64 = 0.5;
pub const DEVICE_RETRY_BACKOFF: Duration = Duration::from_secs(2);

const SUB_FLOOR: f64 = 0.015;
const MID_FLOOR: f64 = 0.010;
const HIGH_FLOOR: f64 = 0.006;
const FLUX_FLOOR: f64 = 0.008;
const PEAK_DECAY: f64 = 0.996;
const ATTACK: f64 = 0.55;
const RELEASE: f64 = 0.16;
const FLUX_ATTACK: f64 = 0.72;
const FLUX_RELEASE: f64 = 0.22;

const WAVE_FORMAT_PCM: u16 = 1;
const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;

const KSDATAFORMAT_SUBTYPE_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID =
    GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct AudioFrame {
    pub sub: f64,
    pub mid: f64,
    pub high: f64,
    pub flux: f64,
    pub active: bool,
}

impl AudioFrame {
    pub fn inactive() -> Self {
        Self {
            sub: 0.0,
            mid: 0.0,
            high: 0.0,
            flux: 0.0,
            active: false,
        }
    }
}

pub struct AudioAnalyzer {
    fft_size: usize,
    decimate: usize,
    half_n: usize,
    window: Vec<f32>,
    fft: Arc<dyn RealToComplex<f32>>,
    input_buf: Vec<f32>,
    spectrum_buf: Vec<Complex<f32>>,
    scratch_buf: Vec<Complex<f32>>,
    prev_mag: Vec<f64>,
    sub_bins: (usize, usize),
    mid_bins: (usize, usize),
    high_bins: (usize, usize),
    ks_bins: (usize, usize),
    pub sub: f64,
    pub mid: f64,
    pub high: f64,
    pub flux: f64,
    sub_peak: f64,
    mid_peak: f64,
    high_peak: f64,
    flux_peak: f64,
}

impl AudioAnalyzer {
    pub fn new(sample_rate: f64, fft_size: usize, decimate: usize) -> Self {
        let dec = decimate.max(1);
        let eff_sr = sample_rate / dec as f64;
        let half_n = fft_size / 2;

        let mut planner = RealFftPlanner::<f32>::new();
        let fft = planner.plan_fft_forward(fft_size);
        let input_buf = fft.make_input_vec();
        let spectrum_buf = fft.make_output_vec();
        let scratch_buf = fft.make_scratch_vec();

        let denom = (fft_size.saturating_sub(1)).max(1) as f32;
        let window: Vec<f32> = (0..fft_size)
            .map(|i| 0.5 * (1.0 - ((2.0 * PI * i as f32) / denom).cos()))
            .collect();

        let band = |lo_hz: f64, hi_hz: f64| -> (usize, usize) {
            let nyquist = eff_sr * 0.5;
            let hi_clamped = hi_hz.min(nyquist);
            let bin_hz = eff_sr / fft_size as f64;
            let lo = ((lo_hz / bin_hz) as usize).max(1);
            let hi = ((hi_clamped / bin_hz).ceil() as usize)
                .max(lo + 1)
                .min(half_n);
            (lo, hi)
        };

        Self {
            fft_size,
            decimate: dec,
            half_n,
            window,
            fft,
            input_buf,
            spectrum_buf,
            scratch_buf,
            prev_mag: vec![0.0; half_n],
            sub_bins: band(20.0, 120.0),
            mid_bins: band(120.0, 2000.0),
            high_bins: band(2000.0, 12000.0),
            ks_bins: band(20.0, 500.0),
            sub: 0.0,
            mid: 0.0,
            high: 0.0,
            flux: 0.0,
            sub_peak: SUB_FLOOR,
            mid_peak: MID_FLOOR,
            high_peak: HIGH_FLOOR,
            flux_peak: FLUX_FLOOR,
        }
    }

    #[inline]
    fn smooth(prev: f64, target: f64, attack: f64, release: f64) -> f64 {
        let alpha = if target > prev { attack } else { release };
        prev + (target - prev) * alpha
    }

    #[inline]
    fn normalize_band(raw: f64, peak: f64, floor: f64) -> (f64, f64) {
        let new_peak = if raw > peak {
            raw
        } else {
            (peak * PEAK_DECAY).max(floor)
        };
        let norm = if new_peak > 1e-6 {
            (raw / new_peak).clamp(0.0, 1.0)
        } else {
            0.0
        };
        (norm, new_peak)
    }

    #[inline]
    fn round3(v: f64) -> f64 {
        (v * 1000.0).round() / 1000.0
    }

    /// Zero-allocation FFT + band energy + weighted spectral flux processing.
    pub fn process(&mut self, mono_samples: &[f32]) -> AudioFrame {
        let total = mono_samples.len();
        let dec = self.decimate;
        let inv_dec = 1.0 / dec as f32;

        for i in 0..self.fft_size {
            let base = i * dec;
            let val = if base + dec <= total {
                if dec == 2 {
                    (mono_samples[base] + mono_samples[base + 1]) * 0.5
                } else if dec == 1 {
                    mono_samples[base]
                } else {
                    let mut sum = 0.0_f32;
                    for j in 0..dec {
                        sum += mono_samples[base + j];
                    }
                    sum * inv_dec
                }
            } else if base < total {
                let rem = total - base;
                let mut sum = 0.0_f32;
                for &s in &mono_samples[base..total] {
                    sum += s;
                }
                sum / rem as f32
            } else {
                0.0
            };
            self.input_buf[i] = val * self.window[i];
        }

        let _ = self.fft.process_with_scratch(
            &mut self.input_buf,
            &mut self.spectrum_buf,
            &mut self.scratch_buf,
        );

        let scale = 2.0 / self.fft_size as f64;
        let (sub_lo, sub_hi) = self.sub_bins;
        let (mid_lo, mid_hi) = self.mid_bins;
        let (high_lo, high_hi) = self.high_bins;
        let (ks_lo, ks_hi) = self.ks_bins;

        let mut sub_sum = 0.0_f64;
        let mut mid_sum = 0.0_f64;
        let mut high_sum = 0.0_f64;
        let mut flux_sum = 0.0_f64;

        for k in 1..self.half_n {
            let c = self.spectrum_buf[k];
            let mag = (c.re as f64).hypot(c.im as f64) * scale;
            let diff = mag - self.prev_mag[k];
            if diff > 0.0 {
                if k >= ks_lo && k < ks_hi {
                    flux_sum += diff * 2.5;
                } else {
                    flux_sum += diff;
                }
            }
            self.prev_mag[k] = mag;

            if k >= sub_lo && k < sub_hi {
                sub_sum += mag * mag;
            } else if k >= mid_lo && k < mid_hi {
                mid_sum += mag * mag;
            } else if k >= high_lo && k < high_hi {
                high_sum += mag * mag;
            }
        }

        let sub_rms = (sub_sum / (sub_hi.saturating_sub(sub_lo)).max(1) as f64).sqrt();
        let mid_rms = (mid_sum / (mid_hi.saturating_sub(mid_lo)).max(1) as f64).sqrt();
        let high_rms = (high_sum / (high_hi.saturating_sub(high_lo)).max(1) as f64).sqrt();
        let raw_flux = flux_sum / (mid_hi.saturating_sub(sub_lo)).max(1) as f64;

        let (t_sub, t_mid, t_high, t_flux) =
            if sub_rms < 1e-4 && mid_rms < 1e-4 && high_rms < 1e-4 {
                self.sub_peak = (self.sub_peak * PEAK_DECAY).max(SUB_FLOOR);
                self.mid_peak = (self.mid_peak * PEAK_DECAY).max(MID_FLOOR);
                self.high_peak = (self.high_peak * PEAK_DECAY).max(HIGH_FLOOR);
                self.flux_peak = (self.flux_peak * PEAK_DECAY).max(FLUX_FLOOR);
                (0.0, 0.0, 0.0, 0.0)
            } else {
                let (ns, ps) = Self::normalize_band(sub_rms, self.sub_peak, SUB_FLOOR);
                self.sub_peak = ps;
                let mid_floor = MID_FLOOR.max(sub_rms * 0.25);
                let (nm, pm) = Self::normalize_band(mid_rms, self.mid_peak, mid_floor);
                self.mid_peak = pm;
                let (nh, ph) = Self::normalize_band(high_rms, self.high_peak, HIGH_FLOOR);
                self.high_peak = ph;
                let (nf, pf) = Self::normalize_band(raw_flux, self.flux_peak, FLUX_FLOOR);
                self.flux_peak = pf;
                (ns, nm, nh, nf)
            };

        self.sub = Self::smooth(self.sub, t_sub, ATTACK, RELEASE);
        self.mid = Self::smooth(self.mid, t_mid, ATTACK, RELEASE);
        self.high = Self::smooth(self.high, t_high, ATTACK, RELEASE);
        self.flux = Self::smooth(self.flux, t_flux, FLUX_ATTACK, FLUX_RELEASE);

        AudioFrame {
            sub: Self::round3(self.sub),
            mid: Self::round3(self.mid),
            high: Self::round3(self.high),
            flux: Self::round3(self.flux),
            active: true,
        }
    }
}

pub struct SilenceGate {
    threshold: f64,
    gate_s: f64,
    silent_since: Option<f64>,
    gated: bool,
}

impl SilenceGate {
    pub fn new(threshold: f64, gate_s: f64) -> Self {
        Self {
            threshold,
            gate_s,
            silent_since: None,
            gated: false,
        }
    }

    pub fn filter(&mut self, frame: AudioFrame, now_s: f64) -> Option<AudioFrame> {
        let energy = frame.sub.max(frame.mid).max(frame.high).max(frame.flux);
        if energy >= self.threshold {
            self.silent_since = None;
            self.gated = false;
            return Some(frame);
        }
        match self.silent_since {
            None => {
                self.silent_since = Some(now_s);
                if self.gated {
                    None
                } else {
                    Some(frame)
                }
            }
            Some(since) if (now_s - since) >= self.gate_s => {
                if !self.gated {
                    self.gated = true;
                    Some(AudioFrame::inactive())
                } else {
                    None
                }
            }
            Some(_) => Some(frame),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SampleEncoding {
    Float32,
    Pcm16,
    Unsupported,
}

unsafe fn detect_format(wf: *const WAVEFORMATEX) -> (SampleEncoding, usize, f64) {
    let tag = (*wf).wFormatTag;
    let channels = ((*wf).nChannels as usize).max(1);
    let sample_rate = (*wf).nSamplesPerSec as f64;
    let bits = (*wf).wBitsPerSample;

    let enc = if tag == WAVE_FORMAT_IEEE_FLOAT && bits == 32 {
        SampleEncoding::Float32
    } else if tag == WAVE_FORMAT_PCM && bits == 16 {
        SampleEncoding::Pcm16
    } else if tag == WAVE_FORMAT_EXTENSIBLE {
        let ext = wf as *const WAVEFORMATEXTENSIBLE;
        let sub = std::ptr::addr_of!((*ext).SubFormat).read_unaligned();
        if sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && bits == 32 {
            SampleEncoding::Float32
        } else if sub == KSDATAFORMAT_SUBTYPE_PCM && bits == 16 {
            SampleEncoding::Pcm16
        } else {
            SampleEncoding::Unsupported
        }
    } else {
        SampleEncoding::Unsupported
    };
    (enc, channels, sample_rate)
}

#[allow(clippy::too_many_arguments)]
fn downmix_packet_to_mono(
    data: *const u8,
    frames: usize,
    channels: usize,
    encoding: SampleEncoding,
    silent: bool,
    out: &mut Vec<f32>,
) {
    if silent || data.is_null() {
        out.resize(out.len() + frames, 0.0);
        return;
    }
    let inv_ch = 1.0 / channels.max(1) as f32;
    match encoding {
        SampleEncoding::Float32 => {
            let total = frames * channels;
            let slice = unsafe { std::slice::from_raw_parts(data as *const f32, total) };
            for f in 0..frames {
                let base = f * channels;
                let mut sum = 0.0_f32;
                for c in 0..channels {
                    sum += slice[base + c];
                }
                out.push(sum * inv_ch);
            }
        }
        SampleEncoding::Pcm16 => {
            let total = frames * channels;
            let slice = unsafe { std::slice::from_raw_parts(data as *const i16, total) };
            let scale = inv_ch / 32768.0_f32;
            for f in 0..frames {
                let base = f * channels;
                let mut sum = 0.0_f32;
                for c in 0..channels {
                    sum += slice[base + c] as f32;
                }
                out.push(sum * scale);
            }
        }
        SampleEncoding::Unsupported => {
            out.resize(out.len() + frames, 0.0);
        }
    }
}

fn push_drop_oldest(tx: &Sender<AudioFrame>, rx: &Receiver<AudioFrame>, frame: AudioFrame) {
    if tx.try_send(frame).is_err() {
        let _ = rx.try_recv();
        let _ = tx.try_send(frame);
    }
}

pub struct AudioReactiveController {
    enabled: Arc<AtomicBool>,
    playing: Arc<AtomicBool>,
    hidden: Arc<AtomicBool>,
    shutdown: Arc<AtomicBool>,
    wake: Arc<(Mutex<u64>, Condvar)>,
    status: Arc<Mutex<String>>,
    frame_rx: Receiver<AudioFrame>,
    frame_tx: Sender<AudioFrame>,
    thread: Option<JoinHandle<()>>,
}

impl AudioReactiveController {
    pub fn new() -> Self {
        let (frame_tx, frame_rx) = bounded::<AudioFrame>(4);
        Self {
            enabled: Arc::new(AtomicBool::new(false)),
            playing: Arc::new(AtomicBool::new(false)),
            hidden: Arc::new(AtomicBool::new(false)),
            shutdown: Arc::new(AtomicBool::new(false)),
            wake: Arc::new((Mutex::new(0), Condvar::new())),
            status: Arc::new(Mutex::new("off".to_string())),
            frame_rx,
            frame_tx,
            thread: None,
        }
    }

    fn notify_worker(&self) {
        if let Ok(mut seq) = self.wake.0.lock() {
            *seq = seq.wrapping_add(1);
            self.wake.1.notify_all();
        }
    }

    pub fn status(&self) -> String {
        self.status
            .lock()
            .map(|s| s.clone())
            .unwrap_or_else(|_| "off".to_string())
    }

    pub fn try_pop_frame(&self) -> Option<AudioFrame> {
        let mut latest = None;
        while let Ok(f) = self.frame_rx.try_recv() {
            latest = Some(f);
        }
        latest
    }

    pub fn set_playing(&self, playing: bool) {
        self.playing.store(playing, Ordering::Relaxed);
        if !playing && self.enabled.load(Ordering::Relaxed) {
            push_drop_oldest(&self.frame_tx, &self.frame_rx, AudioFrame::inactive());
        }
        self.notify_worker();
    }

    pub fn set_hidden(&self, hidden: bool) {
        self.hidden.store(hidden, Ordering::Relaxed);
        if hidden && self.enabled.load(Ordering::Relaxed) {
            push_drop_oldest(&self.frame_tx, &self.frame_rx, AudioFrame::inactive());
        }
        self.notify_worker();
    }

    pub fn set_enabled<F>(&mut self, enabled: bool, on_notify: F) -> String
    where
        F: Fn() + Send + 'static,
    {
        self.enabled.store(enabled, Ordering::SeqCst);
        self.notify_worker();
        if !enabled {
            push_drop_oldest(&self.frame_tx, &self.frame_rx, AudioFrame::inactive());
            on_notify();
            if let Ok(mut s) = self.status.lock() {
                *s = "off".to_string();
            }
            return "off".to_string();
        }
        if self.thread.is_none() {
            let enabled_f = self.enabled.clone();
            let playing_f = self.playing.clone();
            let hidden_f = self.hidden.clone();
            let shutdown_f = self.shutdown.clone();
            let wake_f = self.wake.clone();
            let status_f = self.status.clone();
            let tx = self.frame_tx.clone();
            let rx = self.frame_rx.clone();

            self.thread = thread::Builder::new()
                .name("paprika-wasapi-loopback".to_string())
                .spawn(move || {
                    run_loopback_thread(
                        enabled_f, playing_f, hidden_f, shutdown_f, wake_f, status_f, tx, rx,
                        on_notify,
                    );
                })
                .ok();
        }
        let st = if self.playing.load(Ordering::Relaxed) && !self.hidden.load(Ordering::Relaxed) {
            "starting"
        } else {
            "paused"
        };
        if let Ok(mut s) = self.status.lock() {
            *s = st.to_string();
        }
        st.to_string()
    }

    pub fn shutdown(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        self.enabled.store(false, Ordering::SeqCst);
        self.notify_worker();
        if let Some(h) = self.thread.take() {
            let _ = h.join();
        }
    }
}

impl Drop for AudioReactiveController {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[allow(clippy::too_many_arguments)]
fn run_loopback_thread<F>(
    enabled: Arc<AtomicBool>,
    playing: Arc<AtomicBool>,
    hidden: Arc<AtomicBool>,
    shutdown: Arc<AtomicBool>,
    wake: Arc<(Mutex<u64>, Condvar)>,
    status: Arc<Mutex<String>>,
    tx: Sender<AudioFrame>,
    rx: Receiver<AudioFrame>,
    on_notify: F,
) where
    F: Fn() + Send + 'static,
{
    let com_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let should_uninit = com_hr.is_ok();
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    }

    let set_status = |val: &str| {
        if let Ok(mut s) = status.lock() {
            *s = val.to_string();
        }
    };

    let should_capture = || {
        !shutdown.load(Ordering::Relaxed)
            && enabled.load(Ordering::Relaxed)
            && playing.load(Ordering::Relaxed)
            && !hidden.load(Ordering::Relaxed)
    };

    let mut mono_ring: Vec<f32> = Vec::with_capacity(DEFAULT_FFT_SIZE * DEFAULT_DECIMATE * 4);
    let start_instant = Instant::now();

    while !shutdown.load(Ordering::Relaxed) {
        if !should_capture() {
            if enabled.load(Ordering::Relaxed) {
                set_status("paused");
            } else {
                set_status("off");
            }
            if let Ok(mut seq) = wake.0.lock() {
                while !should_capture() && !shutdown.load(Ordering::Relaxed) {
                    seq = match wake.1.wait(seq) {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                }
            }
            continue;
        }

        let res = run_capture_session(
            &should_capture,
            &set_status,
            &tx,
            &rx,
            &on_notify,
            &mut mono_ring,
            start_instant,
        );
        if res == SessionExit::DeviceInvalidated {
            set_status("retrying");
        }
        if should_capture() {
            thread::sleep(DEVICE_RETRY_BACKOFF);
        }
    }

    if should_uninit {
        unsafe { CoUninitialize() };
    }
}

#[derive(PartialEq, Eq)]
enum SessionExit {
    Stopped,
    DeviceInvalidated,
    Error,
}

#[allow(clippy::too_many_arguments)]
fn run_capture_session<F, S>(
    should_capture: &dyn Fn() -> bool,
    set_status: &S,
    tx: &Sender<AudioFrame>,
    rx: &Receiver<AudioFrame>,
    on_notify: &F,
    mono_ring: &mut Vec<f32>,
    start_instant: Instant,
) -> SessionExit
where
    F: Fn(),
    S: Fn(&str),
{
    unsafe {
        let Ok(enumerator): windows::core::Result<IMMDeviceEnumerator> =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
        else {
            set_status("no-device");
            return SessionExit::Error;
        };
        let Ok(device) = enumerator.GetDefaultAudioEndpoint(eRender, eConsole) else {
            set_status("no-device");
            return SessionExit::Error;
        };
        let Ok(audio_client) = device.Activate::<IAudioClient>(CLSCTX_ALL, None) else {
            set_status("no-device");
            return SessionExit::Error;
        };
        let Ok(mix_fmt) = audio_client.GetMixFormat() else {
            return SessionExit::Error;
        };
        let (encoding, channels, sample_rate) = detect_format(mix_fmt);
        let init_res = audio_client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK,
            1_000_000, // 100ms buffer in 100ns units
            0,
            mix_fmt,
            None,
        );
        CoTaskMemFree(Some(mix_fmt as *const core::ffi::c_void));
        if init_res.is_err() || encoding == SampleEncoding::Unsupported || sample_rate <= 0.0 {
            set_status("unsupported-format");
            return SessionExit::Error;
        }
        let Ok(capture_client) = audio_client.GetService::<IAudioCaptureClient>() else {
            return SessionExit::Error;
        };
        if audio_client.Start().is_err() {
            return SessionExit::Error;
        }

        let needed_samples = DEFAULT_FFT_SIZE * DEFAULT_DECIMATE;
        let mut analyzer = AudioAnalyzer::new(sample_rate, DEFAULT_FFT_SIZE, DEFAULT_DECIMATE);
        let mut gate = SilenceGate::new(SILENCE_THRESHOLD, SILENCE_GATE_S);
        let mut last_push = Instant::now() - PUSH_INTERVAL;
        mono_ring.clear();
        set_status("active");

        let mut exit = SessionExit::Stopped;
        while should_capture() {
            let packet_len = match capture_client.GetNextPacketSize() {
                Ok(n) => n,
                Err(e) if e.code() == AUDCLNT_E_DEVICE_INVALIDATED => {
                    exit = SessionExit::DeviceInvalidated;
                    break;
                }
                Err(_) => {
                    exit = SessionExit::Error;
                    break;
                }
            };
            if packet_len == 0 {
                thread::sleep(Duration::from_millis(8));
                continue;
            }

            let mut data_ptr: *mut u8 = std::ptr::null_mut();
            let mut frames_avail: u32 = 0;
            let mut flags: u32 = 0;
            match capture_client.GetBuffer(
                &mut data_ptr,
                &mut frames_avail,
                &mut flags,
                None,
                None,
            ) {
                Ok(()) => {
                    let silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0;
                    downmix_packet_to_mono(
                        data_ptr,
                        frames_avail as usize,
                        channels,
                        encoding,
                        silent,
                        mono_ring,
                    );
                    let _ = capture_client.ReleaseBuffer(frames_avail);
                }
                Err(e) if e.code() == AUDCLNT_E_DEVICE_INVALIDATED => {
                    exit = SessionExit::DeviceInvalidated;
                    break;
                }
                Err(_) => {
                    exit = SessionExit::Error;
                    break;
                }
            }

            while mono_ring.len() >= needed_samples {
                let frame = analyzer.process(&mono_ring[..needed_samples]);
                mono_ring.drain(..needed_samples);
                if last_push.elapsed() >= PUSH_INTERVAL {
                    last_push = Instant::now();
                    let now_s = start_instant.elapsed().as_secs_f64();
                    if let Some(gated) = gate.filter(frame, now_s) {
                        push_drop_oldest(tx, rx, gated);
                        on_notify();
                    }
                }
            }
        }

        let _ = audio_client.Stop();
        exit
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine_buf(sr: f64, freq: f64, amp: f32, len: usize) -> Vec<f32> {
        (0..len)
            .map(|i| amp * ((2.0 * std::f64::consts::PI * freq * i as f64) / sr).sin() as f32)
            .collect()
    }

    #[test]
    fn kick_bass_flux_beats_high_freq_and_triggers_above_floor() {
        let sr = 48_000.0;
        let len = DEFAULT_FFT_SIZE * DEFAULT_DECIMATE;

        let mut bass_a = AudioAnalyzer::new(sr, DEFAULT_FFT_SIZE, DEFAULT_DECIMATE);
        let mut high_a = AudioAnalyzer::new(sr, DEFAULT_FFT_SIZE, DEFAULT_DECIMATE);

        let bass_frame = bass_a.process(&sine_buf(sr, 80.0, 0.25, len));
        let high_frame = high_a.process(&sine_buf(sr, 4000.0, 0.25, len));

        assert!(bass_frame.sub > 0.5, "expected strong sub on 80Hz kick, got {}", bass_frame.sub);
        assert!(bass_frame.flux > 0.2, "expected kick flux trigger, got {}", bass_frame.flux);
        assert!(
            bass_frame.flux > high_frame.flux,
            "expected 2.5x weighted bass flux ({}) > high flux ({})",
            bass_frame.flux,
            high_frame.flux
        );
    }

    #[test]
    fn silence_stays_zero_and_gate_emits_single_inactive() {
        let mut analyzer = AudioAnalyzer::new(48_000.0, DEFAULT_FFT_SIZE, DEFAULT_DECIMATE);
        let silence = vec![0.0_f32; DEFAULT_FFT_SIZE * DEFAULT_DECIMATE];
        let frame = analyzer.process(&silence);
        assert_eq!(frame.sub, 0.0);
        assert_eq!(frame.mid, 0.0);
        assert_eq!(frame.high, 0.0);
        assert_eq!(frame.flux, 0.0);

        let mut gate = SilenceGate::new(SILENCE_THRESHOLD, SILENCE_GATE_S);
        assert!(gate.filter(frame, 0.0).is_some());
        let transition = gate.filter(frame, 0.6).expect("single inactive frame");
        assert!(!transition.active);
        assert!(gate.filter(frame, 1.0).is_none());
    }

    #[test]
    fn clipping_buffer_clamps_finitely_without_panic() {
        let mut analyzer = AudioAnalyzer::new(48_000.0, DEFAULT_FFT_SIZE, DEFAULT_DECIMATE);
        let clipped: Vec<f32> = (0..(DEFAULT_FFT_SIZE * DEFAULT_DECIMATE))
            .map(|i| if i % 2 == 0 { 1.0 } else { -1.0 })
            .collect();
        let f = analyzer.process(&clipped);
        for v in [f.sub, f.mid, f.high, f.flux] {
            assert!(v.is_finite() && (0.0..=1.0).contains(&v), "out of bounds: {v}");
        }
    }
}
