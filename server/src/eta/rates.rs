//! Small disposable cache. A machine profile contains averaged rates only,
//! independent of the song library and never needed to finish a request.
use super::{Estimator, Phase, Running, update};
use std::collections::HashMap;
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};

fn profile_path(root: &Path) -> PathBuf {
    let mut hash = DefaultHasher::new();
    let threads = std::thread::available_parallelism().ok();
    let model = if cfg!(target_os = "macos") {
        std::process::Command::new("/usr/sbin/sysctl")
            .args(["-n", "machdep.cpu.brand_string"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| o.stdout)
    } else {
        fs::read_to_string("/proc/cpuinfo").ok().and_then(|cpu| {
            cpu.lines()
                .find(|line| line.starts_with("model name"))
                .map(|line| line.as_bytes().to_vec())
        })
    };
    (
        std::env::consts::OS,
        std::env::consts::ARCH,
        model,
        threads,
        std::env::var("PJEVO_THREADS").ok(),
    )
        .hash(&mut hash);
    root.join(format!("processing-rates-v1-{:016x}.json", hash.finish()))
}

#[derive(Default, Clone)]
pub(crate) struct RepairRates {
    pub split_gpu: bool,
    pub speech_gpu: bool,
    pub(super) parts_gpu: bool,
    path: Option<PathBuf>,
    values: HashMap<String, f64>,
}

impl RepairRates {
    pub fn rate(&self, key: &str, fallback: f64) -> f64 {
        self.values.get(key).copied().unwrap_or(fallback)
    }
    pub(super) fn parts_rate(&self, device: Option<bool>) -> f64 {
        if device.unwrap_or(self.parts_gpu) {
            self.rate("parts.coreml", 0.009)
        } else {
            // Previous releases ran this model exclusively on CPU.
            self.rate("parts.cpu", self.rate("parts", 6. / 130.))
        }
    }
    pub(super) fn speech_rate(&self, gpu: bool, fallback: f64) -> f64 {
        // A legacy profile deducted a fixed load time. Keep that service
        // estimate as the seed until new, individually timed calls arrive.
        self.rate(run_key(gpu), self.rate(speech_key(gpu), fallback))
    }

    fn load_key(phase: Phase, gpu: bool) -> (&'static str, f64) {
        use Phase::*;
        match (phase, gpu) {
            (Lead, true) => ("load.split.coreml", 0.75),
            (Lead, false) => ("load.split.cpu", 0.5),
            (Parts, true) => ("load.parts.coreml", 1.2),
            (Parts, false) => ("load.parts.cpu", 1.2),
            (Transcribe, true) => ("load.whisper.mps", 2.5),
            (Transcribe, false) => ("load.whisper.cpu", 2.5),
            _ => unreachable!("only model operations have startup costs"),
        }
    }

    pub(super) fn load(&self, phase: Phase, gpu: bool) -> f64 {
        let (key, fallback) = Self::load_key(phase, gpu);
        self.rate(key, fallback)
    }

    // Learn startup as a fixed cost instead of extrapolating it with
    // duration. Even one-shot workers can refine their service rate.
    fn service(
        &mut self,
        phase: Phase,
        reused: Option<bool>,
        gpu: bool,
        seconds: f64,
        expected: f64,
    ) -> f64 {
        if reused != Some(false) {
            return seconds;
        }
        let (key, fallback) = Self::load_key(phase, gpu);
        let load = self.record(key, (seconds - expected).max(0.05), fallback, 0.18);
        (seconds - load).max(seconds * 0.2)
    }

    fn save(&self) {
        let Some(path) = &self.path else { return };
        let tmp = path.with_extension("tmp");
        if let Ok(bytes) = serde_json::to_vec_pretty(&self.values)
            && let Err(err) = fs::write(&tmp, bytes).and_then(|_| fs::rename(&tmp, path))
        {
            eprintln!("Could not cache local timing estimates: {err}");
        }
    }
    fn record(&mut self, key: &str, sample: f64, fallback: f64, weight: f64) -> f64 {
        let mut current = self.rate(key, fallback);
        if sample.is_finite() && sample > 0. && sample <= 300. {
            update(&mut current, sample, weight);
            self.values.insert(key.to_owned(), current);
        }
        current
    }
    fn typical_key(&self) -> &'static str {
        match (self.split_gpu, self.speech_gpu) {
            (true, true) => "typical.coreml.mps",
            (true, false) => "typical.coreml.cpu",
            (false, true) => "typical.cpu.mps",
            (false, false) => "typical.cpu.cpu",
        }
    }
}

impl Estimator {
    pub fn for_host(root: &Path) -> Self {
        let accelerator = std::env::var("PJEVO_ACCELERATOR").unwrap_or_default();
        let whisper = std::env::var("PJEVO_WHISPER_DEVICE").unwrap_or_default();
        let apple = cfg!(all(target_os = "macos", target_arch = "aarch64"));
        let separation = apple && matches!(accelerator.as_str(), "" | "auto" | "coreml");
        let speech =
            apple && accelerator != "cpu" && matches!(whisper.as_str(), "" | "auto" | "mps");
        let singer = std::env::var("PJEVO_SINGER_DEVICE").unwrap_or_default();
        let mut result = Self::with_profile(profile_path(root), separation, speech);
        result.rates.parts_gpu = separation && matches!(singer.as_str(), "" | "auto" | "coreml");
        result.overlap = std::env::var("PJEVO_OVERLAP").as_deref() != Ok("0");
        result
    }

    fn with_profile(path: PathBuf, split: bool, speech: bool) -> Self {
        let mut result = Self::with_acceleration(split, speech);
        let mut values: HashMap<String, f64> = fs::metadata(&path)
            .ok()
            .filter(|meta| meta.len() <= 16_384)
            .and_then(|_| fs::read(&path).ok())
            .and_then(|data| serde_json::from_slice(&data).ok())
            .unwrap_or_default();
        values.retain(|_, v| v.is_finite() && (0.00001..=300.).contains(v));
        result.rates = RepairRates {
            split_gpu: split,
            speech_gpu: speech,
            parts_gpu: split,
            path: Some(path),
            values,
        };
        result.select_devices(split, speech);
        result
    }

    fn select_devices(&mut self, split: bool, speech: bool) {
        let base = Self::with_acceleration(split, speech);
        let r = &mut self.rates;
        r.split_gpu = split;
        r.speech_gpu = speech;
        self.lead = r.rate(lead_key(split), base.lead);
        self.backing = r.rate(backing_key(split), base.backing);
        self.transcription = r.speech_rate(speech, base.transcription);
        self.typical = r.rate(r.typical_key(), base.typical);
    }

    pub(super) fn draft_probability(&self) -> f64 {
        // Old profiles have only end-to-end throughput. Subtract the
        // normal split and mix cost to seed both projection and training.
        let mix = self.rates.rate("encode", 1. / 130.) + self.rates.parts_rate(None);
        let extra = self.transcription - mix;
        let prior = if extra > 0.0025 {
            ((self.typical - self.lead - self.backing - mix) / extra).clamp(0., 1.)
        } else {
            0.5
        };
        self.rates.rate("catalog.draft", prior).clamp(0., 1.)
    }

    pub fn repair_rates(&self) -> RepairRates {
        self.rates.clone()
    }

    pub fn learn_repair(&mut self, samples: Vec<(String, f64)>) {
        if samples.is_empty() {
            return;
        }
        for (key, sample) in samples {
            if key.starts_with("repair.") && sample.is_finite() && sample > 0. {
                self.rates.record(&key, sample, sample, 0.2);
            }
        }
        self.rates.save();
    }

    pub fn device(&mut self, id: &str, task: &str, device: &str) {
        let (mut split, mut speech) = (self.rates.split_gpu, self.rates.speech_gpu);
        let Some(a) = self.job_mut(id) else {
            return;
        };
        match (task, device) {
            ("split", "coreml" | "cpu") => {
                let gpu = device == "coreml";
                if a.split_device.replace(gpu).is_some_and(|last| last != gpu) {
                    // The worker is starting a pass over. Its CPU retry changes
                    // this job's forecast, not the next job's preferred device.
                    a.split_retry = true;
                    a.fraction = 0.;
                    a.measured_at = 0.;
                    a.first_window = None;
                    a.split_reused = Some(false);
                    a.since = std::time::Instant::now();
                    return;
                }
                if !a.split_retry {
                    split = gpu;
                }
            }
            ("parts", "coreml" | "cpu") => {
                let gpu = device == "coreml";
                if a.parts_device.replace(gpu).is_some_and(|last| last != gpu) {
                    a.parts_retry = true;
                    a.parts_reused = Some(false);
                }
                if !a.parts_retry {
                    self.rates.parts_gpu = gpu;
                }
                return;
            }
            ("whisper", "mps" | "cpu") => {
                let gpu = device == "mps";
                if a.speech_device.replace(gpu).is_some_and(|last| last != gpu) {
                    a.speech_retry = true;
                    a.speech_reused = Some(false);
                    a.speech_restart = Some(std::time::Instant::now());
                    return;
                }
                speech = gpu;
            }
            _ => return,
        }
        if (split, speech) != (self.rates.split_gpu, self.rates.speech_gpu) {
            self.select_devices(split, speech);
        }
    }

    pub fn sample(&mut self, id: &str, phase: Phase, seconds: f64) {
        if !seconds.is_finite() || seconds <= 0. {
            return;
        }
        if phase == Phase::Decode {
            self.rates.record("decode", seconds, 0.5, 0.2);
            return;
        }
        let Some(a) = self.job_mut(id) else {
            return;
        };
        match phase {
            Phase::Transcribe => a.speech_secs = Some(seconds),
            Phase::Save => a.save_secs = Some(seconds),
            Phase::Parts => a.parts_secs = Some(seconds),
            _ => {}
        }
    }

    pub fn download_finished(&mut self, id: &str, success: bool) {
        if let Some(start) = self.downloads.remove(id)
            && success
        {
            self.rates.record(
                "download",
                start.elapsed().as_secs_f64(),
                super::RETRIEVAL_SECONDS,
                0.15,
            );
        }
        self.download_progress.remove(id);
    }

    pub(super) fn train(&mut self, a: Running, at: std::time::Instant) {
        let d = a.duration;
        // A resumed job has no meaningful full-song timing. Mixed-device
        // attempts include discarded work, so don't train on them either.
        if d < 30. || a.lead_secs <= 0. || a.backing_secs <= 0. || a.split_retry {
            return;
        }
        let chance = self.draft_probability();
        let r = &mut self.rates;
        // The next split may already be running with a different backend.
        let split = a.split_device.unwrap_or(r.split_gpu);
        let speech = a.speech_device.unwrap_or(r.speech_gpu);
        let base = Self::with_acceleration(split, speech);
        let (lead, backing) = if split == r.split_gpu {
            (self.lead, self.backing)
        } else {
            (base.lead, base.backing)
        };
        let run = r.service(Phase::Lead, a.split_reused, split, a.lead_secs, lead * d);
        let lead = r.record(lead_key(split), run / d, lead, 0.22);
        let backing = r.record(backing_key(split), a.backing_secs / d, backing, 0.22);
        if split == r.split_gpu {
            self.lead = lead;
            self.backing = backing;
        }
        if let Some(sec) = a.save_secs {
            r.record("encode", sec / d, 1. / 130., 0.22);
        }
        if let Some(sec) = a.parts_secs
            && !a.parts_retry
        {
            let key = if a.parts_device.unwrap_or(r.parts_gpu) {
                "parts.coreml"
            } else {
                "parts.cpu"
            };
            let rate = r.parts_rate(a.parts_device);
            let run = r.service(
                Phase::Parts,
                a.parts_reused,
                a.parts_device.unwrap_or(r.parts_gpu),
                sec,
                rate * d,
            );
            r.record(key, run / d, rate, 0.22);
        }
        let post = at.duration_since(a.since).as_secs_f64();
        if let Some(sec) = a.speech_secs
            && !a.speech_retry
        {
            let prior = r.speech_rate(speech, base.transcription);
            let run = r.service(Phase::Transcribe, a.speech_reused, speech, sec, prior * d);
            let rate = r.record(run_key(speech), run / d, prior, 0.2);
            if speech == r.speech_gpu {
                self.transcription = rate;
            }
        }
        if split == r.split_gpu
            && speech == r.speech_gpu
            && !a.parts_retry
            && !a.speech_retry
            && (!a.transcribed || a.speech_secs.is_some())
        {
            if a.catalog {
                let sample = if a.transcribed { 1. } else { 0. };
                r.values.insert(
                    "catalog.draft".into(),
                    (chance + 0.1 * (sample - chance)).clamp(0.001, 0.999),
                );
            }
            self.typical = r.record(
                r.typical_key(),
                (a.lead_secs + a.backing_secs + post) / d,
                self.typical,
                0.06,
            );
        }
        r.save();
    }
}

fn lead_key(gpu: bool) -> &'static str {
    if gpu { "lead.coreml" } else { "lead.cpu" }
}
fn backing_key(gpu: bool) -> &'static str {
    if gpu { "backing.coreml" } else { "backing.cpu" }
}
fn run_key(gpu: bool) -> &'static str {
    if gpu {
        "service.whisper.mps"
    } else {
        "service.whisper.cpu"
    }
}
fn speech_key(gpu: bool) -> &'static str {
    if gpu { "whisper.mps" } else { "whisper.cpu" }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{eta::Phase::*, library::Song};
    use std::time::{Duration, Instant};

    fn run(e: &mut Estimator) {
        let now = Instant::now();
        let at = |s| now + Duration::from_secs(s);
        e.event("private-song", Lead, 200., 0., now);
        e.event("private-song", Lead, 200., 1., at(10));
        e.event("private-song", Backing, 200., 1., at(18));
        e.event("private-song", Transcribe, 200., 0., at(18));
        e.sample("private-song", Save, 1.);
        e.sample("private-song", Parts, 16.);
        e.sample("private-song", Transcribe, 13.5);
        e.event("private-song", Parts, 200., 0., at(32));
        e.finish_at("private-song", true, at(35));
    }

    #[test]
    fn learns_concurrent_costs_separately_and_reloads_correct_device() {
        let path =
            std::env::temp_dir().join(format!("pjevo-{}.json", uuid::Uuid::new_v4().simple()));
        let mut gpu = Estimator::with_profile(path.clone(), true, true);
        let before = (gpu.lead, gpu.backing, gpu.transcription);
        run(&mut gpu);
        assert!(gpu.lead < before.0 && gpu.backing < before.1 && gpu.transcription < before.2);
        // Learn from 13.5 seconds of transcription even though mixing took seventeen.
        assert!((gpu.transcription - 0.0935).abs() < 0.0001);
        assert!(gpu.rates.rate("parts.coreml", 0.) > 0.009);
        gpu.learn_repair(vec![("repair.align.mps".into(), 0.12)]);
        assert!(!fs::read_to_string(&path).unwrap().contains("private-song"));
        let mut cpu = Estimator::with_profile(path.clone(), false, false);
        assert_eq!(cpu.lead, Estimator::default().lead);
        assert_eq!(cpu.transcription, Estimator::default().transcription);
        run(&mut cpu);
        let reloaded = Estimator::with_profile(path.clone(), true, true);
        assert_eq!(reloaded.lead, gpu.lead);
        assert_eq!(reloaded.transcription, gpu.transcription);
        assert_eq!(reloaded.rates.rate("repair.align.mps", 0.), 0.12);
        assert_eq!(reloaded.rates.rate("lead.cpu", 0.), cpu.lead);
        fs::write(&path, "{broken").unwrap();
        assert_eq!(
            Estimator::with_profile(path.clone(), true, true).lead,
            before.0
        );
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn finishing_analysis_tracks_its_own_device_and_discards_mixed_samples() {
        let path =
            std::env::temp_dir().join(format!("pjevo-{}.json", uuid::Uuid::new_v4().simple()));
        let mut e = Estimator::with_profile(path.clone(), true, true);
        let t = Instant::now();
        let at = |s| t + Duration::from_secs(s);
        let separate = |e: &mut Estimator| {
            e.event("one", Lead, 200., 0., t);
            e.device("one", "split", "coreml");
            e.event("one", Lead, 200., 1., at(10));
            e.event("one", Backing, 200., 1., at(18));
            e.event("one", Save, 200., 0., at(18));
            assert!(e.release_split("one"));
        };
        separate(&mut e);
        let song = Song {
            id: "two".into(),
            duration: 200.,
            ..Song::default()
        };
        e.reserve(&song, true);
        e.device("two", "split", "cpu");
        e.event("one", Parts, 200., 0., at(19));
        e.device("one", "parts", "coreml");
        e.device("one", "parts", "coreml");
        e.sample("one", Parts, 1.);
        e.finish_at("one", true, at(20));
        assert_eq!(e.foreground(), Some("two"));
        assert_eq!(e.lead, Estimator::default().lead);
        assert!(e.rates.rate("lead.coreml", 1.) < 0.075);
        let learned = e.rates.parts_rate(None);
        assert!(learned < 0.009);
        e.finish("two", false);
        separate(&mut e);
        e.device("one", "parts", "coreml");
        e.device("one", "parts", "cpu");
        assert!(e.rates.parts_rate(e.job("one").unwrap().parts_device) > e.rates.parts_rate(None));
        e.sample("one", Parts, 15.);
        e.finish_at("one", true, at(34));
        assert_eq!(e.rates.parts_rate(None), learned);
        assert!(!e.rates.values.contains_key("parts.cpu"));
        separate(&mut e);
        e.device("one", "parts", "cpu");
        e.sample("one", Parts, 7.);
        e.finish_at("one", true, at(26));
        assert!(e.rates.values.contains_key("parts.cpu"));
        assert_eq!(e.rates.parts_rate(Some(true)), learned);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn short_warm_speech_trains_service_without_changing_cold_start() {
        let path =
            std::env::temp_dir().join(format!("pjevo-{}.json", uuid::Uuid::new_v4().simple()));
        fs::write(&path, r#"{"whisper.mps":0.04}"#).unwrap();
        let mut e = Estimator::with_profile(path.clone(), true, true);
        let t = Instant::now();
        let at = |n| t + Duration::from_secs(n);
        let complete = |e: &mut Estimator, reused: bool, sec: f64| {
            e.event("one", Lead, 45., 0., t);
            e.worker_start("one", Lead, reused);
            e.event("one", Lead, 45., 1., at(3));
            e.event("one", Backing, 45., 1., at(6));
            e.event("one", Transcribe, 45., 0., at(6));
            e.worker_start("one", Transcribe, reused);
            e.sample("one", Transcribe, sec);
            e.finish_at("one", true, at(12));
        };
        complete(&mut e, false, 5.);
        let load = e.rates.load(Transcribe, true);
        let rate = e.transcription;
        assert!(load > 2.5);
        assert!(rate < 0.06);
        complete(&mut e, true, 1.2);
        assert!(e.transcription < rate);
        assert_eq!(e.rates.load(Transcribe, true), load);
        let restored = Estimator::with_profile(path.clone(), true, true);
        assert_eq!(restored.transcription, e.transcription);
        assert_eq!(restored.rates.load(Transcribe, true), load);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn first_catalog_result_updates_the_existing_machine_prior() {
        let mut e = Estimator::with_acceleration(true, true);
        e.typical = 0.15;
        e.rates.parts_gpu = true;
        let prior = e.draft_probability();
        assert!(prior < 0.2);
        let t = Instant::now();
        let at = |n| t + Duration::from_secs(n);
        e.event("one", Lead, 200., 0., t);
        e.job_mut("one").unwrap().catalog = true;
        e.event("one", Lead, 200., 1., at(12));
        e.event("one", Backing, 200., 1., at(19));
        e.event("one", Save, 200., 0., at(19));
        e.finish_at("one", true, at(22));
        assert!((e.draft_probability() - 0.9 * prior).abs() < 0.0001);
    }

    #[test]
    fn retry_reprices_only_this_job_and_cannot_poison_rates() {
        let mut e = Estimator::with_acceleration(true, true);
        let song = Song {
            id: "one".into(),
            duration: 200.,
            ..Song::default()
        };
        e.stage("one", Lead, 200.);
        e.device("one", "split", "coreml");
        let before = e.estimate(&song, true, true, Instant::now());
        e.device("one", "split", "cpu");
        let after = e.estimate(&song, true, true, Instant::now());
        assert!(after.0 > before.0 && after.3 < before.3);
        e.split("one", true, 1, 1);
        e.split("one", false, 1, 1);
        e.stage("one", Transcribe, 200.);
        e.device("one", "whisper", "mps");
        let before_speech = e.estimate(&song, true, true, Instant::now()).0;
        e.device("one", "whisper", "cpu");
        assert!(e.estimate(&song, true, true, Instant::now()).0 > before_speech);
        e.finish("one", true);
        assert!(e.rates.values.is_empty());
        assert!(e.rates.split_gpu && e.rates.speech_gpu);
        assert!((e.estimate(&song, true, true, Instant::now()).0 - before.0).abs() < 0.05);
    }
}
