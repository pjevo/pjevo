# Local vocal separation

The Rust worker receives a 44,100 Hz stereo, 32-bit floating-point WAV and writes three WAVs in the same format. All stems start at frame zero. `instrumental.wav` equals the input minus all estimated vocals. `lead.wav` equals all estimated vocals minus `backing.wav`. These residuals preserve the original mix at unity gain. Each track can peak above full scale. Use common headroom when converting to fixed-point formats.

From the project directory, after provisioning the local models and runtime:

```sh
source env.sh
cargo build --manifest-path separator/Cargo.toml --release --locked
cargo test --manifest-path separator/Cargo.toml --release --locked
ffmpeg -i recording.m4a -vn -ac 2 -ar 44100 -c:a pcm_f32le mix.wav
"$PJEVO_SPLIT" mix.wav ./stems
```

The executable uses ONNX Runtime 1.24 or newer. Set `ORT_DYLIB_PATH` to the shared library and `PJEVO_MODELS` to the local directory of [Ultimate Vocal Remover model files](https://github.com/TRvlvr/model_repo/releases/tag/all_public_uvr_models). No network calls are made by the executable.

| Local file | Source weights | Estimated component |
| --- | --- | --- |
| voc.onnx | UVR-MDX-NET-Voc_FT.onnx | All vocals from the mix |
| kara.onnx | UVR_MDXNET_KARA_2.onnx | Backing voices from the first pass |

Credit to the Ultimate Vocal Remover developers and KUIELab's MDX-Net authors. Review the [upstream licensing notes](https://github.com/Anjok07/ultimatevocalremovergui#license) for the individual model weights before redistribution. These models estimate vocal roles by sound. Doubles, lead lines and harmonies can bleed between tracks.

The worker processes overlapping 5.92-second windows using up to ten CPU threads by default. It leaves two cores free where possible and accepts a positive `PJEVO_THREADS` override. Run one job at a time to limit peak memory. Progress lines on stderr identify the pass (`voc` or `kara`) and completed window count. Wait for exit code zero before publishing any results.

## Reusing sessions

The app can run `pjevo-split --worker` to reuse the two model sessions across successive songs. Each model slot is keyed by device and the digest of the local ONNX weights. A failed prediction drops the affected session. A CPU retry stays on CPU through the end of that song. The next song tries the preferred device again. Each request owns its own audio buffers, progress counters and overlap state.

The private pipe protocol starts with `pjevo-ready`. Each request consists of the input path and the output directory, each encoded as lowercase hex bytes, separated by one space and terminated with LF. In worker mode the device and progress messages and final `pjevo-done` or `pjevo-failed` are sent to stdout. Diagnostics go to stderr. Closing stdin ends the process after the current job. Only publish a job's stems after its completion message.

To test the worker against the one-shot executable, load the local environment using `source env.sh` from the project directory and run `cargo test --manifest-path separator/Cargo.toml --release --locked --test worker -- --ignored`. This generates a temporary stereo signal and compares all three WAV files byte for byte.

## Apple silicon

The default `PJEVO_ACCELERATOR=auto` uses the [Core ML execution provider](https://onnxruntime.ai/docs/execution-providers/CoreML-ExecutionProvider.html) on native Apple silicon macOS when the local runtime includes it. Both passes use the same weights and a batch of one, with CPU and GPU enabled and low-precision GPU accumulation disabled. With Core ML enabled the Rust worker prepares the next spectrogram and reconstructs the previous window on the CPU while the GPU processes the current one. Two reusable input buffers keep one prediction in flight. The windows are always combined in order. CPU inference stays serial across windows. Local Whisper uses Metal independently when available. Floating-point results may differ slightly.

The first run can take longer. The separator caches compiled models under `$PJEVO_MODELS/.pjevo-coreml` when writable. Cache keys include model contents, runtime build information, macOS version and inference settings. The cache contains no songs. It can be removed while the separator is idle.

If Core ML returns an error or invalid output, the worker restarts the affected pass once on CPU and stays on CPU for the rest of that job. Other platforms use CPU throughout. To run a CPU comparison, use `PJEVO_ACCELERATOR=cpu "$PJEVO_SPLIT" mix.wav ./stems-cpu`. To disable acceleration for the server and its repairs, launch it with `PJEVO_ACCELERATOR=cpu ./run.sh`.

## Resuming after an update

Set `PJEVO_CHECKPOINT=1` and give each job a private output directory. After the first pass, the separator atomically writes `_vocals.checkpoint` there. It contains the estimated combined vocals as uncompressed floating-point audio, about 21 MB per minute. Keep this file when retrying the same job. A leftover `_vocals.checkpoint.tmp` is incomplete and can be discarded.

On retry the separator checks the decoded mix, first-pass model, execution provider, runtime, implementation, dependencies and saved samples using SHA-256. A match starts the harmony pass from its beginning. A missing or invalid checkpoint starts both passes from scratch. The separator removes the checkpoint after all three output WAVs finish writing.
