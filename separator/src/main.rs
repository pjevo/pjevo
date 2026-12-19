//! Local two-stage source separator for the Pjevo worker.
use anyhow::{Context, Result, ensure};
use hound::{SampleFormat, WavReader, WavSpec, WavWriter};
use ort::{
    environment::Environment,
    session::Session,
    value::{DynValue, TensorRef},
};
use std::{
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

mod backend;
mod checkpoint;
mod protocol;
mod stft;
mod windows;
use backend::{Backend, SessionSlot};
use checkpoint::Checkpoint;
use stft::{CHUNK, FRAMES, STEP, Stft};

type Frame = [f32; 2];
const FORMAT: WavSpec = WavSpec {
    channels: 2,
    sample_rate: 44_100,
    sample_format: SampleFormat::Float,
    bits_per_sample: 32,
};

struct Model {
    stem: &'static str,
    fft_size: usize,
    bins: usize,
    compensation: f32,
}

// MDX-Net models distributed by the Ultimate Vocal Remover developers.
// The two models predict different targets, with different FFT conventions.
const VOCALS: Model = Model {
    stem: "voc",
    fft_size: 7680,
    bins: 3072,
    compensation: 1.021,
};
const BACKING: Model = Model {
    stem: "kara",
    fft_size: 5120,
    bins: 2048,
    compensation: 1.065,
};

fn read_mix(input: &Path) -> Result<Vec<Frame>> {
    let reader = WavReader::open(input)?;
    ensure!(
        reader.spec() == FORMAT,
        "Expected 44.1 kHz stereo float32 WAV input"
    );
    let len = reader.duration() as usize;
    ensure!(len > 0, "Empty input recording");
    ensure!(
        fs::metadata(input)?.len() >= (len as u64) * 8,
        "Truncated WAV data"
    );
    let mut samples = reader.into_samples::<f32>();
    let mut mix = Vec::with_capacity(len);
    while let Some(left) = samples.next() {
        let pair = [left?, samples.next().context("Incomplete stereo pair")??];
        ensure!(
            pair[0].is_finite() && pair[1].is_finite(),
            "Invalid sample in input"
        );
        mix.push(pair);
    }
    ensure!(mix.len() == len, "Incorrect WAV length");
    Ok(mix)
}

fn write_stem(out: &Path, frames: &[Frame]) -> Result<()> {
    let mut writer = WavWriter::create(out, FORMAT)?;
    for &sample in frames.as_flattened() {
        writer.write_sample(sample)?;
    }
    writer.finalize()?;
    Ok(())
}

struct Separator {
    environment: Environment,
    model_dir: PathBuf,
    library: PathBuf,
    keep_sessions: bool,
    vocals: SessionSlot<Session>,
    backing: SessionSlot<Session>,
}

fn estimate(
    backend: &mut Backend,
    env: &Environment,
    model_dir: &Path,
    slot: Option<&mut SessionSlot<Session>>,
    model: &Model,
    input: &[Frame],
    log: &mut dyn Write,
) -> Result<Vec<Frame>> {
    let peak = input
        .as_flattened()
        .iter()
        .fold(0.0f32, |max, v| max.max(v.abs()));
    let mut reported = 0;
    let mut slot = slot;
    backend.run(|device| {
        writeln!(log, "pjevo-device split {}", device.name())?;
        log.flush()?;
        if peak < 1e-10 {
            return Ok(vec![[0.0, 0.0]; input.len()]);
        }
        let path = model_dir.join(format!("{}.onnx", model.stem));
        let open = || device.open(env, &path);
        let mut run = |session: &mut Session| {
            estimate_pass(
                device,
                session,
                model,
                input,
                0.9 / peak,
                &mut reported,
                log,
            )
        };
        match slot.as_deref_mut() {
            Some(cache) => cache.run(device, &path, open, run),
            None => run(&mut open()?),
        }
    })
}

fn estimate_pass(
    backend: Backend,
    session: &mut Session,
    model: &Model,
    input: &[Frame],
    gain: f32,
    reported: &mut usize,
    log: &mut dyn Write,
) -> Result<Vec<Frame>> {
    let mut result = vec![[0.0, 0.0]; input.len()];
    let stft = Stft::new(model.fft_size, model.bins);
    let chunk = vec![[0.0; 2]; CHUNK];
    let tensor_size = 4 * model.bins * FRAMES;
    let shape = [1, 4, model.bins, FRAMES];
    let windows = input.len().div_ceil(STEP) + 1;
    type Transform = (Stft, Vec<Frame>);
    let prepare = |(stft, chunk): &mut Transform, i: usize, tensor: &mut [f32]| {
        let start = (i * STEP) as isize - STEP as isize;
        for (j, point) in chunk.iter_mut().enumerate() {
            *point = input[stft::reflect(start + j as isize, input.len())].map(|s| s * gain);
        }
        stft.analyze(chunk, tensor);
    };
    let predict = |tensor: &[f32]| -> Result<DynValue> {
        let x = TensorRef::from_array_view((shape, tensor))?;
        let outputs = session.run(ort::inputs![x])?;
        let (_, output) = outputs
            .into_iter()
            .next()
            .context("Model did not return a spectrogram")?;
        let (output_shape, values) = output.try_extract_tensor::<f32>()?;
        ensure!(
            **output_shape == shape.map(|n| n as i64),
            "Unexpected model output shape {output_shape:?}"
        );
        ensure!(values.iter().all(|v| v.is_finite()), "Invalid spectrogram");
        Ok(output)
    };
    let commit = |(stft, chunk): &mut Transform, i: usize, output: DynValue| -> Result<()> {
        let start = (i * STEP) as isize - STEP as isize;
        let (_, values) = output.try_extract_tensor::<f32>()?;
        stft.synthesize(values, chunk);
        for (target, est) in result
            .iter_mut()
            .skip(start.max(0) as usize)
            .zip(chunk.iter().skip((-start).max(0) as usize))
        {
            for ch in 0..2 {
                target[ch] += est[ch];
            }
        }
        // Avoid reversing the progress bar if a pass has to restart on CPU.
        if i + 1 > *reported {
            *reported = i + 1;
            writeln!(log, "{} {}/{}", model.stem, i + 1, windows)?;
            log.flush()?;
        }
        Ok(())
    };

    windows::run(
        &mut (stft, chunk),
        backend == Backend::CoreMl,
        windows,
        tensor_size,
        prepare,
        predict,
        commit,
    )?;

    for v in result.as_flattened_mut() {
        *v *= model.compensation / gain;
        ensure!(v.is_finite(), "{} returned invalid audio", model.stem);
    }
    Ok(result)
}

fn subtract(mix: &mut [Frame], stem: &[Frame]) {
    assert_eq!(mix.len(), stem.len());
    for (x, y) in mix.as_flattened_mut().iter_mut().zip(stem.as_flattened()) {
        *x -= y;
    }
}

impl Separator {
    fn new(keep_sessions: bool) -> Result<Self> {
        let model_dir =
            PathBuf::from(env::var_os("PJEVO_MODELS").context("PJEVO_MODELS is required")?);
        let library =
            PathBuf::from(env::var_os("ORT_DYLIB_PATH").context("ORT_DYLIB_PATH is required")?);
        let environment = ort::init_from(&library)?.with_telemetry(false).build()?;
        Ok(Self {
            environment,
            model_dir,
            library,
            keep_sessions,
            vocals: SessionSlot::default(),
            backing: SessionSlot::default(),
        })
    }

    fn separate(&mut self, input: &Path, out: &Path, log: &mut dyn Write) -> Result<()> {
        let mut music = read_mix(input).context("Reading recording")?;
        fs::create_dir_all(out)?;

        let enabled = env::var_os("PJEVO_CHECKPOINT").as_deref() == Some("1".as_ref());
        let mut backend = Backend::select();
        let make_checkpoint = |device| {
            if enabled {
                Checkpoint::new(out, &music, &self.model_dir, &self.library, device).ok()
            } else {
                None
            }
        };
        let mut checkpoint = make_checkpoint(backend);
        // The second model sees only the estimated voices. Subtracting residuals
        // preserves sample alignment and the original mix at unity gain.
        let mut vocals = if let Some(saved) = checkpoint.as_ref().and_then(Checkpoint::load) {
            writeln!(log, "kara 0/{}", music.len().div_ceil(STEP) + 1)?;
            log.flush()?;
            saved
        } else {
            let preferred = backend;
            let vocals = estimate(
                &mut backend,
                &self.environment,
                &self.model_dir,
                self.keep_sessions.then_some(&mut self.vocals),
                &VOCALS,
                &music,
                log,
            )?;
            if preferred != backend {
                checkpoint = make_checkpoint(backend);
            }
            if let Some(checkpoint) = &checkpoint
                && let Err(error) = checkpoint.save(&vocals)
            {
                eprintln!("Skipping optional vocal checkpoint: {error}");
            }
            vocals
        };
        subtract(&mut music, &vocals);
        let backing = estimate(
            &mut backend,
            &self.environment,
            &self.model_dir,
            self.keep_sessions.then_some(&mut self.backing),
            &BACKING,
            &vocals,
            log,
        )?;
        subtract(&mut vocals, &backing);
        write_stem(&out.join("instrumental.wav"), &music)?;
        write_stem(&out.join("lead.wav"), &vocals)?;
        write_stem(&out.join("backing.wav"), &backing)?;
        if enabled {
            Checkpoint::clear(out);
        }
        Ok(())
    }
}

fn main() -> Result<()> {
    let args: Vec<PathBuf> = env::args_os().skip(1).map(PathBuf::from).collect();
    match args.as_slice() {
        [flag] if flag == Path::new("--worker") => {
            // The handshake is independent of model and runtime loading.
            let mut worker = None;
            protocol::serve(
                io::stdin().lock(),
                io::stdout().lock(),
                |src, dst, progress| {
                    let separator = match &mut worker {
                        Some(separator) => separator,
                        None => worker.insert(Separator::new(true)?),
                    };
                    separator.separate(src, dst, progress)
                },
            )
        }
        [input, out] => Separator::new(false)?.separate(input, out, &mut io::stderr().lock()),
        _ => anyhow::bail!("Usage: pjevo-split INPUT.wav OUTPUT_DIR | --worker"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimated_stems_recombine_at_unity() {
        let mut mix = [[-0.8, 0.3], [0.6, -0.5]];
        let original = mix;
        let mut vocals = [[0.56, 0.05], [0.8, -0.3]];
        let backing = [[-0.09, 0.59], [0.03, -0.2]];
        subtract(&mut mix, &vocals);
        subtract(&mut vocals, &backing);
        for i in 0..2 {
            for ch in 0..2 {
                let sample = mix[i][ch] + vocals[i][ch] + backing[i][ch];
                assert!((sample - original[i][ch]).abs() < 1e-6);
            }
        }
    }
}
