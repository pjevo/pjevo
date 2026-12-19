//! Keep at most one model prediction in flight. The caller owns all audio and
//! transform state. The prediction thread only borrows a session for one pass.
use anyhow::{Context, Result};
use std::sync::mpsc::sync_channel;

pub fn run<S, T: Send>(
    state: &mut S,
    overlap: bool,
    windows: usize,
    tensor_size: usize,
    mut prepare: impl FnMut(&mut S, usize, &mut [f32]),
    mut predict: impl FnMut(&[f32]) -> Result<T> + Send,
    mut commit: impl FnMut(&mut S, usize, T) -> Result<()>,
) -> Result<()> {
    let mut tensor = vec![0.0; tensor_size];
    if !overlap || windows < 2 {
        for i in 0..windows {
            prepare(state, i, &mut tensor);
            commit(state, i, predict(&tensor)?)?;
        }
        return Ok(());
    }

    std::thread::scope(|scope| {
        let (submit, inputs) = sync_channel::<Vec<f32>>(1);
        let (publish, outputs) = sync_channel(1);
        std::thread::Builder::new().spawn_scoped(scope, move || {
            for buffer in inputs {
                let output = predict(&buffer);
                if publish.send((buffer, output)).is_err() {
                    break;
                }
            }
        })?;
        prepare(state, 0, &mut tensor);
        submit.send(tensor).context("Starting inference")?;
        let mut next = vec![0.0; tensor_size];
        for i in 0..windows {
            if i + 1 < windows {
                prepare(state, i + 1, &mut next);
            }
            let (buffer, output) = outputs.recv().context("Waiting for inference")?;
            let output = output?;
            // Submit before synthesis so the device keeps working while the
            // CPU commits this window and prepares the following one.
            if i + 1 < windows {
                submit.send(next).context("Submitting spectrogram")?;
            }
            next = buffer;
            commit(state, i, output)?;
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlap_matches_serial_and_errors_stop_in_order() {
        for overlap in [false, true] {
            for fail in [None, Some("model"), Some("audio")] {
                let mut actual = Vec::new();
                let result = run(
                    &mut actual,
                    overlap,
                    7,
                    1,
                    |_, i, buf| buf[0] = i as f32,
                    |buf| {
                        anyhow::ensure!(fail != Some("model") || buf[0] != 4.0, "model");
                        Ok(buf[0] as usize)
                    },
                    |out, i, value| {
                        anyhow::ensure!(fail != Some("audio") || i != 4, "audio");
                        assert_eq!(i, value);
                        out.push(i);
                        Ok(())
                    },
                );
                assert_eq!(result.err().map(|e| e.to_string()).as_deref(), fail);
                let n = if fail.is_none() { 7 } else { 4 };
                assert_eq!(actual, (0..n).collect::<Vec<_>>());
            }
        }
    }
}
