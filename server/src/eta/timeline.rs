//! All lane times are seconds from this poll. Only the time spent on a
//! recording counts towards its progress. Waiting for another lane does not.
use super::{Estimator, Phase::*, Running, Song, Workers};
use crate::models::Window;
use std::time::Instant;

pub(super) struct Forecast {
    pub ready: f64,
    pub progress: u8,
    pub stage: Option<f64>,
    pub rate: Option<f64>,
}

#[derive(Default)]
pub(super) struct Timeline {
    pub decode: f64,
    split: f64,
    publish: f64,
    pub(super) recent_slowdown: f64,
    possible_drafts: Vec<(f64, f64)>,
    separator: Window,
    singer: Window,
    whisper: Window,
}

pub(super) fn transfer_remaining(budget: f64, elapsed: f64, percent: Option<u8>) -> f64 {
    let prior = (budget - elapsed).max(0.5);
    let Some(percent @ 5..=100) = percent else {
        return prior;
    };
    let fraction = f64::from(percent) / 100.;
    let observed = elapsed * (1. - fraction) / fraction;
    // The first bytes often arrive in a burst, after a long connection setup.
    let confidence = (fraction * 2.).min(1.) * (elapsed / 0.5).min(1.);
    (prior + confidence * (observed - prior)).max(0.1)
}

// The occupied worker's snapshot looks warm even on its first call.
// Prefer the actual acquisition for that job. For a future call test
// whether the previous job will still be resident at its projected start.
fn startup(worker: Window, start: f64, reused: Option<bool>, cost: f64) -> f64 {
    if reused.unwrap_or(worker.idle > 0. && worker.warm_for > start) {
        0.
    } else {
        cost
    }
}

impl Estimator {
    pub(super) fn lead_service(&self, a: &Running) -> Option<f64> {
        let gpu = a.split_device.unwrap_or(self.rates.split_gpu);
        if a.split_retry || gpu != self.rates.split_gpu || a.duration < 30. || a.lead_secs <= 0. {
            return None;
        }
        let setup = if a.split_reused == Some(false) {
            self.rates.load(Lead, gpu)
        } else {
            0.
        };
        Some((a.lead_secs - setup).max(0.) / a.duration)
    }

    pub(super) fn slowdown(&self, rate: f64) -> f64 {
        0.65 * (rate / self.lead - 1.).clamp(-0.25, 0.35)
    }

    pub(super) fn last_slowdown(&self) -> f64 {
        match self.last_split {
            Some((at, gpu, rate)) if gpu == self.rates.split_gpu => {
                self.slowdown(rate) * (1. - at.elapsed().as_secs_f64() / 60.).max(0.)
            }
            _ => 0.,
        }
    }
}

impl Running {
    // Fit throughput between positive reports. Process launch, model setup
    // and filling the inference pipeline only happen before the first one.
    fn windows(&self, budget: f64, setup: f64, elapsed: f64) -> (f64, f64) {
        if self.fraction >= 1. || self.split_done {
            return (0., 0.);
        }
        let Some((first, time)) = self.first_window else {
            return ((budget + setup - elapsed).max(0.25 * budget), 1.);
        };
        let span = self.fraction - first;
        let mut service = budget;
        if span > 0. && self.measured_at > time {
            let observed = (self.measured_at - time) / span;
            let weight = (span * 3.).min(1.);
            service += weight * (observed.clamp(budget * 0.25, budget * 6.) - budget);
        }
        let left = service * (1. - self.fraction);
        let since = (elapsed - self.measured_at).max(0.);
        ((left - since).max(left * 0.12), budget / service)
    }
}

struct Separation {
    service: f64,
    setup: f64,
    work: f64,
    left: f64,
    stage: Option<f64>,
    speed: f64,
}

impl Timeline {
    fn separation(
        &mut self,
        e: &Estimator,
        job: Option<&Running>,
        d: f64,
        start: f64,
        elapsed: f64,
    ) -> Separation {
        let r = &e.rates;
        let split_gpu = job.and_then(|a| a.split_device).unwrap_or(r.split_gpu);
        let (lead, backing) = if job.is_some_and(|a| a.split_retry) {
            (
                r.rate("lead.cpu", 25. / 130.),
                r.rate("backing.cpu", 17. / 130.),
            )
        } else {
            (e.lead, e.backing)
        };
        // Carry only a bounded part of sustained, current throughput
        // into the next few jobs. Never rewrite their stored device rates.
        let scale = if job.is_none() {
            let ratio = 1. + self.recent_slowdown;
            self.recent_slowdown *= 0.7;
            ratio
        } else {
            1. + job
                .filter(|a| !a.split_retry && split_gpu == r.split_gpu)
                .map_or(0., |a| a.initial_slowdown)
        };
        let lead = (lead * d * scale).max(1.7);
        let backing = (backing * d * scale).max(1.1);
        let setup = startup(
            self.separator,
            start,
            job.and_then(|a| a.split_reused),
            r.load(Lead, split_gpu),
        );
        let mut stage = None;
        let mut speed = 1.;
        let mut split_left = lead + setup + backing;
        let mut work = 0.;
        if let Some(a) = job {
            if let Some(rate) = e.lead_service(a) {
                self.recent_slowdown = e.slowdown(rate);
            } else if !a.split_retry && split_gpu == r.split_gpu {
                self.recent_slowdown = a.initial_slowdown * 0.7;
            }
            match a.phase {
                Lead | Backing => {
                    let is_lead = a.phase == Lead;
                    let (budget, delay) = if is_lead {
                        (lead, setup)
                    } else {
                        (backing, 0.)
                    };
                    let (left, pace) = a.windows(budget, delay, elapsed);
                    stage = Some(left);
                    split_left = left;
                    if is_lead {
                        // Only sustained differences in per-window speed
                        // carry into the next model, never its launch time.
                        let scale = if pace > 0. {
                            1. + 0.5 * (1. / pace - 1.)
                        } else {
                            1.
                        };
                        split_left += backing * scale;
                        if !a.split_retry && d >= 30. && split_gpu == r.split_gpu && pace > 0. {
                            let confidence = (a.fraction * 3.).min(1.);
                            let trend = e.slowdown(lead / (d * pace));
                            self.recent_slowdown += confidence * (trend - self.recent_slowdown);
                        }
                    }
                    work = if is_lead {
                        delay.min(elapsed) + lead * a.fraction
                    } else {
                        lead + setup + backing * a.fraction
                    };
                    speed = pace;
                }
                Transcribe | Save | Parts => {
                    split_left = 0.;
                    work = lead + setup + backing;
                }
                _ => {}
            }
        }
        Separation {
            service: lead + backing,
            setup,
            work,
            left: split_left,
            stage,
            speed,
        }
    }

    pub fn new(workers: &Workers) -> Self {
        Self {
            separator: workers.split.window(),
            singer: workers.parts.window(),
            whisper: workers.speech.window(),
            ..Self::default()
        }
    }

    #[cfg(test)]
    pub(super) fn warm() -> Self {
        let w = Window {
            idle: 1800.,
            warm_for: 1800.,
        };
        Self {
            separator: w,
            singer: w,
            whisper: w,
            ..Self::default()
        }
    }

    pub fn forecast(
        &mut self,
        e: &Estimator,
        s: &Song,
        decoded: bool,
        available: f64,
        transcribe: bool,
        now: Instant,
    ) -> Forecast {
        let job = e.job(&s.id);
        let phase = job.map(|a| a.phase);
        let elapsed = job.map_or(0., |a| now.duration_since(a.since).as_secs_f64());
        let d = if s.duration > 0. { s.duration } else { 200. };
        let r = &e.rates;
        let mut stage = None;
        let mut prep = available;
        if !decoded {
            let decode = r.rate("decode", 0.5);
            if phase == Some(Decode) {
                let left = (decode - elapsed).max(0.1);
                stage = Some(left);
                self.decode = self.decode.max(left);
            } else {
                self.decode = self.decode.max(prep) + decode;
            }
            prep = self.decode;
        }
        let start = self.split.max(prep);
        let split = self.separation(e, job, d, start, elapsed);
        let in_post = matches!(phase, Some(Transcribe | Save | Parts));
        let split_end = start + split.left;
        if !in_post && !job.is_some_and(|a| a.split_done) {
            self.separator.warm_for = split_end + self.separator.idle;
        }
        // A short split can finish before the preceding mix. Its speech
        // and encoding both have to wait for the publication lock.
        let post = self.publish.max(split_end);
        let age = if in_post { elapsed } else { 0. };
        let parts_gpu = job.and_then(|a| a.parts_device).unwrap_or(r.parts_gpu);
        let save = job
            .and_then(|a| a.save_secs)
            .unwrap_or((d * r.rate("encode", 1. / 130.)).max(0.2));
        let parts_start = post + (save - age).max(0.);
        let warm_parts = (d * r.parts_rate(Some(parts_gpu))).clamp(0.5, 25.);
        let parts = job.and_then(|a| a.parts_secs).unwrap_or_else(|| {
            if s.instrumental {
                return 0.;
            }
            (warm_parts
                + startup(
                    self.singer,
                    parts_start,
                    job.and_then(|a| a.parts_reused),
                    r.load(Parts, parts_gpu),
                ))
            .min(25.)
        });
        let mix_done = job.is_some_and(|a| a.parts_secs.is_some())
            || (phase == Some(Transcribe) && e.mix_stage == Some(super::MixStage::Done));
        let mix_left = if mix_done {
            0.
        } else if in_post {
            if job.is_some_and(|a| a.save_secs.is_none())
                && (phase == Some(Save) || e.mix_stage == Some(super::MixStage::Saving))
            {
                (save - age).max(0.1) + parts
            } else {
                (save + parts - age).max(0.1)
            }
        } else {
            save + parts
        };
        if !mix_done && !s.instrumental {
            self.singer.warm_for = post + mix_left + self.singer.idle;
        }

        let speech_gpu = job.and_then(|a| a.speech_device).unwrap_or(r.speech_gpu);
        let speech = if job.is_some_and(|a| a.speech_retry) {
            r.speech_rate(false, 0.20)
        } else {
            e.transcription
        };
        let speech_run = (speech * d).max(0.4);
        let restart = job
            .and_then(|a| {
                a.speech_restart
                    .map(|t| t.duration_since(a.since).as_secs_f64())
            })
            .unwrap_or(0.);
        // Pending lookups may still hit. Discount repeated startup by the
        // probability that any earlier draft will leave this worker warm.
        self.possible_drafts.retain(|(until, _)| *until > post);
        let cold = self
            .possible_drafts
            .iter()
            .map(|(_, p)| 1. - p)
            .product::<f64>();
        let speech_total = speech_run
            + restart
            + cold
                * startup(
                    self.whisper,
                    post,
                    job.and_then(|a| a.speech_reused),
                    r.load(Transcribe, speech_gpu),
                );
        let probability = if phase == Some(Transcribe) {
            1.
        } else if in_post || !transcribe || s.has_lyrics || s.instrumental {
            0.
        } else if s.external_id.is_some() && !e.matched.contains(&s.id) {
            e.draft_probability()
        } else {
            1.
        };
        let speech_left = (speech_total - age).max(0.1);
        if probability >= 1. {
            self.whisper.warm_for = post + speech_left + self.whisper.idle;
            self.possible_drafts.clear();
        } else if probability > 0. && self.whisper.idle > 0. {
            self.possible_drafts
                .push((post + speech_left + self.whisper.idle, probability));
        }
        // Expected critical path over two possibilities: catalog match
        // (only mix) or a draft (the longer of transcription and mix).
        let remaining = mix_left + probability * (speech_left - mix_left).max(0.);
        self.publish = post + remaining;
        self.split = if e.overlap {
            post + probability * speech_left
        } else {
            self.publish
        };
        let mut work = split.work;
        stage = stage.or(split.stage);
        let budget = split.service
            + split.setup
            + if in_post {
                stage = Some(match phase {
                    Some(Transcribe) => speech_left,
                    Some(Save) => (save - age).max(0.1),
                    _ => mix_left,
                });
                work += age;
                age + remaining
            } else {
                remaining
            };
        let (progress, rate) = match phase {
            None => (0, None),
            Some(Decode) => (if decoded { 7 } else { 6 }, Some(0.)),
            _ => (
                (7. + 92. * work / budget).min(99.) as u8,
                Some(92. * split.speed / budget),
            ),
        };
        Forecast {
            ready: self.publish,
            progress,
            stage,
            rate,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn song(id: &str) -> Song {
        Song {
            id: id.into(),
            duration: 130.,
            has_lyrics: true,
            ..Default::default()
        }
    }

    fn pending(t: &mut Timeline, e: &Estimator, s: &Song) -> f64 {
        t.forecast(e, s, true, 0., true, Instant::now()).ready
    }

    #[test]
    fn cold_start_is_paid_once_per_worker_and_again_after_eviction() {
        let e = Estimator::default();
        let cold = Window {
            idle: 120.,
            warm_for: 0.,
        };
        let mut t = Timeline {
            separator: cold,
            singer: cold,
            whisper: cold,
            ..Default::default()
        };
        let mut s = song("one");
        // 42 s of separation, 7 s of publishing and 0.5 + 1.2 s startup.
        assert!((pending(&mut t, &e, &s) - 50.7).abs() < 0.001);
        assert_eq!(pending(&mut t, &e, &s), 91.5);
        // Speech is still cold. The other workers have been kept hot.
        s.has_lyrics = false;
        assert_eq!(pending(&mut t, &e, &s), 155.);
        assert_eq!(pending(&mut t, &e, &s), 223.);
        assert_eq!(
            t.forecast(&e, &s, true, 400., true, Instant::now()).ready,
            471.
        );
        let mut disabled = Timeline::default();
        assert_eq!(pending(&mut disabled, &e, &s), 71.);
        assert_eq!(pending(&mut disabled, &e, &s), 142.);
    }

    #[test]
    fn slower_mixing_releases_the_next_split_after_speech() {
        let e = Estimator {
            transcription: 2. / 130.,
            ..Default::default()
        };
        let mut t = Timeline::warm();
        let mut draft = song("draft");
        draft.has_lyrics = false;
        assert_eq!(pending(&mut t, &e, &draft), 49.);
        assert_eq!(t.split, 44.);
        assert_eq!(pending(&mut t, &e, &song("next")), 93.);
        let mut e = e;
        let now = Instant::now();
        e.event("draft", Transcribe, 130., 0., now);
        let mut t = Timeline::warm();
        let f = t.forecast(&e, &draft, true, 0., true, now + Duration::from_secs(1));
        assert_eq!(f.stage, Some(1.));
        assert_eq!(f.ready, 6.);
        assert_eq!(t.split, 1.);
    }

    #[test]
    fn short_draft_waits_for_publication_before_its_transcription_starts() {
        let e = Estimator::default();
        let mut t = Timeline::warm();
        t.publish = 25.;
        let mut s = song("short");
        s.has_lyrics = false;
        s.duration = 13.;
        assert!((pending(&mut t, &e, &s) - 27.6).abs() < 0.001);
        assert_eq!(t.split, t.publish);
    }

    #[test]
    fn startup_is_not_extrapolated_across_windows_or_following_songs() {
        let mut e = Estimator::default();
        let s = song("one");
        let at = Instant::now();
        let after = |n| at + Duration::from_secs(n);
        e.event("one", Lead, 130., 0., at);
        e.worker_start("one", Lead, false);
        e.event("one", Lead, 130., 0.04, after(6));
        let mut t = Timeline::warm();
        let f = t.forecast(&e, &s, true, 0., true, after(6));
        // Even a very slow first window cannot multiply startup by 25.
        assert_eq!(f.stage, Some(24.));
        assert_eq!(f.ready, 48.);
        assert_eq!(pending(&mut t, &e, &song("two")), 90.);
        e.event("one", Lead, 130., 0.44, after(16));
        let mut t = Timeline::warm();
        let normal = t.forecast(&e, &s, true, 0., true, after(16));
        assert!((normal.stage.unwrap() - 14.).abs() < 1e-6);
        let normal_two = pending(&mut t, &e, &song("two")) - normal.ready;
        e.event("one", Lead, 130., 0.54, after(24));
        let mut t = Timeline::warm();
        let slower = t.forecast(&e, &s, true, 0., true, after(24));
        assert!(slower.rate < normal.rate);
        assert!(pending(&mut t, &e, &song("two")) - slower.ready > normal_two);
        assert_eq!(e.lead, Estimator::default().lead);
    }

    #[test]
    fn completed_windows_do_not_creep_during_a_wait_for_the_previous_mix() {
        let mut e = Estimator::default();
        let s = song("short");
        let at = Instant::now();
        e.event("short", Backing, 130., 1., at);
        let mut t = Timeline::warm();
        t.publish = 19.;
        let f = t.forecast(&e, &s, true, 0., true, at);
        assert_eq!(f.ready, 26.);
        assert_eq!(f.rate, Some(0.));
        assert!(f.progress < 99);
    }

    #[test]
    fn concurrent_handoff_keeps_the_speed_estimated_while_waiting() {
        let mut e = Estimator::default();
        let now = Instant::now();
        let at = |n| now + Duration::from_secs(n);
        let first = song("first");
        let second = song("second");
        e.event("first", Lead, 130., 0., now);
        e.worker_start("first", Lead, true);
        e.event("first", Lead, 130., 1., at(20));
        e.event("first", Backing, 130., 1., at(36));
        e.event("first", Save, 130., 0., at(36));
        let next = |e: &Estimator| {
            let mut t = Timeline::warm();
            t.forecast(e, &first, true, 0., true, at(36));
            t.forecast(e, &second, true, 0., true, at(36))
        };
        let queued = next(&e);
        assert!(queued.ready < 49.);
        assert!(e.release_split("first"));
        e.reserve(&second, true);
        e.event("second", Lead, 130., 0., at(36));
        let starting = next(&e);
        assert_eq!(starting.ready, queued.ready);
        assert_eq!(starting.progress, 7);
    }

    #[test]
    fn pending_catalog_is_weighted_until_a_confirmed_miss() {
        let mut e = Estimator::default();
        let mut track = song("catalog");
        track.external_id = Some("testvideo00".into());
        track.has_lyrics = false;
        let mut t = Timeline::warm();
        t.whisper.warm_for = 0.;
        let first = pending(&mut t, &e, &track);
        assert!(first > 49. && first < 70.5);
        let prior = t.split;
        // A previous draft could have already warmed the worker.
        let second = pending(&mut t, &e, &track) - prior;
        assert!(second < first && second > 49.);
        e.matched.insert(track.id.clone());
        assert_eq!(pending(&mut Timeline::warm(), &e, &track), 68.);
        track.has_lyrics = true;
        assert_eq!(pending(&mut Timeline::warm(), &e, &track), 49.);
    }

    #[test]
    fn observed_transfer_time_drives_the_slot_and_decode_can_run_ahead() {
        assert_eq!(transfer_remaining(8., 3., Some(75)), 1.);
        assert_eq!(transfer_remaining(8., 3., None), 5.);
        let e = Estimator::default();
        let mut t = Timeline::warm();
        let first = t.forecast(&e, &song("a"), false, 1., true, Instant::now());
        let next = t.forecast(&e, &song("b"), false, 5., true, Instant::now());
        assert_eq!(first.ready, 50.5);
        assert_eq!(next.ready, 92.5);
        assert_eq!(next.rate, None);
    }
}
