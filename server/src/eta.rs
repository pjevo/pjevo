//! Runtime projections for the processing queue. Only aggregate speeds survive a restart.
mod rates;
mod timeline;
use crate::library::Song;
use crate::models::Workers;
pub(crate) use rates::RepairRates;
use serde::Serialize;
use std::{collections::HashMap, time::Instant};
use timeline::{Forecast, Timeline};

const RETRIEVAL_SECONDS: f64 = 8.;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Decode,
    Lead,
    Backing,
    Transcribe,
    Save,
    Parts,
}
use Phase::*;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MixStage {
    Saving,
    Parts,
    Done,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Projection {
    pub lyrics_stage: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mix_stage: Option<MixStage>,
    pub lyrics_draft: bool,
    pub has_decoded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_progress: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eta_seconds: Option<u64>,
    // Remaining time in the active operation alone, independent of queue position.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage_eta_seconds: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_rate: Option<f64>,
    pub processing_position: usize,
    pub can_prioritize: bool,
    pub progress: u8,
}

#[derive(Serialize)]
pub struct Row {
    #[serde(flatten)]
    pub song: Song,
    #[serde(skip)]
    pub priority: i64,
    // Pending songs get their transient draft flag from Projection.
    #[serde(rename = "lyricsDraft", skip_serializing_if = "std::ops::Not::not")]
    pub draft: bool,
    #[serde(flatten)]
    pub estimate: Option<Projection>,
}

#[derive(Debug)]
struct Running {
    id: String,
    phase: Phase,
    since: Instant,
    fraction: f64,
    measured_at: f64,
    first_window: Option<(f64, f64)>,
    split_done: bool,
    split_reused: Option<bool>,
    initial_slowdown: f64,
    parts_reused: Option<bool>,
    speech_reused: Option<bool>,
    catalog: bool,
    predecoded: bool,
    transcribed: bool,
    duration: f64,
    // Both passes must report their final window before we can learn from
    // this recording. In particular a restored checkpoint skips the lead.
    lead_secs: f64,
    backing_secs: f64,
    speech_secs: Option<f64>,
    save_secs: Option<f64>,
    parts_secs: Option<f64>,
    split_device: Option<bool>,
    speech_device: Option<bool>,
    parts_device: Option<bool>,
    parts_retry: bool,
    released: bool,
    split_retry: bool,
    speech_retry: bool,
    speech_restart: Option<Instant>,
    reported: u8,
}
impl Running {
    fn new(id: &str, phase: Phase, at: Instant) -> Self {
        Self {
            id: id.to_owned(),
            phase,
            since: at,
            fraction: 0.,
            measured_at: 0.,
            first_window: None,
            split_done: false,
            split_reused: None,
            initial_slowdown: 0.,
            parts_reused: None,
            speech_reused: None,
            catalog: false,
            predecoded: false,
            transcribed: false,
            duration: 0.,
            lead_secs: 0.,
            backing_secs: 0.,
            speech_secs: None,
            save_secs: None,
            parts_secs: None,
            split_device: None,
            speech_device: None,
            parts_device: None,
            parts_retry: false,
            released: false,
            split_retry: false,
            speech_retry: false,
            speech_restart: None,
            reported: 0,
        }
    }
}
pub struct Estimator {
    pub mix_stage: Option<MixStage>,
    pub matching: bool,
    pub matching_ahead: Option<String>,
    pub downloads: HashMap<String, Instant>,
    pub download_progress: HashMap<String, u8>,
    pub decoding: Option<String>,
    decode_started: Option<Instant>,
    pub matched: std::collections::HashSet<String>,
    active: Option<Running>,
    finishing: Option<Running>,
    overlap: bool,
    last_split: Option<(Instant, bool, f64)>,
    // Seconds per second of audio. Initial split rates measured on an M4 Pro.
    lead: f64,
    backing: f64,
    transcription: f64,
    // End-to-end split and finishing time, including the actual frequency
    // of transcription, for recordings awaiting a catalog lookup.
    typical: f64,
    rates: RepairRates,
}
impl Default for Estimator {
    fn default() -> Self {
        Self {
            mix_stage: None,
            matching: false,
            matching_ahead: None,
            downloads: HashMap::new(),
            download_progress: HashMap::new(),
            decoding: None,
            decode_started: None,
            matched: Default::default(),
            active: None,
            finishing: None,
            overlap: true,
            last_split: None,
            lead: 25. / 130.,
            backing: 17. / 130.,
            transcription: 0.20,
            typical: 0.50,
            rates: RepairRates::default(),
        }
    }
}
fn update(rate: &mut f64, sample: f64, weight: f64) {
    // Smooth machine-specific throughput without letting a stall skew the entire queue.
    *rate += weight * (sample.clamp(*rate * 0.5, *rate * 2.) - *rate);
}
impl Estimator {
    // Measured on an M4 Pro. These are starting estimates only. Each successful
    // song still trains the rates with actual elapsed time, including contention.
    fn with_acceleration(separation: bool, speech: bool) -> Self {
        let mut rates = Self::default();
        rates.rates.split_gpu = separation;
        rates.rates.speech_gpu = speech;
        if separation {
            rates.lead = 0.075;
            rates.backing = 0.05;
        }
        if speech {
            rates.transcription = 0.10;
        }
        if separation || speech {
            rates.typical = rates.lead + rates.backing + 0.04 + rates.transcription * 0.6;
        }
        rates
    }

    pub fn can_decode_ahead(&self) -> bool {
        !self.active.as_ref().is_some_and(|a| a.phase == Decode)
    }
    pub fn foreground(&self) -> Option<&str> {
        self.finishing
            .as_ref()
            .or(self.active.as_ref())
            .map(|a| a.id.as_str())
    }
    pub fn running_ids(&self) -> Vec<String> {
        self.finishing
            .iter()
            .chain(&self.active)
            .map(|a| a.id.clone())
            .collect()
    }
    fn job(&self, id: &str) -> Option<&Running> {
        self.finishing
            .iter()
            .chain(&self.active)
            .find(|a| a.id == id)
    }
    fn job_mut(&mut self, id: &str) -> Option<&mut Running> {
        self.finishing
            .iter_mut()
            .chain(&mut self.active)
            .find(|a| a.id == id)
    }
    pub fn running(&self, id: &str) -> bool {
        self.job(id).is_some()
    }
    pub fn can_start(&self) -> bool {
        self.active
            .as_ref()
            .is_none_or(|a| a.released && self.finishing.is_none())
    }
    pub fn release_split(&mut self, id: &str) -> bool {
        if self.overlap
            && let Some(a) = self.active.as_mut()
            && a.id == id
            && matches!(a.phase, Save | Parts)
        {
            a.released = true;
            return true;
        }
        false
    }
    // A mix has a separate progress indicator only while transcription is
    // in the foreground. Otherwise the mix step becomes the main stage.
    pub fn advance_mix(&mut self, step: MixStage) -> bool {
        if let Some(current) = &mut self.mix_stage {
            *current = step;
            true
        } else {
            false
        }
    }
    #[cfg(test)]
    pub fn clear(&mut self) {
        self.active = None;
        self.finishing = None;
        self.matching = false;
        self.mix_stage = None;
    }
    pub fn finish(&mut self, id: &str, success: bool) {
        self.finish_at(id, success, Instant::now());
    }
    fn finish_at(&mut self, id: &str, success: bool, at: Instant) {
        self.matched.remove(id);
        let job = if self.finishing.as_ref().is_some_and(|a| a.id == id) {
            self.finishing.take()
        } else if self.active.as_ref().is_some_and(|a| a.id == id) {
            self.matching = false;
            self.mix_stage = None;
            self.active.take()
        } else {
            None
        };
        if success && let Some(job) = job {
            let observed = self.lead_service(&job).filter(|_| job.backing_secs > 0.);
            self.train(job, at);
            if let Some(rate) = observed {
                self.last_split = Some((at, self.rates.split_gpu, rate));
            }
        }
    }
    pub fn stage(&mut self, id: &str, phase: Phase, duration: f64) {
        self.event(id, phase, duration, 0., Instant::now())
    }
    // The early WAV is renamed into workspace during startup. Retain the
    // completed step while that handoff removes it from the cache directory.
    pub fn reserve(&mut self, s: &Song, predecoded: bool) {
        debug_assert!(self.can_start() && !self.running(&s.id));
        // Keep the pace used for this row while it was waiting through
        // the handoff, even once the earlier mix leaves the running list.
        let slowdown = self
            .active
            .as_ref()
            .and_then(|a| self.lead_service(a))
            .map_or_else(|| self.last_slowdown(), |rate| self.slowdown(rate));
        if self.active.is_some() {
            self.finishing = self.active.take();
        }
        self.stage(&s.id, Decode, s.duration);
        if let Some(active) = &mut self.active {
            active.predecoded = predecoded;
            active.catalog = s.external_id.is_some() && crate::worker::transcribe();
            active.initial_slowdown = slowdown;
        }
    }
    pub fn decoding_ahead(&mut self, id: Option<String>) {
        self.decode_started = id.as_ref().map(|_| Instant::now());
        self.decoding = id;
    }

    pub fn worker_start(&mut self, id: &str, phase: Phase, reused: bool) {
        if let Some(a) = self.job_mut(id) {
            match phase {
                Lead => a.split_reused = Some(reused),
                Parts => a.parts_reused = Some(reused),
                Transcribe => a.speech_reused = Some(reused),
                _ => {}
            }
        }
    }

    // The final window comes before WAV output. Stop the service clock
    // here, before waiting for a lyric lookup or a previous publisher.
    pub fn split_done(&mut self, id: &str) {
        if let Some(a) = self.job_mut(id) {
            if a.phase == Backing && a.fraction >= 1. {
                a.backing_secs = a.since.elapsed().as_secs_f64();
            }
            a.split_done = true;
        }
    }

    pub fn split(&mut self, id: &str, lead: bool, done: usize, total: usize) {
        self.event(
            id,
            if lead { Lead } else { Backing },
            0.,
            done as f64 / total as f64,
            Instant::now(),
        )
    }
    fn event(&mut self, id: &str, phase: Phase, duration: f64, fraction: f64, at: Instant) {
        if !self.running(id) {
            self.active = Some(Running::new(id, phase, at));
        }
        let a = self.job_mut(id).unwrap();
        if duration > 0. {
            a.duration = duration;
        }
        if a.phase != phase {
            let elapsed = at.duration_since(a.since).as_secs_f64();
            if a.fraction >= 1. {
                match a.phase {
                    Lead => a.lead_secs = elapsed,
                    Backing if !a.split_done => a.backing_secs = a.measured_at.min(elapsed),
                    _ => {}
                }
            }
            // Transcription and mix processing start together. Keep the
            // shared start time even if transcription finishes first.
            if !matches!(a.phase, Transcribe | Save | Parts) {
                a.since = at;
            }
            a.first_window = None;
            a.phase = phase;
        }
        a.transcribed |= phase == Transcribe;
        a.fraction = fraction.clamp(0., 1.);
        a.measured_at = at.duration_since(a.since).as_secs_f64();
        if matches!(phase, Lead | Backing) && fraction > 0. && a.first_window.is_none() {
            a.first_window = Some((a.fraction, a.measured_at));
        }
        // The last lead window ends before the first backing progress report.
        if phase == Lead && fraction >= 1. {
            self.event(id, Backing, duration, 0., at);
        }
    }

    #[cfg(test)]
    fn estimate(
        &self,
        s: &Song,
        decoded: bool,
        needs_text: bool,
        at: Instant,
    ) -> (f64, u8, Option<f64>, Option<f64>) {
        let f = Timeline::warm().forecast(self, s, decoded, 0., needs_text, at);
        (f.ready, f.progress, f.stage, f.rate)
    }

    // Incoming rows are newest first (createdAt DESC, rowid DESC). Walk them
    // backwards to match Library::next, preserving an in-flight job ahead of retries.
    pub fn project(
        &mut self,
        rows: &mut [Row],
        source_exists: impl Fn(&Song) -> bool,
        decoded_exists: impl Fn(&Song) -> bool,
        transcribe: bool,
        workers: &Workers,
    ) {
        self.project_on(
            rows,
            source_exists,
            decoded_exists,
            transcribe,
            Timeline::new(workers),
        );
    }

    fn project_on(
        &mut self,
        rows: &mut [Row],
        source_exists: impl Fn(&Song) -> bool,
        decoded_exists: impl Fn(&Song) -> bool,
        transcribe: bool,
        mut timeline: Timeline,
    ) {
        let now = Instant::now();
        timeline.recent_slowdown = self.last_slowdown();
        // A failed catalog upload can be retried from its retained source.
        // Check the placeholder's length only. Listing jobs must never hydrate audio.
        for row in rows.iter_mut() {
            row.song.has_source = matches!(row.song.status.as_str(), "failed" | "processing")
                .then(|| source_exists(&row.song));
        }
        let mut jobs: Vec<_> = rows
            .iter_mut()
            .rev()
            .filter(|row| row.song.status == "processing")
            .collect();
        // Stable sort leaves all unpromoted jobs in their original FIFO order.
        jobs.sort_by_key(|row| {
            (
                row.song.retry.as_ref().map(|r| r.retry_at),
                std::cmp::Reverse(row.priority),
            )
        });
        let mut running = 0;
        for id in self.running_ids() {
            if let Some(n) = jobs.iter().position(|row| row.song.id == id) {
                jobs[running..=n].rotate_right(1);
                running += 1;
            }
        }
        // All running transfers occupy slots, even if a newer priority has
        // moved a different song ahead of them. Model each later transfer in
        // the first available slot, independently of the separation and finishing stages.
        let retrieval = self.rates.rate("download", RETRIEVAL_SECONDS);
        let remaining = |id: &str, started: &Instant| {
            let elapsed = now.duration_since(*started).as_secs_f64();
            timeline::transfer_remaining(
                retrieval,
                elapsed,
                self.download_progress.get(id).copied(),
            )
        };
        let mut slots: Vec<_> = self
            .downloads
            .iter()
            .map(|(id, t)| remaining(id, t))
            .collect();
        slots.resize(slots.len().max(crate::worker::download_limit()), 0.);
        let decode_left = self.decoding.as_ref().map(|_| {
            let elapsed = self
                .decode_started
                .map_or(0., |t| now.duration_since(t).as_secs_f64());
            (self.rates.rate("decode", 0.5) - elapsed).max(0.1)
        });
        timeline.decode = decode_left.unwrap_or_default();
        let retry_clock = crate::library::now();
        let mut probing_local_file = false;
        for (index, row) in jobs.into_iter().enumerate() {
            let has_source = row.song.has_source == Some(true);
            // Uploaded files have no duration until FFmpeg probes them.
            // Avoid flashing a guessed 200 s track through the whole queue.
            probing_local_file |= row.song.duration <= 0.
                && (has_source || row.song.external_id.is_none())
                && retry_clock.saturating_sub(row.song.created_at) < 3000;
            let active = self.job(&row.song.id);
            let downloading = self.downloads.get(&row.song.id);
            let download_progress =
                downloading.and_then(|_| self.download_progress.get(&row.song.id).copied());
            let decoding = self.decoding.as_ref() == Some(&row.song.id);
            let has_decoded = active.is_some_and(|a| a.predecoded || a.phase != Decode)
                || decoded_exists(&row.song);
            if active.is_some() || downloading.is_some() || decoding {
                row.song.retry = None;
            }
            let mut available = row.song.retry.as_ref().map_or(0., |r| {
                r.retry_at.saturating_sub(retry_clock) as f64 / 1000.
            });
            let transfer = downloading.map(|t| {
                timeline::transfer_remaining(
                    retrieval,
                    now.duration_since(*t).as_secs_f64(),
                    download_progress,
                )
            });
            if active.is_none() {
                row.song.stage = if downloading.is_some() {
                    "Retrieving audio"
                } else if decoding {
                    "Reading audio"
                } else {
                    "Queued"
                }
                .into();
                if !has_source && row.song.external_id.is_some() {
                    if let Some(left) = transfer {
                        available = left;
                    } else if let Some(slot) = slots.iter_mut().min_by(|a, b| a.total_cmp(b)) {
                        *slot = slot.max(available) + retrieval;
                        available = *slot;
                    }
                }
            } else if row.song.stage == "Queued" {
                row.song.stage = "Starting".into();
            }
            let lyrics_stage = if row.song.has_lyrics {
                "ready"
            } else if row.song.instrumental {
                "instrumental"
            } else if self.matching_ahead.as_ref() == Some(&row.song.id) {
                "matching"
            } else if let Some(a) = active {
                match a.phase {
                    Transcribe => "transcribing",
                    Save | Parts => "unavailable",
                    _ if self.matching => "matching",
                    Lead | Backing if !transcribe => "unavailable",
                    _ => "pending",
                }
            } else {
                "pending"
            };
            if decoding {
                available = decode_left.unwrap_or_default();
            }
            let Forecast {
                ready,
                progress: active_progress,
                stage,
                rate: progress_rate,
            } = timeline.forecast(
                self,
                &row.song,
                has_decoded || decoding,
                available,
                transcribe,
                now,
            );
            let stage_eta_seconds =
                stage
                    .or(transfer)
                    .or(if decoding { decode_left } else { None });
            let mut progress = if active.is_some() {
                active_progress
            } else if has_decoded {
                7
            } else if decoding {
                6
            } else if has_source {
                5
            } else {
                download_progress.unwrap_or(0).div_ceil(20)
            };
            let mix_stage = active.filter(|a| a.phase == Transcribe).and(self.mix_stage);
            let lyrics_draft = active.is_some_and(|a| a.transcribed);
            if let Some(a) = self.job_mut(&row.song.id) {
                // A fallback or an overlapping task can change the remaining
                // budget, but a completed portion must never move backwards.
                progress = progress.max(a.reported);
                a.reported = progress;
            }
            row.estimate = Some(Projection {
                lyrics_stage,
                mix_stage,
                lyrics_draft: row.song.has_lyrics && lyrics_draft,
                has_decoded,
                download_progress,
                eta_seconds: (!probing_local_file).then_some(ready.round().max(1.) as u64),
                stage_eta_seconds,
                progress_rate,
                progress,
                processing_position: index + 1,
                can_prioritize: row.song.retry.is_none() && index > running,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn song(id: &str) -> Song {
        Song {
            id: id.to_owned(),
            status: "processing".into(),
            duration: 130.,
            has_lyrics: true,
            ..Default::default()
        }
    }
    // Keep the original measured 40s / 26s fixture independent of the
    // bootstrap rates used for new servers.
    fn reference() -> Estimator {
        Estimator {
            overlap: false,
            lead: 40. / 130.,
            backing: 26. / 130.,
            ..Estimator::default()
        }
    }
    #[test]
    fn accelerator_budgets_are_independent() {
        let cpu = Estimator::with_acceleration(false, false);
        let split = Estimator::with_acceleration(true, false);
        let both = Estimator::with_acceleration(true, true);
        assert_eq!(cpu.typical, Estimator::default().typical);
        assert!(split.lead < cpu.lead && split.backing < cpu.backing);
        assert_eq!(split.transcription, cpu.transcription);
        assert!(both.transcription < split.transcription);
        assert!(both.typical < split.typical && split.typical < cpu.typical);
    }
    #[test]
    fn learns_split_and_keeps_percent_across_passes() {
        let mut e = reference();
        let s = song("one");
        let t = Instant::now();
        let after = |n| t + std::time::Duration::from_secs(n);
        e.event("one", Decode, 130., 0., after(8));
        e.event("one", Lead, 130., 0., after(10));
        e.event("one", Lead, 130., 0.5, after(30));
        let (left, p, stage, _) = e.estimate(&s, true, true, after(30));
        assert_eq!(stage, Some(20.));
        assert_eq!(e.estimate(&s, true, true, after(31)).2, Some(19.));
        assert_eq!(left.round(), 53.);
        assert_eq!(p, 32);
        e.event("one", Lead, 130., 1., after(50));
        e.event("one", Backing, 130., 0.5, after(63));
        let (left, p2, stage, _) = e.estimate(&s, true, true, after(63));
        assert_eq!(stage, Some(13.));
        assert_eq!(left.round(), 20.);
        assert!(p2 > p);
        e.event("one", Backing, 130., 1., after(90));
        e.event("one", Save, 130., 0., after(90));
        assert_eq!(e.backing, 26. / 130.);
        e.finish_at("one", true, after(97));
        assert!(e.backing > 26. / 130.);
    }
    #[test]
    fn instrumental_queue_omits_speech_and_parts_from_remaining_work() {
        let mut e = reference();
        let mut s = song("music");
        s.has_lyrics = false;
        let t = Instant::now();
        e.event("music", Save, s.duration, 0., t);
        let normal = e.estimate(&s, true, true, t).0;
        s.instrumental = true;
        let remaining = e.estimate(&s, true, true, t).0;
        assert!(remaining > 0. && remaining < normal);
        let mut rows = [Row {
            song: s,
            priority: 0,
            draft: false,
            estimate: None,
        }];
        e.project_on(&mut rows, |_| true, |_| true, true, Timeline::warm());
        assert_eq!(
            serde_json::to_value(&rows).unwrap()[0]["lyricsStage"],
            "instrumental"
        );
    }

    #[test]
    fn serial_queue_includes_active_and_skips_ready() {
        let mut e = reference();
        let mut rows: Vec<_> = ["latest", "playing", "done", "retry"]
            .into_iter()
            .map(|id| Row {
                song: song(id),
                priority: 0,
                draft: false,
                estimate: None,
            })
            .collect();
        rows[2].song.status = "ready".into();
        e.stage("playing", Lead, 130.);
        e.project_on(&mut rows, |_| false, |_| false, false, Timeline::warm());
        assert!(rows[2].estimate.is_none());
        let json = serde_json::to_value(&rows).unwrap();
        assert_eq!(json[1]["etaSeconds"], 73);
        assert!(json[1]["stageEtaSeconds"].as_f64().unwrap() <= 40.);
        assert!(json[0].get("stageEtaSeconds").is_none());
        assert_eq!(json[1]["processingPosition"], 1);
        assert_eq!(json[1]["lyricsStage"], "ready");
        assert!(json[2].get("progress").is_none());
        // With serial separation, decoding can still finish while the first song runs.
        for (index, pos, sec) in [(1, 1, 73), (3, 2, 146), (0, 3, 219)] {
            let r = rows[index].estimate.as_ref().unwrap();
            assert_eq!(r.processing_position, pos);
            assert_eq!(r.eta_seconds, Some(sec));
        }
        assert!(
            !serde_json::to_string(&rows[1].song)
                .unwrap()
                .contains("etaSeconds")
        );
    }
    #[test]
    fn overlap_publishes_separate_clocks_and_keeps_a_serial_finish_lane() {
        let mut e = reference();
        e.overlap = true;
        let mut rows = ["four", "three", "two", "one"].map(|id| Row {
            song: song(id),
            priority: 0,
            draft: false,
            estimate: None,
        });
        e.reserve(&rows[3].song, true);
        e.stage("one", Lead, 130.);
        assert!(!e.release_split("one"));
        assert!(!e.can_start());
        e.project_on(&mut rows, |_| true, |_| true, true, Timeline::warm());
        // 66 s splitting + 7 s finishing. The second split starts at 66 s.
        assert_eq!(rows[3].estimate.as_ref().unwrap().eta_seconds, Some(73));
        assert_eq!(rows[2].estimate.as_ref().unwrap().eta_seconds, Some(139));
        e.stage("one", Transcribe, 130.);
        assert!(!e.release_split("one"));
        e.stage("one", Save, 130.);
        assert!(e.release_split("one"));
        assert!(e.can_start());
        e.reserve(&rows[2].song, true);
        e.stage("two", Lead, 130.);
        e.stage("one", Parts, 130.);
        assert!(!e.can_start());
        rows[0].priority = 1;
        e.project_on(&mut rows, |_| true, |_| false, true, Timeline::warm());
        assert_eq!(e.running_ids(), ["one", "two"]);
        let first = rows[3].estimate.as_ref().unwrap();
        let second = rows[2].estimate.as_ref().unwrap();
        assert_eq!(first.processing_position, 1);
        assert_eq!(second.processing_position, 2);
        assert!(!first.can_prioritize && !second.can_prioritize);
        assert!(!rows[0].estimate.as_ref().unwrap().can_prioritize);
        assert!(rows[1].estimate.as_ref().unwrap().can_prioritize);
        assert!(first.progress > second.progress);
        assert_eq!(first.eta_seconds, Some(7));
        assert_eq!(second.eta_seconds, Some(73));
        e.finish("one", true);
        assert_eq!(e.foreground(), Some("two"));
        assert!(!e.can_start());
        e.stage("two", Save, 130.);
        assert!(e.release_split("two"));
        e.finish("two", true);
        assert!(e.running_ids().is_empty());
        let mut serial = reference();
        serial.stage("one", Save, 130.);
        assert!(!serial.release_split("one"));
        assert!(!serial.can_start());
    }

    #[test]
    fn a_short_split_cannot_pass_an_unfinished_mix() {
        let mut e = reference();
        e.overlap = true;
        let mut rows = ["third", "short", "first"].map(|id| Row {
            song: song(id),
            priority: 0,
            draft: false,
            estimate: None,
        });
        rows[1].song.duration = 1.;
        rows[2].song.duration = 520.;
        e.stage("first", Save, 520.);
        assert!(e.release_split("first"));
        e.reserve(&rows[1].song, true);
        e.stage("short", Lead, 1.);
        e.project_on(&mut rows, |_| true, |_| true, true, Timeline::warm());
        // First mix takes 28 s. The third split starts when the short
        // song enters mixing at 28 s, even though its split took only 3 s.
        assert_eq!(rows[2].estimate.as_ref().unwrap().eta_seconds, Some(28));
        assert_eq!(rows[1].estimate.as_ref().unwrap().eta_seconds, Some(29));
        assert_eq!(rows[0].estimate.as_ref().unwrap().eta_seconds, Some(101));
    }

    #[test]
    fn transcribed_lyrics_keep_their_stage_order_during_save() {
        let mut e = Estimator::default();
        let mut rows = [Row {
            song: song("one"),
            priority: 0,
            draft: false,
            estimate: None,
        }];
        e.stage("one", Lead, 130.);
        e.project_on(&mut rows, |_| true, |_| false, true, Timeline::warm());
        assert!(!rows[0].estimate.as_ref().unwrap().lyrics_draft);
        rows[0].song.has_lyrics = false;
        e.stage("one", Transcribe, 130.);
        rows[0].song.has_lyrics = true;
        for phase in [Save, Parts] {
            e.stage("one", phase, 130.);
            e.project_on(&mut rows, |_| true, |_| false, true, Timeline::warm());
            assert!(rows[0].estimate.as_ref().unwrap().lyrics_draft);
        }
    }
    #[test]
    fn prefetch_overlaps_without_charging_twice() {
        let mut e = reference();
        let mut rows: Vec<_> = ["next", "playing"]
            .into_iter()
            .map(|id| Row {
                song: song(id),
                priority: 0,
                draft: false,
                estimate: None,
            })
            .collect();
        rows[0].song.external_id = Some("testvideo00".into());
        e.stage("playing", Lead, 130.);
        e.downloads.insert("next".into(), Instant::now());
        e.project_on(&mut rows, |_| false, |_| false, false, Timeline::warm());
        assert_eq!(rows[0].song.stage, "Retrieving audio");
        assert_eq!(rows[0].estimate.as_ref().unwrap().eta_seconds, Some(146));
        assert_eq!(rows[0].song.has_source, Some(false));
        e.downloads.clear();
        e.project_on(&mut rows, |_| true, |_| false, false, Timeline::warm());
        assert_eq!(rows[0].song.stage, "Queued");
        assert_eq!(rows[0].estimate.as_ref().unwrap().eta_seconds, Some(146));
        assert_eq!(rows[0].song.has_source, Some(true));
    }
    #[test]
    fn parallel_stages_reserve_progress_and_share_transfer_time() {
        let mut e = reference();
        let mut rows = ["second", "first"].map(|id| Row {
            song: Song {
                external_id: Some("testvideo00".into()),
                has_lyrics: false,
                ..song(id)
            },
            priority: 0,
            draft: false,
            estimate: None,
        });
        for id in ["first", "second"] {
            e.downloads.insert(id.into(), Instant::now());
        }
        e.matching_ahead = Some("second".into());
        e.download_progress.insert("second".into(), 60);
        e.project_on(&mut rows, |_| false, |_| false, false, Timeline::warm());
        let json = serde_json::to_value(&rows).unwrap();
        assert_eq!(json[0]["stage"], "Retrieving audio");
        assert_eq!(json[0]["lyricsStage"], "matching");
        assert_eq!(json[0]["downloadProgress"], 60);
        assert_eq!(json[0]["progress"], 3);
        assert_eq!(json[0]["canPrioritize"], true);
        assert_eq!(json[1]["canPrioritize"], false);
        // Both downloads overlap. The second ETA charges just one transfer.
        assert!((154..=155).contains(&json[0]["etaSeconds"].as_u64().unwrap()));
        e.downloads.remove("second");
        e.decoding = Some("second".into());
        e.project_on(
            &mut rows,
            |s| s.id == "second",
            |_| false,
            false,
            Timeline::warm(),
        );
        assert_eq!(rows[0].song.stage, "Reading audio");
        let p = rows[0].estimate.as_ref().unwrap();
        assert_eq!(p.download_progress, None);
        assert_eq!(p.progress, 6);
        assert!(p.can_prioritize && !p.has_decoded);
        assert_eq!(rows[0].song.has_source, Some(true));
        e.decoding = None;
        rows[0].priority = 1;
        e.project_on(
            &mut rows,
            |s| s.id == "second",
            |s| s.id == "second",
            false,
            Timeline::warm(),
        );
        assert_eq!(rows[0].song.stage, "Queued");
        let p = rows[0].estimate.as_ref().unwrap();
        assert!(p.has_decoded && !p.can_prioritize);
        assert_eq!(p.progress, 7);
        assert_eq!(p.eta_seconds, Some(73));
        e.reserve(&rows[0].song, true);
        assert!(!e.can_decode_ahead());
        for phase in [Decode, Lead] {
            e.stage("second", phase, 130.);
            e.project_on(
                &mut rows,
                |s| s.id == "second",
                |_| false,
                false,
                Timeline::warm(),
            );
            let p = rows[0].estimate.as_ref().unwrap();
            assert!(p.has_decoded && p.progress >= 7);
            assert_eq!(p.lyrics_stage, "matching");
            assert!(!rows[1].estimate.as_ref().unwrap().can_prioritize);
        }
        assert!(e.can_decode_ahead());
        e.clear();
        assert!(e.downloads.contains_key("first"));
    }
    #[test]
    fn missing_lyrics_and_duration() {
        let e = reference();
        let mut s = song("one");
        let t = Instant::now();
        let (base, _, _, _) = e.estimate(&s, true, true, t);
        s.has_lyrics = false;
        assert!(e.estimate(&s, true, true, t).0 > base + 10.);
        s.duration = 0.;
        assert!(e.estimate(&s, true, false, t).0 > 100.);
    }

    #[test]
    fn overlapping_mix_and_transcription_share_one_clock_and_one_budget() {
        let mut e = Estimator::default();
        let mut s = song("one");
        s.has_lyrics = false;
        let t = Instant::now();
        let after = |n| t + std::time::Duration::from_secs(n);
        // Warm worker. 25 + 17 + max(26, 1 + 6). No fresh model load.
        assert_eq!(e.estimate(&s, true, true, t).0, 68.);
        e.event("one", Transcribe, 130., 0., t);
        let (left, p, _, _) = e.estimate(&s, true, true, after(2));
        assert_eq!(left, 24.);
        s.has_lyrics = true;
        e.event("one", Parts, 130., 0., after(2));
        let (left, next, _, _) = e.estimate(&s, true, true, after(2));
        assert_eq!(left, 5.);
        assert!(next >= p);
        // The inverse case: faster transcription must still leave time for mixing.
        let mut e = Estimator {
            transcription: 0.01,
            ..Estimator::default()
        };
        e.event("one", Transcribe, 130., 0., t);
        assert_eq!(e.estimate(&s, true, true, after(1)).0, 6.);
    }

    #[test]
    fn only_complete_successful_passes_train_the_queue() {
        let mut e = Estimator::default();
        let t = Instant::now();
        let after = |n| t + std::time::Duration::from_secs(n);
        let rates = |e: &Estimator| (e.lead, e.backing, e.transcription, e.typical);
        let initial = rates(&e);
        let mut future = song("later");
        future.external_id = Some("testvideo00".into());
        future.has_lyrics = false;
        let pending = |e: &Estimator| e.estimate(&future, false, true, t).0;
        assert_eq!(pending(&e), 65.5);
        // Decoding doesn't resolve a catalog lookup. A confirmed miss does.
        assert_eq!(e.estimate(&future, true, true, t).0, 65.);
        e.matched.insert(future.id.clone());
        assert_eq!(e.estimate(&future, true, true, t).0, 68.);
        e.matched.clear();
        for (resume, success) in [(true, true), (false, false), (false, true)] {
            e.event("one", Lead, 130., 0., t);
            if resume {
                e.event("one", Backing, 130., 0., after(1));
            } else {
                e.event("one", Lead, 130., 1., after(30));
            }
            e.event("one", Backing, 130., 1., after(50));
            e.event("one", Transcribe, 130., 0., after(50));
            assert_eq!(rates(&e), initial);
            e.sample("one", Transcribe, 45.);
            e.finish_at("one", success, after(95));
            assert_eq!(e.foreground(), None);
            if resume || !success {
                assert_eq!(rates(&e), initial);
            }
        }
        // Transcription was still the last foreground phase on completion.
        assert!(e.transcription > initial.2);
        assert!(pending(&e) > 65.5 && pending(&e) < 68.);
        let trained = rates(&e);
        e.event("two", Decode, 130., 0., t);
        e.event("two", Transcribe, 130., 0., after(1));
        e.finish_at("two", true, after(100));
        assert_eq!(rates(&e), trained);
    }

    #[test]
    fn mix_stage_is_scoped_to_the_active_recording_and_cleared_on_failure() {
        let mut e = Estimator::default();
        let mut rows = ["later", "one"].map(|id| Row {
            song: song(id),
            priority: 0,
            draft: false,
            estimate: None,
        });
        e.stage("one", Transcribe, 130.);
        for (stage, label) in [
            (MixStage::Saving, "saving"),
            (MixStage::Parts, "parts"),
            (MixStage::Done, "done"),
        ] {
            e.mix_stage = Some(stage);
            e.project_on(&mut rows, |_| true, |_| true, true, Timeline::warm());
            let json = serde_json::to_value(&rows).unwrap();
            assert_eq!(json[1]["mixStage"], label);
            assert!(json[0].get("mixStage").is_none());
        }
        e.finish("one", false);
        assert!(e.mix_stage.is_none());
    }
}
