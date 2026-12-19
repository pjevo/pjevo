//! Progress belongs to the single live repair attempt. Retried jobs start
//! clean and a poll never writes a song, a report or a transcript to SQLite.
use super::{App, Job, Value, json};
use crate::eta::RepairRates;
use std::time::Instant;

// Only measure local work between matching worker milestones. Catalog calls,
// online reviews, queue waits and verification have no audio-rate estimate.
struct Pass {
    name: &'static str,
    since: Instant,
    seconds: f64,
    device: Option<&'static str>,
    mixed: bool,
}

impl Pass {
    fn rate_key(&self, rates: &RepairRates) -> (&'static str, f64) {
        let gpu = self
            .device
            .map(|d| d != "cpu")
            .unwrap_or(if self.name == "split" {
                rates.split_gpu
            } else {
                rates.speech_gpu
            });
        match self.name {
            "align" if gpu => ("repair.align.mps", 0.10),
            "align" => ("repair.align.cpu", 0.28),
            "transcribe" if gpu => ("repair.transcribe.mps", 0.10),
            "transcribe" => ("repair.transcribe.cpu", 0.24),
            "split" if gpu => ("repair.split.coreml", 0.125),
            "split" => ("repair.split.cpu", 0.32),
            "parts" => ("repair.parts", 0.04),
            "remix" => ("repair.remix", 0.025),
            _ => unreachable!(),
        }
    }

    fn device(&mut self, line: &str, now: Instant) {
        let device = match (self.name, line) {
            ("align" | "transcribe", "pjevo-device whisper mps") => "mps",
            ("align" | "transcribe", "pjevo-device whisper cpu") => "cpu",
            ("split", "pjevo-device split coreml") => "coreml",
            ("split", "pjevo-device split cpu") => "cpu",
            _ => return,
        };
        // Whisper retries from scratch. Separation can switch between its two
        // passes, so a change of device there isn't a clean sample of either.
        if self.name != "split" {
            self.since = now;
        } else if self.device.is_some_and(|prev| prev != device) {
            self.mixed = true;
        }
        self.device = Some(device);
    }
}

pub(crate) struct RepairProgress {
    id: String,
    steps: Vec<&'static str>,
    step: &'static str,
    percent: u8,
    total: u8,
    label: &'static str,
    duration: f64,
    split_duration: f64,
    rates: RepairRates,
    pass: Option<Pass>,
    pub(super) samples: Vec<(String, f64)>,
}

impl RepairProgress {
    pub(super) fn start(
        job: &Job,
        duration: f64,
        position: Option<f64>,
        rates: RepairRates,
    ) -> Self {
        let has = |names: &[&str]| job.reasons.iter().any(|r| names.contains(&r.as_str()));
        let mut steps = vec![];
        if has(&["wrong_part"]) {
            steps.push("parts");
        }
        if has(&[
            "early",
            "late",
            "drift",
            "wrong_words",
            "missing_lyrics",
            "other",
        ]) {
            steps.push("lyrics");
        }
        if has(&["lead_bleed", "backing", "artifacts"]) {
            steps.push("audio");
        }
        Self {
            id: job.id.clone(),
            steps,
            step: "prepare",
            percent: 0,
            total: 0,
            label: "Checking recording",
            duration,
            // _alternate runs over the reported ±10 s plus 7 s of context
            // either side and the small polarity-shift pad, not the whole track.
            split_duration: position
                .map_or(duration, |p| (p + 17.).min(duration) - (p - 17.).max(0.))
                + 5501. / 44100.,
            rates,
            pass: None,
            samples: vec![],
        }
    }

    pub(super) fn event(&mut self, line: &str) {
        self.event_at(line, Instant::now());
    }

    fn event_at(&mut self, line: &str, now: Instant) {
        if line.starts_with("pjevo-device ") {
            if let Some(pass) = &mut self.pass {
                pass.device(line, now);
            }
            return;
        }
        let mut fields = line.split_ascii_whitespace();
        let (Some("pjevo-repair"), Some(step), Some(value), Some(detail), None) = (
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
        ) else {
            return;
        };
        let Ok(value @ 0..=100) = value.parse::<u8>() else {
            return;
        };
        // Map fixed events locally. Never expose a diagnostics line, lyrics,
        // paths or a message supplied by a model as a status.
        let label = match (step, detail) {
            ("parts", "read") => "Reading lead vocals",
            ("parts", "sample") => "Sampling voices",
            ("parts", "analyze") => "Analyzing voices",
            ("parts", "match") => "Matching vocal turns",
            ("parts", "discover") => "Checking for another singer",
            ("lyrics", "catalog") => "Checking synced lyrics",
            ("lyrics", "read") => "Reading isolated vocals",
            ("lyrics", "model") => "Loading transcription model",
            ("lyrics", "align") => "Aligning lyrics",
            ("lyrics", "transcribe") => "Transcribing vocals",
            ("lyrics", "compare") => "Comparing words and timing",
            ("lyrics", "review") => "Reviewing words",
            ("audio", "read") => "Reading audio tracks",
            ("audio", "doubles") => "Checking doubled vocals",
            ("audio", "separate") => "Separating vocals",
            ("audio", "remix") => "Adjusting vocal mix",
            ("audio", "save") => "Saving mix",
            ("parts" | "audio" | "lyrics", "done") if value == 100 => "Finishing check",
            _ => return,
        };
        let Some(index) = self.steps.iter().position(|&s| s == step) else {
            return;
        };
        // Five percent for source checks, 90 shared by the requested passes,
        // five for validation and commit. No interpolation by elapsed time.
        let units = 100 * index + usize::from(value);
        let total = (5 + 90 * units / (100 * self.steps.len())) as u8;
        if total < self.total || self.step == step && value < self.percent {
            return;
        }
        self.measure(detail, value, now);
        self.step = self.steps[index];
        self.label = label;
        self.percent = value;
        self.total = total;
    }

    fn measure(&mut self, detail: &str, value: u8, now: Instant) {
        let name = match detail {
            "analyze" => "parts",
            "separate" => "split",
            "align" => "align",
            "transcribe" => "transcribe",
            "remix" => "remix",
            _ => "",
        };
        if self.pass.as_ref().is_some_and(|p| p.name == name) {
            return;
        }
        if let Some(p) = self.pass.take()
            && matches!(
                (p.name, detail),
                ("parts", "match")
                    | ("align" | "transcribe", "compare")
                    | ("split", "remix")
                    | ("remix", "save")
            )
            && !p.mixed
            && p.seconds >= 1.
            && (p.device.is_some() || matches!(p.name, "parts" | "remix"))
        {
            let elapsed = now.duration_since(p.since).as_secs_f64();
            self.samples
                .push((p.rate_key(&self.rates).0.to_owned(), elapsed / p.seconds));
        }
        let seconds = match (name, value) {
            ("split", 6) => self.split_duration,
            ("parts" | "align" | "transcribe", 20) | ("remix", 10 | 91) => self.duration,
            _ => return,
        };
        self.pass = Some(Pass {
            name,
            since: now,
            seconds,
            device: None,
            mixed: false,
        });
    }

    fn remaining(&self, now: Instant) -> Option<f64> {
        let p = self.pass.as_ref()?;
        let (key, fallback) = p.rate_key(&self.rates);
        let remaining =
            self.rates.rate(key, fallback) * p.seconds - now.duration_since(p.since).as_secs_f64();
        (!p.mixed && remaining.is_finite() && remaining > 0.).then_some(remaining)
    }

    pub(super) fn verify(&mut self) {
        self.pass = None;
        self.step = "verify";
        self.percent = 0;
        self.total = 95;
        self.label = "Verifying changes";
    }
}

pub(super) fn attach(app: &App, job: &mut Value) {
    match job["status"].as_str() {
        Some("queued") => job["progress"] = json!(0),
        Some("processing") => {
            let current = app.repair_progress.lock().unwrap();
            if let Some(p) = current.as_ref().filter(|p| job["id"] == p.id) {
                job["stage"] = json!(p.label);
                job["repairStep"] = json!(p.step);
                job["stepProgress"] = json!(p.percent);
                job["progress"] = json!(p.total);
                if let Some(seconds) = p.remaining(Instant::now()) {
                    job["stageEtaSeconds"] = json!(seconds);
                }
            }
        }
        Some("applied" | "unchanged" | "reverted" | "review") => job["progress"] = json!(100),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{feedback::Repair, library::Details};
    use std::time::Duration;

    fn sample(reasons: &[&str]) -> RepairProgress {
        let job = Repair::queued(
            &Details::fresh(),
            reasons.iter().map(|&s| s.to_string()).collect(),
            String::new(),
            Some(0.),
        )
        .job;
        RepairProgress::start(&job, 120., Some(0.), RepairRates::default())
    }

    #[test]
    fn whisper_retry_uses_the_successful_device_and_excludes_provider_waits() {
        let mut p = sample(&["wrong_words"]);
        let now = Instant::now();
        let at = |s| now + Duration::from_secs(s);
        p.event_at("pjevo-repair lyrics 0 catalog", now);
        assert_eq!(p.remaining(now), None);
        p.event_at("pjevo-repair lyrics 20 transcribe", at(40));
        p.event_at("pjevo-device whisper mps", at(40));
        let accelerated = p.remaining(at(40)).unwrap();
        p.event_at("pjevo-repair lyrics 30 transcribe", at(43));
        p.event_at("pjevo-device whisper cpu", at(45));
        assert!(p.remaining(at(45)).unwrap() > accelerated);
        p.event_at("pjevo-device whisper mps extra", at(47));
        p.event_at("pjevo-repair lyrics 84 compare", at(69));
        p.event_at("pjevo-repair lyrics 90 review", at(70));
        assert_eq!(p.remaining(at(70)), None);
        assert_eq!(p.samples, vec![("repair.transcribe.cpu".into(), 0.2)]);
    }

    #[test]
    fn localized_split_uses_its_clip_but_remix_uses_the_recording() {
        let now = Instant::now();
        let mut p = sample(&["artifacts"]);
        p.event_at("pjevo-repair audio 6 separate", now);
        p.event_at("pjevo-device split coreml", now);
        let second = now + Duration::from_secs(1);
        p.event_at("pjevo-repair audio 48 separate", second);
        p.event_at("pjevo-device split coreml", second);
        p.event_at("pjevo-repair audio 91 remix", now + Duration::from_secs(2));
        p.event_at("pjevo-repair audio 98 save", now + Duration::from_secs(5));
        assert_eq!(
            p.samples[0],
            ("repair.split.coreml".into(), 2. / (17. + 5501. / 44100.))
        );
        assert_eq!(p.samples[1], ("repair.remix".into(), 0.025));
        let mut p = sample(&["artifacts"]);
        p.event_at("pjevo-repair audio 6 separate", now);
        p.event_at("pjevo-device split coreml", now);
        p.event_at("pjevo-device split cpu", second);
        assert_eq!(p.remaining(second), None);
        p.event_at("pjevo-repair audio 91 remix", now + Duration::from_secs(2));
        p.verify();
        assert!(p.samples.is_empty());
        assert_eq!(p.remaining(second), None);
    }

    #[test]
    fn mixed_passes_progress_in_order_and_reserve_verification() {
        let mut p = sample(&["backing", "wrong_part", "drift"]);
        assert_eq!((p.step, p.total), ("prepare", 0));
        for (msg, total) in [
            ("parts 0 read", 5),
            ("parts 50 analyze", 20),
            ("parts 100 done", 35),
            ("lyrics 60 transcribe", 53),
            ("lyrics 100 done", 65),
            ("audio 80 remix", 89),
            ("audio 100 done", 95),
        ] {
            p.event(&format!("pjevo-repair {msg}"));
            assert_eq!(p.total, total);
        }
        p.verify();
        assert_eq!((p.step, p.total), ("verify", 95));
    }

    #[test]
    fn malformed_unrelated_and_backwards_progress_are_ignored() {
        let mut p = sample(&["wrong_part"]);
        p.event("pjevo-repair parts 81 match");
        for msg in [
            "some private error text",
            "pjevo-repair parts 110 match",
            "pjevo-repair parts 94 arbitrary",
            "pjevo-repair parts 99 discover extra",
            "pjevo-repair lyrics 100 done",
            "pjevo-repair parts 80 analyze",
        ] {
            p.event(msg);
            assert_eq!((p.label, p.percent), ("Matching vocal turns", 81));
        }
    }
}
