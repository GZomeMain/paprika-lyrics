//! Pure 1-to-1 port of `core/timeline.py` (`PositionClock`).
//!
//! Verified against `../tests/fixtures/parity/timeline_cases.json`.

pub const DEADBAND_MS: f64 = 90.0;
pub const DISCONTINUITY_MS: f64 = 1500.0;

pub const MIN_CADENCE_MS: f64 = 200.0;
pub const MAX_CADENCE_MS: f64 = 6000.0;
pub const MIN_GRACE_MS: f64 = 1500.0;
pub const MAX_GRACE_MS: f64 = 12000.0;
pub const GRACE_FACTOR: f64 = 2.0;
pub const GRACE_EXTRA_MS: f64 = 500.0;

pub const SEEK_TOLERANCE_MS: f64 = 1500.0;
pub const SEEK_TIMEOUT_S: f64 = 3.0;

pub const MAX_RESUME_CREDIT_MS: f64 = 600.0;
pub const MAX_SAMPLE_AGE_MS: f64 = 60_000.0;
pub const FRESH_EPSILON_MS: f64 = 1.0;

pub fn clamp_rate(rate: Option<f64>) -> f64 {
    match rate {
        Some(v) if v.is_finite() && (0.05..=4.0).contains(&v) => v,
        _ => 1.0,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Reading {
    pub position_ms: Option<f64>,
    pub discontinuity: bool,
    pub correction_ms: f64,
    pub jump_ms: Option<f64>,
    pub held: bool,
}

impl Reading {
    fn plain(position_ms: Option<f64>) -> Self {
        Self {
            position_ms,
            discontinuity: false,
            correction_ms: 0.0,
            jump_ms: None,
            held: false,
        }
    }

    fn held(position_ms: Option<f64>) -> Self {
        Self {
            position_ms,
            discontinuity: false,
            correction_ms: 0.0,
            jump_ms: None,
            held: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PositionClock {
    pub anchor_ms: Option<f64>,
    pub anchor_at: f64,
    pub playing: bool,
    pub rate: f64,
    pub duration_ms: Option<f64>,
    pub last_raw_ms: Option<f64>,
    pub cadence_ms: Option<f64>,
    pub last_sample_dated: bool,
    pub first_reading: bool,
    pub verified_ms: Option<f64>,
    pub verified_at: Option<f64>,
    pub paused_at: Option<f64>,
    /// `(target_ms, deadline_s, pre_seek_raw_ms)`
    pub pending_seek: Option<(f64, f64, Option<f64>)>,
}

impl Default for PositionClock {
    fn default() -> Self {
        Self::new()
    }
}

impl PositionClock {
    pub fn new() -> Self {
        Self {
            anchor_ms: None,
            anchor_at: 0.0,
            playing: false,
            rate: 1.0,
            duration_ms: None,
            last_raw_ms: None,
            cadence_ms: None,
            last_sample_dated: false,
            first_reading: true,
            verified_ms: None,
            verified_at: None,
            paused_at: None,
            pending_seek: None,
        }
    }

    pub fn reset(&mut self) {
        *self = Self::new();
    }

    pub fn note_playing(&mut self, playing: bool, now: f64) {
        if playing == self.playing {
            if !playing {
                self.paused_at = Some(now);
            }
            return;
        }
        let position = if playing {
            self.resume_estimate(now)
        } else {
            self.project(now)
        };
        self.playing = playing;
        if !playing {
            self.paused_at = Some(now);
        }
        if let Some(pos) = position {
            self.anchor_ms = Some(pos);
            self.anchor_at = now;
            self.verified_ms = Some(pos);
            self.verified_at = Some(now);
        } else {
            self.anchor_at = now;
        }
    }

    pub fn note_seek(&mut self, target_ms: f64, now: f64) {
        self.anchor_ms = Some(target_ms);
        self.anchor_at = now;
        self.verified_ms = Some(target_ms);
        self.verified_at = Some(now);
        self.pending_seek = Some((target_ms, now + SEEK_TIMEOUT_S, self.last_raw_ms));
        self.last_raw_ms = None;
    }

    pub fn cancel_seek(&mut self) {
        self.pending_seek = None;
    }

    pub fn grace_ms(&self) -> Option<f64> {
        if let Some(cadence) = self.cadence_ms {
            let scaled = cadence * GRACE_FACTOR + GRACE_EXTRA_MS;
            return Some(scaled.max(MIN_GRACE_MS).min(MAX_GRACE_MS));
        }
        if self.last_sample_dated {
            None
        } else {
            Some(MAX_GRACE_MS)
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn observe(
        &mut self,
        raw_ms: Option<f64>,
        now: f64,
        playing: bool,
        rate: Option<f64>,
        duration_ms: Option<f64>,
        sample_age_ms: Option<f64>,
        quantized_ms: f64,
    ) -> Reading {
        let was_playing = self.playing;
        let transition = playing != was_playing && self.anchor_ms.is_some();
        let prior = self.project(now);
        self.playing = playing;
        if !playing {
            self.paused_at = Some(now);
        }
        self.rate = clamp_rate(rate);
        if duration_ms.is_some() {
            self.duration_ms = duration_ms;
        }

        if let Some((target, deadline, pre_seek)) = self.pending_seek {
            let landed = raw_ms
                .map(|r| (r - target).abs() <= SEEK_TOLERANCE_MS)
                .unwrap_or(false);
            let paused_moved = !playing && raw_ms.is_some() && raw_ms != pre_seek;
            if landed || paused_moved || now >= deadline {
                self.pending_seek = None;
            } else {
                return Reading::held(self.project(now));
            }
        }

        let Some(raw) = raw_ms else {
            if self.playing && self.anchor_ms.is_some() {
                return Reading::held(self.project(now));
            }
            return Reading::plain(None);
        };

        let (implied, window) = self.implied_position(raw, sample_age_ms, quantized_ms);
        self.last_sample_dated = sample_age_ms.is_some();
        let fresh = self
            .last_raw_ms
            .map(|prev| (raw - prev).abs() > FRESH_EPSILON_MS)
            .unwrap_or(true);
        self.last_raw_ms = Some(raw);

        if self.anchor_ms.is_none() {
            self.set_anchor(implied, now);
            let disc = self.first_reading;
            self.first_reading = false;
            return Reading {
                position_ms: Some(implied),
                discontinuity: disc,
                correction_ms: 0.0,
                jump_ms: None,
                held: false,
            };
        }

        if transition {
            let keep = if was_playing {
                if fresh {
                    match prior {
                        Some(p) => p.max(implied),
                        None => implied,
                    }
                } else {
                    prior.unwrap_or(implied)
                }
            } else if fresh && self.last_sample_dated {
                implied
            } else {
                self.resume_estimate(now).unwrap_or(implied)
            };
            self.set_anchor(keep, now);
            return Reading::plain(Some(keep));
        }

        if !self.playing {
            if fresh {
                let moved = implied - prior.unwrap_or(implied);
                if moved > DEADBAND_MS || moved < -DISCONTINUITY_MS {
                    self.set_anchor(implied, now);
                    return Reading {
                        position_ms: self.project(now),
                        discontinuity: true,
                        correction_ms: moved,
                        jump_ms: Some(moved.abs()),
                        held: false,
                    };
                } else if moved >= 0.0 {
                    self.set_anchor(implied, now);
                }
            }
            return Reading::plain(self.project(now));
        }

        if !fresh {
            return Reading::held(self.project(now));
        }

        self.note_cadence(now);

        let estimate = self.project(now).unwrap_or(implied);
        let residual = Self::residual(estimate, implied, window);
        if residual.abs() <= DEADBAND_MS {
            self.set_verified(estimate, now);
            return Reading::plain(Some(estimate));
        }

        let discontinuity = residual.abs() > DISCONTINUITY_MS;
        let target = match window {
            None => implied,
            Some(w) => nearest_in_window(estimate, w),
        };
        self.set_anchor(target, now);
        Reading {
            position_ms: Some(target),
            discontinuity,
            correction_ms: residual,
            jump_ms: if discontinuity {
                Some(residual.abs())
            } else {
                None
            },
            held: false,
        }
    }

    pub fn position_now(&self, now: f64) -> Option<f64> {
        self.project(now)
    }

    fn set_anchor(&mut self, position_ms: f64, now: f64) {
        self.anchor_ms = Some(position_ms);
        self.anchor_at = now;
        self.set_verified(position_ms, now);
    }

    fn set_verified(&mut self, position_ms: f64, now: f64) {
        self.verified_ms = Some(position_ms);
        self.verified_at = Some(now);
    }

    fn resume_estimate(&self, now: f64) -> Option<f64> {
        let anchor = self.anchor_ms?;
        let Some(paused_at) = self.paused_at else {
            return Some(anchor);
        };
        let credit_ms = ((now - paused_at) * 1000.0)
            .max(0.0)
            .min(MAX_RESUME_CREDIT_MS);
        Some(anchor + credit_ms * self.rate)
    }

    fn implied_position(
        &self,
        raw_ms: f64,
        sample_age_ms: Option<f64>,
        quantized_ms: f64,
    ) -> (f64, Option<(f64, f64)>) {
        let half = quantized_ms.max(0.0) / 2.0;
        let (implied, window) = if half > 0.0 {
            let lo = raw_ms - half;
            let hi = raw_ms + half;
            ((lo + hi) / 2.0, Some((lo, hi)))
        } else {
            (raw_ms, None)
        };

        if !self.playing {
            return (implied, window);
        }
        let Some(age_raw) = sample_age_ms else {
            return (implied, window);
        };
        let age_ms = age_raw.clamp(0.0, MAX_SAMPLE_AGE_MS);
        let advance = age_ms * self.rate;
        match window {
            None => (implied + advance, None),
            Some((lo, hi)) => (implied + advance, Some((lo + advance, hi + advance))),
        }
    }

    fn residual(estimate: f64, implied: f64, window: Option<(f64, f64)>) -> f64 {
        if let Some((lo, hi)) = window {
            if estimate >= lo && estimate <= hi {
                return 0.0;
            }
            return if estimate < lo {
                lo - estimate
            } else {
                hi - estimate
            };
        }
        implied - estimate
    }

    fn note_cadence(&mut self, now: f64) {
        let Some(verified_at) = self.verified_at else {
            return;
        };
        let interval_ms = (now - verified_at) * 1000.0;
        if !(MIN_CADENCE_MS..=MAX_CADENCE_MS).contains(&interval_ms) {
            return;
        }
        self.cadence_ms = Some(match self.cadence_ms {
            None => interval_ms,
            Some(prev) => 0.6 * prev + 0.4 * interval_ms,
        });
    }

    fn project(&self, now: f64) -> Option<f64> {
        let anchor = self.anchor_ms?;
        let mut position = if !self.playing {
            anchor
        } else {
            let elapsed_ms = ((now - self.anchor_at) * 1000.0).max(0.0);
            let mut pos = anchor + elapsed_ms * self.rate;
            if let (Some(grace), Some(v_at), Some(v_ms)) =
                (self.grace_ms(), self.verified_at, self.verified_ms)
            {
                let silence_ms = ((now - v_at) * 1000.0).max(0.0);
                let leash_ms = silence_ms.min(grace);
                pos = pos.min(v_ms + leash_ms * self.rate);
            }
            pos
        };
        if let Some(dur) = self.duration_ms {
            if dur > 0.0 {
                position = position.min(dur);
            }
        }
        Some(position.max(0.0))
    }
}

fn nearest_in_window(value: f64, window: (f64, f64)) -> f64 {
    let (lo, hi) = window;
    if value < lo {
        lo
    } else if value > hi {
        hi
    } else {
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct FixtureFile {
        version: u32,
        cases: Vec<FixtureCase>,
    }

    #[derive(Deserialize)]
    struct FixtureCase {
        id: String,
        events: Vec<FixtureEvent>,
        expected: Vec<FixtureExpected>,
    }

    #[derive(Deserialize)]
    struct FixtureEvent {
        op: String,
        #[serde(default)]
        wall_ms: f64,
        pos_ms: Option<f64>,
        playing: Option<bool>,
        rate: Option<f64>,
        duration_ms: Option<f64>,
        sample_age_ms: Option<f64>,
        quantized_ms: Option<f64>,
    }

    #[derive(Deserialize)]
    struct FixtureExpected {
        index: usize,
        predicted_ms: f64,
        discontinuity: Option<bool>,
        held: Option<bool>,
        correction_ms: Option<f64>,
        #[serde(default)]
        jump_ms: Option<Option<f64>>,
    }

    #[test]
    fn parity_timeline_cases_json() {
        let raw = include_str!("../../../tests/fixtures/parity/timeline_cases.json");
        let fixture: FixtureFile = serde_json::from_str(raw).expect("valid timeline_cases.json");
        assert_eq!(fixture.version, 1);
        assert_eq!(fixture.cases.len(), 10, "expected all 10 timeline cases");

        for case in &fixture.cases {
            let mut clock = PositionClock::new();
            let mut readings: Vec<Option<Reading>> = Vec::with_capacity(case.events.len());
            for ev in &case.events {
                match ev.op.as_str() {
                    "observe" => {
                        let r = clock.observe(
                            ev.pos_ms,
                            ev.wall_ms / 1000.0,
                            ev.playing.unwrap_or(true),
                            ev.rate,
                            ev.duration_ms,
                            ev.sample_age_ms,
                            ev.quantized_ms.unwrap_or(0.0),
                        );
                        readings.push(Some(r));
                    }
                    "note_playing" => {
                        clock.note_playing(ev.playing.unwrap_or(false), ev.wall_ms / 1000.0);
                        readings.push(None);
                    }
                    "note_seek" => {
                        clock.note_seek(ev.pos_ms.unwrap_or(0.0), ev.wall_ms / 1000.0);
                        readings.push(None);
                    }
                    "cancel_seek" => {
                        clock.cancel_seek();
                        readings.push(None);
                    }
                    "reset" => {
                        clock.reset();
                        readings.push(None);
                    }
                    other => panic!("unknown op {other} in case {}", case.id),
                }
            }

            for exp in &case.expected {
                let r = readings[exp.index]
                    .as_ref()
                    .unwrap_or_else(|| panic!("{}: index {} had no reading", case.id, exp.index));
                let pos = r.position_ms.expect("predicted_ms expected");
                assert!(
                    (pos - exp.predicted_ms).abs() < 1e-6,
                    "{} [{}]: expected predicted_ms {}, got {}",
                    case.id,
                    exp.index,
                    exp.predicted_ms,
                    pos
                );
                if let Some(d) = exp.discontinuity {
                    assert_eq!(r.discontinuity, d, "{} [{}]: discontinuity", case.id, exp.index);
                }
                if let Some(h) = exp.held {
                    assert_eq!(r.held, h, "{} [{}]: held", case.id, exp.index);
                }
                if let Some(c) = exp.correction_ms {
                    assert!(
                        (r.correction_ms - c).abs() < 1e-6,
                        "{} [{}]: expected correction_ms {}, got {}",
                        case.id,
                        exp.index,
                        c,
                        r.correction_ms
                    );
                }
                if let Some(ref j_opt) = exp.jump_ms {
                    match j_opt {
                        None => assert!(r.jump_ms.is_none(), "{} [{}]: expected jump_ms None", case.id, exp.index),
                        Some(j) => {
                            let actual = r.jump_ms.expect("expected jump_ms Some");
                            assert!(
                                (actual - j).abs() < 1e-6,
                                "{} [{}]: expected jump_ms {}, got {}",
                                case.id,
                                exp.index,
                                j,
                                actual
                            );
                        }
                    }
                }
            }
        }
    }
}
