//! MDX-Net uses complex stereo spectrograms packed [L.real, L.imag, R.real, R.imag]
//! × frequency × time. Two levels of overlap-add handle frames and model windows.
use super::Frame;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex, num_complex::Complex32};
use std::{f64::consts::TAU, sync::Arc};

const HOP: usize = 1024;
pub const FRAMES: usize = 256;
pub const CHUNK: usize = HOP * (FRAMES - 1);
pub const STEP: usize = CHUNK / 2;

pub fn reflect(index: isize, len: usize) -> usize {
    if len == 1 {
        return 0;
    }
    let period = 2 * (len - 1);
    let t = index.rem_euclid(period as isize) as usize;
    t.min(period - t)
}

fn hann(i: usize, period: usize) -> f32 {
    (0.5 - 0.5 * (TAU * i as f64 / period as f64).cos()) as f32
}

pub struct Stft {
    bins: usize,
    forward: Arc<dyn RealToComplex<f32>>,
    inverse: Arc<dyn ComplexToReal<f32>>,
    window: Vec<f32>,
    overlap: Vec<f32>,
    time: Vec<f32>,
    freq: Vec<Complex32>,
    scratch: Vec<Complex32>,
    sum: Vec<f32>,
}

impl Stft {
    pub fn new(fft: usize, bins: usize) -> Self {
        let mut planner = RealFftPlanner::new();
        let forward = planner.plan_fft_forward(fft);
        let inverse = planner.plan_fft_inverse(fft);
        let scratch_len = forward.get_scratch_len().max(inverse.get_scratch_len());
        let window: Vec<f32> = (0..fft).map(|i| hann(i, fft)).collect();
        let mut sum = vec![0.0; CHUNK + fft];
        for t in 0..FRAMES {
            for (dst, w) in sum[t * HOP..].iter_mut().zip(&window) {
                *dst += w * w;
            }
        }
        // realfft is unnormalized. Divide by the FFT length and the summed
        // window power, then apply a 50%-overlap symmetric Hann crossfade.
        let overlap = (0..CHUNK)
            .map(|j| hann(j, CHUNK - 1) / (fft as f32 * sum[j + fft / 2]))
            .collect();
        Self {
            bins,
            forward,
            inverse,
            window,
            overlap,
            sum,
            time: vec![0.0; fft],
            freq: vec![Complex32::default(); fft / 2 + 1],
            scratch: vec![Complex32::default(); scratch_len],
        }
    }

    pub fn analyze(&mut self, audio: &[Frame], out: &mut [f32]) {
        let half = self.window.len() / 2;
        for ch in [0, 1] {
            let re = ch * self.bins * FRAMES * 2;
            let im = re + self.bins * FRAMES;
            for t in 0..FRAMES {
                let left = (t * HOP) as isize - half as isize;
                for (i, dst) in self.time.iter_mut().enumerate() {
                    let ix = reflect(left + i as isize, CHUNK);
                    *dst = audio[ix][ch] * self.window[i];
                }
                self.forward
                    .process_with_scratch(&mut self.time, &mut self.freq, &mut self.scratch)
                    .unwrap();
                // Models expect the first three bins to be masked before inference.
                self.freq[..3].fill(Complex32::default());
                for (bin, value) in self.freq[..self.bins].iter().enumerate() {
                    let i = bin * FRAMES + t;
                    out[re + i] = value.re;
                    out[im + i] = value.im;
                }
            }
        }
    }

    pub fn synthesize(&mut self, input: &[f32], audio: &mut [Frame]) {
        let half = self.window.len() / 2;
        for ch in [0, 1] {
            let re = ch * self.bins * FRAMES * 2;
            let im = re + self.bins * FRAMES;
            self.sum.fill(0.);
            for t in 0..FRAMES {
                for bin in 0..self.bins {
                    let i = bin * FRAMES + t;
                    self.freq[bin] = Complex32::new(input[re + i], input[im + i]);
                }
                self.freq[0].im = 0.;
                self.freq[self.bins..].fill(Complex32::default());
                self.inverse
                    .process_with_scratch(&mut self.freq, &mut self.time, &mut self.scratch)
                    .unwrap();
                for (dst, (y, w)) in self.sum[t * HOP..]
                    .iter_mut()
                    .zip(self.time.iter().zip(&self.window))
                {
                    *dst += y * w;
                }
            }
            for (j, dst) in audio.iter_mut().enumerate() {
                dst[ch] = self.sum[half + j] * self.overlap[j];
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{BACKING, VOCALS};

    #[test]
    fn reflection_handles_short_clips_without_duplicating_endpoints() {
        let indexes: Vec<_> = (-5..9).map(|i| reflect(i, 4)).collect();
        assert_eq!(indexes, [1, 2, 3, 2, 1, 0, 1, 2, 3, 2, 1, 0, 1, 2]);
        assert_eq!(reflect(-(CHUNK as isize), 1), 0);
    }

    #[test]
    fn both_spectrogram_formats_preserve_stereo_alignment_and_crossfade() {
        for model in [VOCALS, BACKING] {
            let fft = model.fft_size;
            let bins = model.bins;
            let mut stft = Stft::new(fft, bins);
            let mut tensor = vec![0.0; 4 * bins * FRAMES];
            // Bin-aligned tones, inside the models' passband, on distinct channels.
            let chunk: Vec<Frame> = (0..CHUNK)
                .map(|i| {
                    let t = TAU * i as f64 / fft as f64;
                    [(t * 120.0).cos() as f32, 0.4 * (t * 231.0).sin() as f32]
                })
                .collect();
            stft.analyze(&chunk, &mut tensor);
            assert!(tensor[..3 * FRAMES].iter().all(|v| *v == 0.));
            // The strongest bin of channel 2 must be in the fourth plane.
            assert!(tensor[(3 * bins + 231) * FRAMES + 10].abs() > 400.);
            let mut output = vec![[0.0; 2]; CHUNK];
            stft.synthesize(&tensor, &mut output);
            for j in fft..CHUNK - fft {
                let fade = hann(j, CHUNK - 1);
                for ch in 0..2 {
                    assert!((output[j][ch] - fade * chunk[j][ch]).abs() < 2e-6);
                }
            }
            for j in 0..STEP {
                assert!((hann(j, CHUNK - 1) + hann(j + STEP, CHUNK - 1) - 1.).abs() < 1e-5);
            }
        }
    }
}
