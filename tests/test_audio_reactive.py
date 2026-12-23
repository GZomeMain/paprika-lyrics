import math
import struct
import unittest

from core.audio_reactive import (
    SilenceGate,
    SpectrumAnalyzer,
    pcm_bytes_to_mono,
)


def _sine_buffer(freq_hz: float, sample_rate: float = 48000.0, n_samples: int = 1024, amp: float = 0.8) -> list[float]:
    return [
        amp * math.sin(2.0 * math.pi * freq_hz * i / sample_rate)
        for i in range(n_samples)
    ]


class SpectrumAnalyzerTest(unittest.TestCase):
    def test_precomputed_tables_shape(self):
        an = SpectrumAnalyzer(sample_rate=48000.0, fft_size=512, decimate=2)
        self.assertEqual(len(an._window), 512)
        self.assertEqual(len(an._bit_rev), 512)
        self.assertEqual(len(an._stages), 9)  # log2(512)

    def test_band_separation_with_synthetic_sines(self):
        sub_an = SpectrumAnalyzer(sample_rate=48000.0, fft_size=512, decimate=2)
        sub_buf = _sine_buffer(70.0)
        for _ in range(5):
            sub_frame = sub_an.process(sub_buf)
        self.assertGreater(sub_frame["sub"], sub_frame["high"])
        self.assertGreater(sub_frame["sub"], sub_frame["mid"])

        mid_an = SpectrumAnalyzer(sample_rate=48000.0, fft_size=512, decimate=2)
        mid_buf = _sine_buffer(700.0)
        for _ in range(5):
            mid_frame = mid_an.process(mid_buf)
        self.assertGreater(mid_frame["mid"], mid_frame["sub"])
        self.assertGreater(mid_frame["mid"], mid_frame["high"])

        high_an = SpectrumAnalyzer(sample_rate=48000.0, fft_size=512, decimate=2)
        high_buf = _sine_buffer(5000.0)
        for _ in range(5):
            high_frame = high_an.process(high_buf)
        self.assertGreater(high_frame["high"], high_frame["sub"])
        self.assertGreater(high_frame["high"], high_frame["mid"])

    def test_impulse_triggers_positive_spectral_flux(self):
        an = SpectrumAnalyzer(sample_rate=48000.0, fft_size=512, decimate=2)
        silence = [0.0] * 1024
        an.process(silence)
        impulse = [0.0] * 1024
        impulse[512] = 1.0
        impulse[513] = 1.0
        frame = an.process(impulse)
        self.assertGreater(frame["flux"], 0.0)
        self.assertLessEqual(frame["flux"], 1.0)
        self.assertTrue(frame["active"])

    def test_silence_returns_zero_energy(self):
        an = SpectrumAnalyzer(sample_rate=48000.0, fft_size=512, decimate=2)
        silence = [0.0] * 1024
        frame = an.process(silence)
        self.assertEqual(frame["sub"], 0.0)
        self.assertEqual(frame["mid"], 0.0)
        self.assertEqual(frame["high"], 0.0)
        self.assertEqual(frame["flux"], 0.0)

    def test_low_amplitude_kick_pulse_and_near_silence_gate(self):
        an = SpectrumAnalyzer(sample_rate=48000.0, fft_size=512, decimate=2)
        # Near-silence (< 1e-4) must stay completely gated at 0.0
        tiny = [5e-5 * math.sin(2.0 * math.pi * 65.0 * i / 48000.0) for i in range(1024)]
        silent_frame = an.process(tiny)
        self.assertEqual(silent_frame["sub"], 0.0)
        self.assertEqual(silent_frame["mid"], 0.0)
        self.assertEqual(silent_frame["high"], 0.0)
        self.assertEqual(silent_frame["flux"], 0.0)

        # Realistic normal-volume kick-like low-frequency pulse (0.08 peak)
        kick = _sine_buffer(70.0, amp=0.08)
        frame = an.process(kick)
        self.assertGreater(frame["sub"], 0.4, f"Expected sub > 0.4 for 0.08 kick, got {frame['sub']}")
        self.assertGreater(frame["flux"], 0.25, f"Expected flux > 0.25 for 0.08 kick, got {frame['flux']}")

    def test_adaptive_peak_floors(self):
        an = SpectrumAnalyzer(sample_rate=48000.0, fft_size=512, decimate=2)
        self.assertAlmostEqual(an._sub_peak, 0.015)
        self.assertAlmostEqual(an._mid_peak, 0.010)
        self.assertAlmostEqual(an._high_peak, 0.006)
        self.assertAlmostEqual(an._flux_peak, 0.008)

        # Peaks decay back to floors after silence, never above old floors
        an.process(_sine_buffer(70.0, amp=0.5))
        an.reset()
        self.assertAlmostEqual(an._sub_peak, 0.015)
        self.assertAlmostEqual(an._mid_peak, 0.010)
        self.assertAlmostEqual(an._high_peak, 0.006)
        self.assertAlmostEqual(an._flux_peak, 0.008)

    def test_kick_snare_flux_weighting_20_to_500_hz(self):
        low_an = SpectrumAnalyzer(sample_rate=48000.0, fft_size=512, decimate=2)
        high_an = SpectrumAnalyzer(sample_rate=48000.0, fft_size=512, decimate=2)
        silence = [0.0] * 1024
        low_an.process(silence)
        high_an.process(silence)

        # Same amplitude onset: 150 Hz (inside 20-500 Hz 2.5x zone) vs 1500 Hz (outside)
        low_frame = low_an.process(_sine_buffer(150.0, amp=0.04))
        high_frame = high_an.process(_sine_buffer(1500.0, amp=0.04))
        self.assertGreater(
            low_frame["flux"],
            high_frame["flux"],
            f"Expected 150 Hz onset flux ({low_frame['flux']}) > 1500 Hz ({high_frame['flux']})",
        )
        # Higher amplitude pushes both above the 0.008 floor so adaptive peaks reflect ~2.5x weight
        low_an.reset()
        high_an.reset()
        low_an.process(_sine_buffer(150.0, amp=0.25))
        high_an.process(_sine_buffer(1500.0, amp=0.25))
        self.assertGreater(low_an._flux_peak, high_an._flux_peak * 1.5)


class SilenceGateTest(unittest.TestCase):
    def test_gates_after_half_second_and_emits_single_inactive(self):
        gate = SilenceGate(threshold=0.015, gate_seconds=0.5)
        quiet = {"sub": 0.0, "mid": 0.0, "high": 0.0, "flux": 0.0, "active": True}
        loud = {"sub": 0.6, "mid": 0.2, "high": 0.1, "flux": 0.4, "active": True}

        self.assertIsNotNone(gate.filter(quiet, now=1.0))
        self.assertIsNotNone(gate.filter(quiet, now=1.3))
        # At +0.5s: emit exactly one {active: False} frame.
        gated_frame = gate.filter(quiet, now=1.5)
        self.assertIsNotNone(gated_frame)
        self.assertFalse(gated_frame["active"])
        # Subsequent silent frames are suppressed.
        self.assertIsNone(gate.filter(quiet, now=1.6))
        self.assertIsNone(gate.filter(quiet, now=2.0))
        # Returning audio resumes immediately.
        resumed = gate.filter(loud, now=2.1)
        self.assertIsNotNone(resumed)
        self.assertTrue(resumed["active"])


class PcmConversionTest(unittest.TestCase):
    def test_int16_stereo_to_mono(self):
        raw = struct.pack("<hhhh", 16384, -16384, 32767, 32767)
        mono = pcm_bytes_to_mono(raw, channels=2, sample_width=2)
        self.assertEqual(len(mono), 2)
        self.assertAlmostEqual(mono[0], 0.0, places=3)
        self.assertGreater(mono[1], 0.99)


if __name__ == "__main__":
    unittest.main()
