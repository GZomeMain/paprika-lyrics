"""
Opt-in Windows WASAPI loopback audio-reactivity engine.

Strict zero-capture default:
  - Neither `pyaudiowpatch` nor any WASAPI stream is imported/opened unless
    the user explicitly enables `audio-reactive` mode in Settings -> Visuals.
  - Suspends capture immediately when playback pauses or `document.hidden` is
    true so idle CPU stays at ~0%.

DSP design (zero numpy dependency):
  - 2x-decimated mono input (e.g. 1024 samples -> 512 samples) at ~24 kHz eff.
  - Precomputed Hann window, bit-reversal table, and radix-2 Cooley-Tukey FFT
    twiddle factors created once in `SpectrumAnalyzer.__init__`.
  - Computes smoothed normalized sub-bass (20-120 Hz), mid (120-2000 Hz),
    high (2000-12000 Hz) energies and positive spectral flux onset impulse.
  - Silence gate: after ~0.5 s of near-zero energy, emits one `{active: False}`
    frame and suppresses further IPC pushes until audio returns.
"""

from __future__ import annotations

import array
import ctypes
import math
import sys
import threading
import time
from typing import Callable

from config import debug_log

DEFAULT_FFT_SIZE = 512
DEFAULT_DECIMATE = 2
PUSH_INTERVAL_S = 1.0 / 30.0
SILENCE_THRESHOLD = 0.015
SILENCE_GATE_SECONDS = 0.5
DEVICE_RETRY_BACKOFF_S = 2.0


def _lower_current_thread_priority() -> None:
    """Best-effort BELOW_NORMAL priority for the capture thread on Windows."""
    if sys.platform != "win32":
        return
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.GetCurrentThread()
        # THREAD_PRIORITY_BELOW_NORMAL = -1
        kernel32.SetThreadPriority(handle, -1)
    except Exception:
        pass


class SpectrumAnalyzer:
    """
    Lightweight pure-Python spectrum analyzer using a precomputed Hann window
    and radix-2 Cooley-Tukey FFT with precomputed twiddle factors.
    """

    def __init__(
        self,
        sample_rate: float = 48000.0,
        fft_size: int = DEFAULT_FFT_SIZE,
        decimate: int = DEFAULT_DECIMATE,
        attack: float = 0.55,
        release: float = 0.16,
        flux_attack: float = 0.72,
        flux_release: float = 0.22,
    ):
        if fft_size < 16 or (fft_size & (fft_size - 1)) != 0:
            raise ValueError("fft_size must be a power of 2 >= 16")
        if decimate < 1:
            raise ValueError("decimate must be >= 1")

        self.sample_rate = float(sample_rate)
        self.fft_size = int(fft_size)
        self.decimate = int(decimate)
        self.effective_sr = self.sample_rate / self.decimate
        self.half_n = self.fft_size // 2
        self.attack = float(attack)
        self.release = float(release)
        self.flux_attack = float(flux_attack)
        self.flux_release = float(flux_release)

        # Precompute Hann window once.
        denom = max(1, self.fft_size - 1)
        self._window = [
            0.5 * (1.0 - math.cos((2.0 * math.pi * i) / denom))
            for i in range(self.fft_size)
        ]

        # Precompute bit-reversal indices once.
        bits = int(math.log2(self.fft_size))
        self._bit_rev = [0] * self.fft_size
        for i in range(self.fft_size):
            rev = 0
            x = i
            for _ in range(bits):
                rev = (rev << 1) | (x & 1)
                x >>= 1
            self._bit_rev[i] = rev

        # Precompute radix-2 butterfly twiddle tables once per stage.
        self._stages: list[tuple[int, int, list[float], list[float]]] = []
        size = 2
        while size <= self.fft_size:
            half = size >> 1
            step = -2.0 * math.pi / size
            cos_tbl = [math.cos(step * j) for j in range(half)]
            sin_tbl = [math.sin(step * j) for j in range(half)]
            self._stages.append((size, half, cos_tbl, sin_tbl))
            size <<= 1

        # Precompute frequency-band bin ranges once.
        self._sub_bins = self._band_range(20.0, 120.0)
        self._mid_bins = self._band_range(120.0, 2000.0)
        self._high_bins = self._band_range(2000.0, 12000.0)
        self._kick_snare_lo, self._kick_snare_hi = self._band_range(20.0, 500.0)

        # Working buffers (reused across frames).
        self._re = [0.0] * self.fft_size
        self._im = [0.0] * self.fft_size
        self._prev_mag = [0.0] * self.half_n

        # Smoothed outputs and adaptive peak trackers (tuned for Hann-windowed 2/N FFT).
        self.sub = 0.0
        self.mid = 0.0
        self.high = 0.0
        self.flux = 0.0
        self._sub_peak = 0.015
        self._mid_peak = 0.010
        self._high_peak = 0.006
        self._flux_peak = 0.008

    def _band_range(self, lo_hz: float, hi_hz: float) -> tuple[int, int]:
        nyquist = self.effective_sr * 0.5
        hi_hz = min(hi_hz, nyquist)
        bin_hz = self.effective_sr / self.fft_size
        lo = max(1, int(lo_hz / bin_hz))
        hi = min(self.half_n, max(lo + 1, int(math.ceil(hi_hz / bin_hz))))
        return lo, hi

    def reset(self) -> None:
        self.sub = 0.0
        self.mid = 0.0
        self.high = 0.0
        self.flux = 0.0
        self._prev_mag = [0.0] * self.half_n
        self._sub_peak = 0.015
        self._mid_peak = 0.010
        self._high_peak = 0.006
        self._flux_peak = 0.008

    def _decimate_mono(self, samples: list[float] | tuple[float, ...]) -> None:
        re = self._re
        im = self._im
        window = self._window
        bit_rev = self._bit_rev
        dec = self.decimate
        total = len(samples)
        inv_dec = 1.0 / dec

        for i in range(self.fft_size):
            base = i * dec
            if base + dec <= total:
                if dec == 2:
                    val = (samples[base] + samples[base + 1]) * 0.5
                elif dec == 1:
                    val = samples[base]
                else:
                    val = sum(samples[base:base + dec]) * inv_dec
            elif base < total:
                val = sum(samples[base:total]) / (total - base)
            else:
                val = 0.0
            dst = bit_rev[i]
            re[dst] = val * window[i]
            im[dst] = 0.0

    def _fft_inplace(self) -> None:
        re = self._re
        im = self._im
        n = self.fft_size
        for size, half, cos_tbl, sin_tbl in self._stages:
            for start in range(0, n, size):
                for j in range(half):
                    even = start + j
                    odd = even + half
                    wr = cos_tbl[j]
                    wi = sin_tbl[j]
                    or_ = re[odd]
                    oi = im[odd]
                    tr = wr * or_ - wi * oi
                    ti = wr * oi + wi * or_
                    re[odd] = re[even] - tr
                    im[odd] = im[even] - ti
                    re[even] += tr
                    im[even] += ti

    @staticmethod
    def _smooth(prev: float, target: float, attack: float, release: float) -> float:
        alpha = attack if target > prev else release
        return prev + (target - prev) * alpha

    @staticmethod
    def _normalize_band(raw: float, peak: float, floor: float) -> tuple[float, float]:
        if raw > peak:
            new_peak = raw
        else:
            new_peak = max(floor, peak * 0.996)
        norm = raw / new_peak if new_peak > 1e-6 else 0.0
        return max(0.0, min(1.0, norm)), new_peak

    def process(self, mono_samples: list[float] | tuple[float, ...]) -> dict[str, float | bool]:
        """
        Processes a mono float buffer (values in [-1.0, 1.0]) and returns
        smoothed normalized `{sub, mid, high, flux, active}` metrics.
        """
        self._decimate_mono(mono_samples)
        self._fft_inplace()

        re = self._re
        im = self._im
        prev_mag = self._prev_mag
        scale = 2.0 / self.fft_size

        sub_lo, sub_hi = self._sub_bins
        mid_lo, mid_hi = self._mid_bins
        high_lo, high_hi = self._high_bins

        sub_sum = 0.0
        mid_sum = 0.0
        high_sum = 0.0
        flux_sum = 0.0

        ks_lo = self._kick_snare_lo
        ks_hi = self._kick_snare_hi
        for k in range(1, self.half_n):
            mag = math.hypot(re[k], im[k]) * scale
            diff = mag - prev_mag[k]
            if diff > 0.0:
                if ks_lo <= k < ks_hi:
                    flux_sum += diff * 2.5
                else:
                    flux_sum += diff
            prev_mag[k] = mag

            if sub_lo <= k < sub_hi:
                sub_sum += mag * mag
            elif mid_lo <= k < mid_hi:
                mid_sum += mag * mag
            elif high_lo <= k < high_hi:
                high_sum += mag * mag

        sub_rms = math.sqrt(sub_sum / max(1, sub_hi - sub_lo))
        mid_rms = math.sqrt(mid_sum / max(1, mid_hi - mid_lo))
        high_rms = math.sqrt(high_sum / max(1, high_hi - high_lo))
        raw_flux = flux_sum / max(1, mid_hi - sub_lo)

        # Near-zero floor prevents silent noise from normalizing up to 1.0.
        if sub_rms < 1e-4 and mid_rms < 1e-4 and high_rms < 1e-4:
            target_sub = target_mid = target_high = target_flux = 0.0
            self._sub_peak = max(0.015, self._sub_peak * 0.996)
            self._mid_peak = max(0.010, self._mid_peak * 0.996)
            self._high_peak = max(0.006, self._high_peak * 0.996)
            self._flux_peak = max(0.008, self._flux_peak * 0.996)
        else:
            target_sub, self._sub_peak = self._normalize_band(sub_rms, self._sub_peak, 0.015)
            # Prevent Hann-window sub-bass skirt leakage from saturating the mid meter
            mid_floor = max(0.010, sub_rms * 0.25)
            target_mid, self._mid_peak = self._normalize_band(mid_rms, self._mid_peak, mid_floor)
            target_high, self._high_peak = self._normalize_band(high_rms, self._high_peak, 0.006)
            target_flux, self._flux_peak = self._normalize_band(raw_flux, self._flux_peak, 0.008)

        self.sub = self._smooth(self.sub, target_sub, self.attack, self.release)
        self.mid = self._smooth(self.mid, target_mid, self.attack, self.release)
        self.high = self._smooth(self.high, target_high, self.attack, self.release)
        self.flux = self._smooth(self.flux, target_flux, self.flux_attack, self.flux_release)

        return {
            "sub": round(self.sub, 3),
            "mid": round(self.mid, 3),
            "high": round(self.high, 3),
            "flux": round(self.flux, 3),
            "active": True,
        }


def pcm_bytes_to_mono(raw_bytes: bytes, channels: int, sample_width: int = 2) -> list[float]:
    """Converts interleaved PCM int16 or float32 bytes to mono floats in [-1, 1]."""
    if not raw_bytes or channels <= 0:
        return []
    if sample_width == 2:
        arr = array.array("h")
        arr.frombytes(raw_bytes)
        if channels == 1:
            return [s / 32768.0 for s in arr]
        out: list[float] = []
        inv = 1.0 / (32768.0 * channels)
        for i in range(0, len(arr) - channels + 1, channels):
            total = 0
            for c in range(channels):
                total += arr[i + c]
            out.append(total * inv)
        return out
    if sample_width == 4:
        arr_f = array.array("f")
        arr_f.frombytes(raw_bytes)
        if channels == 1:
            return list(arr_f)
        out = []
        inv_ch = 1.0 / channels
        for i in range(0, len(arr_f) - channels + 1, channels):
            total_f = 0.0
            for c in range(channels):
                total_f += arr_f[i + c]
            out.append(total_f * inv_ch)
        return out
    return []


class SilenceGate:
    """
    Suppresses IPC pushes after `gate_seconds` of near-zero energy.
    Emits exactly one `{active: False}` frame when transitioning into silence.
    """

    def __init__(
        self,
        threshold: float = SILENCE_THRESHOLD,
        gate_seconds: float = SILENCE_GATE_SECONDS,
    ):
        self.threshold = float(threshold)
        self.gate_seconds = float(gate_seconds)
        self._silent_since: float | None = None
        self._gated = False

    def reset(self) -> None:
        self._silent_since = None
        self._gated = False

    def filter(self, frame: dict[str, float | bool], now: float) -> dict[str, float | bool] | None:
        energy = max(
            float(frame.get("sub", 0.0)),
            float(frame.get("mid", 0.0)),
            float(frame.get("high", 0.0)),
            float(frame.get("flux", 0.0)),
        )
        if energy >= self.threshold:
            self._silent_since = None
            self._gated = False
            return frame

        if self._silent_since is None:
            self._silent_since = now
            return frame if not self._gated else None

        if (now - self._silent_since) >= self.gate_seconds:
            if not self._gated:
                self._gated = True
                return {"sub": 0.0, "mid": 0.0, "high": 0.0, "flux": 0.0, "active": False}
            return None

        return frame


class AudioReactiveEngine:
    """
    Opt-in WASAPI loopback capture thread.
    Never imports `pyaudiowpatch` or opens any audio device until `set_enabled(True)`.
    """

    def __init__(
        self,
        on_frame: Callable[[dict[str, float | bool]], None],
        on_status: Callable[[str], None] | None = None,
    ):
        self._on_frame = on_frame
        self._on_status = on_status
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._shutdown = threading.Event()
        self._enabled = False
        self._playing = False
        self._hidden = False
        self._status = "off"
        self._thread: threading.Thread | None = None
        self._gate = SilenceGate()

    @property
    def status(self) -> str:
        with self._lock:
            return self._status

    def _set_status(self, new_status: str) -> None:
        notify = False
        with self._lock:
            if self._status != new_status:
                self._status = new_status
                notify = True
        if notify and self._on_status is not None:
            try:
                self._on_status(new_status)
            except Exception:
                pass

    def _should_capture(self) -> bool:
        with self._lock:
            return self._enabled and self._playing and not self._hidden and not self._shutdown.is_set()

    def set_enabled(self, enabled: bool) -> str:
        enabled = bool(enabled)
        with self._lock:
            if self._enabled == enabled:
                return self._status
            self._enabled = enabled
        if enabled:
            self._ensure_thread()
            self._set_status("starting" if self._playing and not self._hidden else "paused")
        else:
            self._gate.reset()
            self._emit_inactive()
            self._set_status("off")
        self._wake.set()
        return self.status

    def set_playing(self, playing: bool) -> None:
        playing = bool(playing)
        with self._lock:
            if self._playing == playing:
                return
            self._playing = playing
        if not playing and self._enabled:
            self._gate.reset()
            self._emit_inactive()
        self._wake.set()

    def set_hidden(self, hidden: bool) -> None:
        hidden = bool(hidden)
        with self._lock:
            if self._hidden == hidden:
                return
            self._hidden = hidden
        if hidden and self._enabled:
            self._gate.reset()
            self._emit_inactive()
        self._wake.set()

    def stop(self) -> None:
        self._shutdown.set()
        self._wake.set()
        t = self._thread
        if t is not None and t.is_alive():
            t.join(timeout=1.5)
        self._thread = None

    def _emit_inactive(self) -> None:
        try:
            self._on_frame({"sub": 0.0, "mid": 0.0, "high": 0.0, "flux": 0.0, "active": False})
        except Exception:
            pass

    def _ensure_thread(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._thread = threading.Thread(
                target=self._run,
                name="paprika-wasapi-loopback",
                daemon=True,
            )
            self._thread.start()

    def _find_loopback_device(self, pa_mod, p):
        """Returns the default Windows WASAPI loopback device dict, or None."""
        try:
            wasapi_info = p.get_host_api_info_by_type(pa_mod.paWASAPI)
        except Exception:
            return None
        default_out = p.get_device_info_by_index(wasapi_info["defaultOutputDevice"])
        if default_out.get("isLoopbackDevice"):
            return default_out
        for loopback in p.get_loopback_device_info_generator():
            if default_out["name"] in loopback["name"]:
                return loopback
        # Fallback to first available loopback device if exact name match fails.
        for loopback in p.get_loopback_device_info_generator():
            return loopback
        return None

    def _run(self) -> None:
        _lower_current_thread_priority()
        pa_mod = None
        while not self._shutdown.is_set():
            if not self._should_capture():
                if self._enabled:
                    self._set_status("paused")
                self._wake.wait(timeout=0.5)
                self._wake.clear()
                continue

            if pa_mod is None:
                try:
                    import pyaudiowpatch as pa_mod  # type: ignore[import-not-found]
                except Exception as exc:
                    debug_log("WASAPI loopback unavailable (pyaudiowpatch missing):", exc)
                    self._set_status("unavailable")
                    self._wake.wait(timeout=5.0)
                    self._wake.clear()
                    continue

            p = None
            stream = None
            try:
                p = pa_mod.PyAudio()
                dev = self._find_loopback_device(pa_mod, p)
                if dev is None:
                    debug_log("No WASAPI loopback device found.")
                    self._set_status("no-device")
                    self._wake.wait(timeout=DEVICE_RETRY_BACKOFF_S)
                    self._wake.clear()
                    continue

                channels = max(1, int(dev.get("maxInputChannels") or 2))
                sample_rate = int(dev.get("defaultSampleRate") or 48000)
                frames_per_buffer = DEFAULT_FFT_SIZE * DEFAULT_DECIMATE
                analyzer = SpectrumAnalyzer(
                    sample_rate=sample_rate,
                    fft_size=DEFAULT_FFT_SIZE,
                    decimate=DEFAULT_DECIMATE,
                )
                self._gate.reset()

                stream = p.open(
                    format=pa_mod.paInt16,
                    channels=channels,
                    rate=sample_rate,
                    input=True,
                    frames_per_buffer=frames_per_buffer,
                    input_device_index=int(dev["index"]),
                )
                self._set_status("active")
                last_push = 0.0

                while self._should_capture():
                    raw = stream.read(frames_per_buffer, exception_on_overflow=False)
                    mono = pcm_bytes_to_mono(raw, channels=channels, sample_width=2)
                    if not mono:
                        continue
                    frame = analyzer.process(mono)
                    now = time.monotonic()
                    if (now - last_push) < PUSH_INTERVAL_S:
                        continue
                    last_push = now
                    gated = self._gate.filter(frame, now)
                    if gated is not None:
                        self._on_frame(gated)
            except Exception as exc:
                debug_log("WASAPI loopback stream error (will retry/degrade):", exc)
                self._emit_inactive()
                self._set_status("retrying")
                self._wake.wait(timeout=DEVICE_RETRY_BACKOFF_S)
                self._wake.clear()
            finally:
                if stream is not None:
                    try:
                        stream.stop_stream()
                    except Exception:
                        pass
                    try:
                        stream.close()
                    except Exception:
                        pass
                if p is not None:
                    try:
                        p.terminate()
                    except Exception:
                        pass
