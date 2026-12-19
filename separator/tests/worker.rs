use anyhow::{Result, ensure};
use hound::{SampleFormat, WavSpec, WavWriter};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

const EXE: &str = env!("CARGO_BIN_EXE_pjevo-split");

#[test]
#[ignore = "requires configured local ONNX Runtime and separation models"]
fn persistent_and_single_use_outputs_match() -> Result<()> {
    let dir = std::env::temp_dir().join(format!("pjevo-split-{}", std::process::id()));
    fs::create_dir(&dir)?;
    let result = run(&dir);
    fs::remove_dir_all(&dir)?;
    result
}

fn run(dir: &std::path::Path) -> Result<()> {
    let mut wav = WavWriter::create(
        dir.join("a.wav"),
        WavSpec {
            channels: 2,
            sample_rate: 44100,
            sample_format: SampleFormat::Float,
            bits_per_sample: 32,
        },
    )?;
    for i in 0..165_400 {
        wav.write_sample((i as f32 * 0.06).sin() * 0.3)?;
        wav.write_sample((i as f32 * 0.11).sin() * 0.5)?;
    }
    wav.finalize()?;

    let single = Command::new(EXE)
        .current_dir(dir)
        .args(["a.wav", "single"])
        .output()?;
    ensure!(
        single.status.success(),
        "{}",
        String::from_utf8_lossy(&single.stderr)
    );
    ensure!(single.stdout.is_empty(), "Unexpected CLI protocol output");
    let mut worker = Command::new(EXE)
        .current_dir(dir)
        .arg("--worker")
        .env("PJEVO_CHECKPOINT", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut requests = worker.stdin.take().unwrap();
    let mut lines = BufReader::new(worker.stdout.take().unwrap()).lines();
    assert_eq!(lines.next().unwrap()?, "pjevo-ready");
    for dest in ["a", "b"] {
        writeln!(requests, "bad-request")?;
        assert_eq!(lines.next().unwrap()?, "pjevo-failed");
        // "a.wav" and one of the two destination folders.
        writeln!(requests, "612e776176 {:02x}", dest.as_bytes()[0])?;
        let mut got = Vec::new();
        for line in &mut lines {
            let line = line?;
            if line == "pjevo-done" {
                break;
            }
            ensure!(line != "pjevo-failed", "Worker could not process recording");
            got.push(line);
        }
        let expected = String::from_utf8(single.stderr.clone())?;
        let expected: Vec<_> = expected
            .lines()
            .filter(|s| {
                s.starts_with("voc ") || s.starts_with("kara ") || s.starts_with("pjevo-device ")
            })
            .collect();
        assert_eq!(got, expected);
        for name in ["lead.wav", "backing.wav", "instrumental.wav"] {
            ensure!(
                fs::read(dir.join("single").join(name))? == fs::read(dir.join(dest).join(name))?,
                "Different audio in {name}"
            );
        }
    }
    drop(requests);
    ensure!(worker.wait()?.success(), "Worker did not terminate cleanly");
    Ok(())
}
