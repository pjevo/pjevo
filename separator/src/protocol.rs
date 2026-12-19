//! Private stdin/stdout protocol. Keep diagnostics off the progress stream.
use anyhow::{Context, Result, ensure};
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};

const MAX_LINE: u64 = 64 * 1024;

fn path(encoded: &[u8]) -> Result<PathBuf> {
    let (pairs, remainder) = encoded.as_chunks::<2>();
    ensure!(
        !pairs.is_empty() && remainder.is_empty(),
        "Expected hex path"
    );
    fn nibble(b: u8) -> Result<u8> {
        match b {
            b'0'..=b'9' => Ok(b - b'0'),
            b'a'..=b'f' => Ok(b - b'a' + 10),
            _ => anyhow::bail!("Expected hex path"),
        }
    }
    let bytes = pairs
        .iter()
        .map(|&[hi, lo]| Ok(nibble(hi)? << 4 | nibble(lo)?))
        .collect::<Result<Vec<_>>>()?;
    ensure!(!bytes.contains(&0), "NUL in path");
    #[cfg(unix)]
    {
        use std::{ffi::OsString, os::unix::ffi::OsStringExt};
        Ok(OsString::from_vec(bytes).into())
    }
    #[cfg(not(unix))]
    {
        Ok(String::from_utf8(bytes)?.into())
    }
}

fn request(line: &[u8]) -> Result<(PathBuf, PathBuf)> {
    let line = line
        .strip_suffix(b"\n")
        .context("Incomplete worker request")?;
    let split = line
        .iter()
        .position(|&b| b == b' ')
        .context("Missing output path")?;
    Ok((path(&line[..split])?, path(&line[split + 1..])?))
}

pub fn serve(
    mut input: impl BufRead,
    mut output: impl Write,
    mut process: impl FnMut(&Path, &Path, &mut dyn Write) -> Result<()>,
) -> Result<()> {
    writeln!(output, "pjevo-ready")?;
    output.flush()?;
    let mut line = Vec::new();
    loop {
        line.clear();
        if input.by_ref().take(MAX_LINE).read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        if !line.ends_with(b"\n") {
            // Drain the remainder of an oversized request. Never treat its
            // suffix as another job or process a partial request at EOF.
            input.skip_until(b'\n')?;
        }
        let status = request(&line).and_then(|(src, dst)| process(&src, &dst, &mut output));
        match status {
            Ok(()) => writeln!(output, "pjevo-done")?,
            Err(err) => {
                eprintln!("Separation failed: {err:#}");
                writeln!(output, "pjevo-failed")?;
            }
        }
        output.flush()?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_complete_requests_run_and_failures_are_isolated() -> Result<()> {
        let mut responses = Vec::new();
        let mut calls = 0;
        let mut input = vec![b'0'; MAX_LINE as usize];
        input.extend_from_slice(b"61 62\n61 62\n61200ac48d 62\n61 6\n00 61\n61 62");
        serve(&input[..], &mut responses, |src, dst, out| {
            calls += 1;
            ensure!(calls > 1, "simulated worker error");
            assert_eq!(src, Path::new("a \nč"));
            assert_eq!(dst, Path::new("b"));
            writeln!(out, "voc 1/2")?;
            Ok(())
        })?;
        assert_eq!(calls, 2);
        assert_eq!(
            String::from_utf8(responses)?,
            concat!(
                "pjevo-ready\npjevo-failed\npjevo-failed\n",
                "voc 1/2\npjevo-done\npjevo-failed\npjevo-failed\npjevo-failed\n"
            )
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn unix_paths_are_bytes() -> Result<()> {
        use std::os::unix::ffi::OsStrExt;
        assert_eq!(path(b"2fff")?.as_os_str().as_bytes(), &[47, 255]);
        Ok(())
    }
}
