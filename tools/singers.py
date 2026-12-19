"""Estimate recurring lead parts locally. Never retain voice embeddings or infer identities."""

from contextlib import ExitStack, contextmanager, redirect_stdout, suppress
from functools import lru_cache
import hashlib
import os
from pathlib import Path
import platform
import shutil
import sys

import numpy as np
import soundfile as sf
from scipy.cluster.hierarchy import fcluster, linkage
from scipy.ndimage import uniform_filter1d
from scipy.signal import resample_poly

# Three seconds of context per observation, with a new one every 1.25 s.
HOP = 125
WINDOW = 300
BATCH = 8
MIN_TURN = 8
MAX_ROLES = 6


def _features(wave):
    import kaldi_native_fbank as knf

    cfg = knf.FbankOptions()
    cfg.frame_opts.samp_freq = 16000
    cfg.frame_opts.dither = 0
    cfg.frame_opts.window_type = "hamming"
    cfg.mel_opts.num_bins = 80
    cfg.mel_opts.high_freq = 0
    f = knf.OnlineFbank(cfg)
    # WeSpeaker expects the scale of signed PCM16 samples.
    for i in range(0, len(wave), 160000):
        f.accept_waveform(16000, (wave[i : i + 160000] * 32768).tolist())
    f.input_finished()
    return np.stack([f.get_frame(i) for i in range(f.num_frames_ready)])


def _accelerated(runtime):
    return (
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        and os.getenv("PJEVO_ACCELERATOR", "auto") in ("", "auto", "coreml")
        and os.getenv("PJEVO_SINGER_DEVICE", "auto") in ("", "auto", "coreml")
        and "CoreMLExecutionProvider" in runtime.get_available_providers()
    )


@contextmanager
def _compiled_cache(model, runtime, options):
    """Keep one compatible graph. A repair can run uncached during compilation."""
    import fcntl

    with ExitStack() as stack:
        try:
            root = model.parent / ".pjevo-singer-coreml"
            root.mkdir(mode=0o700, exist_ok=True)
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            stack.callback(os.close, fd)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            folder, marker = root / "compiled", root / "complete"
            if folder.is_symlink() or marker.is_symlink():
                raise OSError("Unsafe Core ML cache")
            with model.open("rb") as f:
                digest = hashlib.file_digest(f, "sha256")
            # ONNX Runtime's graph name alone does not identify the weights.
            key = (
                runtime.__version__,
                runtime.get_build_info(),
                platform.platform(),
                BATCH,
                WINDOW,
                sorted(options.items()),
            )
            digest.update(repr(key).encode())
            expected = digest.digest()
            if not (
                folder.is_dir()
                and marker.is_file()
                and marker.stat().st_size == len(expected)
                and marker.read_bytes() == expected
            ):
                marker.unlink(missing_ok=True)
                if folder.exists():
                    shutil.rmtree(folder)
                folder.mkdir(mode=0o700)
        except OSError:
            # Read-only models and a contended cache must still support Core ML.
            yield None
            return
        try:
            yield str(folder)
        except Exception:
            with suppress(OSError):
                marker.unlink(missing_ok=True)
            raise
        with suppress(OSError):
            with marker.open("xb") as f:
                f.write(expected)


@lru_cache(maxsize=1)
def _session(model, identity, gpu):
    """Reuse only the network. Every recording supplies its own input batches."""
    import onnxruntime as rt

    opts = rt.SessionOptions()
    opts.intra_op_num_threads = 4
    opts.inter_op_num_threads = 1
    opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
    # ORT can print fallback messages to stdout during initialization.
    # Reserve stdout for the worker and repair protocols.
    if not gpu:
        with redirect_stdout(sys.stderr):
            net = rt.InferenceSession(str(model), opts, providers=["CPUExecutionProvider"])
            net.disable_fallback()
            return net

    opts.add_free_dimension_override_by_name("B", BATCH)
    opts.add_free_dimension_override_by_name("T", WINDOW)
    options = {
        "ModelFormat": "MLProgram",
        "MLComputeUnits": "CPUAndGPU",
        "RequireStaticInputShapes": "1",
        "AllowLowPrecisionAccumulationOnGPU": "0",
    }
    with _compiled_cache(model, rt, options) as cache, redirect_stdout(sys.stderr):
        if cache:
            options["ModelCacheDirectory"] = cache
        net = rt.InferenceSession(
            str(model),
            opts,
            providers=[("CoreMLExecutionProvider", options), "CPUExecutionProvider"],
        )
        if net.get_providers()[0] != "CoreMLExecutionProvider":
            raise RuntimeError("Core ML initialization failed")
        # Retry all batches together if a provider fails partway through.
        net.disable_fallback()
        return net


def _vectors(net, gpu, bank, positions):
    out = []
    for i in range(0, len(positions), BATCH):
        batch = np.stack([bank[t : t + WINDOW] for t in positions[i : i + BATCH]])
        batch -= batch.mean(axis=1, keepdims=True)
        n = len(batch)
        # Core ML compiles a fixed graph. Never include padding in clustering.
        if gpu and n < BATCH:
            batch = np.pad(batch, ((0, BATCH - n), (0, 0), (0, 0)), mode="edge")
        vectors = net.run(None, {"feats": batch})[0]
        if vectors.shape != (len(batch), 256):
            raise ValueError("Unexpected singer model output")
        out.append(vectors[:n])
    result = _unit(np.concatenate(out))
    if not np.isfinite(result).all() or np.any(np.linalg.norm(result, axis=1) < 0.99):
        raise ValueError("Invalid singer model output")
    return result


def _embed(model, bank, positions):
    import onnxruntime as rt

    model = Path(model).absolute()
    info = model.stat()
    identity = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    try:
        if _accelerated(rt):
            net = _session(model, identity, True)
            print("pjevo-device parts coreml", file=sys.stderr, flush=True)
            return _vectors(net, True, bank, positions)
    except Exception:
        _session.cache_clear()
        print("Singer detection retrying on CPU", file=sys.stderr, flush=True)
    net = _session(model, identity, False)
    print("pjevo-device parts cpu", file=sys.stderr, flush=True)
    return _vectors(net, False, bank, positions)


def _unit(x):
    return x / np.maximum(np.linalg.norm(x, axis=1, keepdims=True), 1e-8)


def _runs(times, labels):
    # Don't count sparse fragments on opposite sides of a long rest as one turn.
    breaks = np.where((np.diff(labels) != 0) | (np.diff(times) > 3.8))[0] + 1
    return list(zip(np.r_[0, breaks], np.r_[breaks, len(times)]))


def _quiet(energy, center, radius):
    lo = max(0, round((center - radius) * 100))
    hi = min(len(energy), round((center + radius) * 100))
    if hi <= lo:
        return center
    frames = np.arange(lo, hi)
    # Favor a nearby breath or pause over cutting a word at the window midpoint.
    cost = energy[lo:hi] + 15 * ((frames / 100 - center) / radius) ** 2
    return float(frames[np.argmin(cost)] / 100)


def estimate(times, embeddings, energy, duration):
    """Cluster within this recording only, leaving short interjections unassigned."""
    if len(times) < MIN_TURN:
        return None
    labels = fcluster(
        linkage(embeddings, method="average", metric="cosine"),
        0.615,
        criterion="distance",
    )
    runs = _runs(times, labels)
    # Multiple adjacent windows must agree. Short intro samples, breathing and
    # effects can have strong but unstable embeddings and are poor player roles.
    sizes = {}
    for i, j in runs:
        if j - i >= MIN_TURN:
            sizes[labels[i]] = sizes.get(labels[i], 0) + j - i
    if not sizes:
        return None
    candidates = sorted(sizes, key=sizes.get, reverse=True)
    centers = []
    for k in candidates:
        mean = _unit(np.mean(embeddings[labels == k], axis=0, keepdims=True))[0]
        if all(mean @ z < 0.58 for z in centers):
            centers.append(mean)
        if len(centers) == MAX_ROLES:
            break
    # Recover short, confidently matching turns by the same part. Avoid
    # assigning an unrelated spoken sample to its nearest singer by default.
    scores = embeddings @ np.array(centers).T
    return _timeline(times, scores, energy, duration)


def _recover_edges(times, scores, energy, assigned):
    """Reconnect a brief phrase to a confirmed turn across a short pause."""
    if scores.shape[1] < 2 or not len(energy):
        return
    # Freeze the anchors so a recovered phrase cannot justify another one.
    anchors = [(i, j) for i, j in _runs(times, assigned) if assigned[i]]
    if len(anchors) < 2:
        return
    level = np.percentile(energy, 90)
    ranked = np.sort(scores, axis=1)
    margin = ranked[:, -1] - ranked[:, -2]

    def voiced(k):
        center = round(times[k] * 100)
        return _power(energy[max(0, center - 25) : center + 25]) > level - 16

    for (_, i), (j, _) in zip(anchors, anchors[1:]):
        # Between two different sustained leads, look for a pair of adjacent
        # matches to one side, with only unreliable observations in between.
        if j - i not in (3, 4) or assigned[i - 1] == assigned[j]:
            continue
        for anchor, pair, gap, other in (
            (j, (i, i + 1), range(i + 2, j), i - 1),
            (i - 1, (j - 1, j - 2), range(i, j - 2), j),
        ):
            first, last = pair
            if (
                abs(times[first] - times[other]) > 2.5
                or abs(times[last] - times[first]) > HOP / 100
                or abs(times[anchor] - times[last]) > 3.8
            ):
                continue
            role = assigned[anchor]
            if not all(
                scores[k, role - 1] == ranked[k, -1]
                and ranked[k, -1] >= 0.5
                and margin[k] >= 0.12
                and voiced(k)
                for k in pair
            ):
                continue
            # A window centered in a rest can score highly on a singer heard
            # only at its edge. Never bridge a clear, voiced counterexample.
            if any(
                margin[k] >= 0.08 and ranked[k, -1] >= 0.28 and voiced(k) for k in gap
            ):
                continue
            assigned[i:j] = role
            break


def _timeline(times, scores, energy, duration):
    assigned = np.where(scores.max(axis=1) >= 0.28, scores.argmax(axis=1) + 1, 0)
    for i, j in _runs(times, assigned):
        if j - i < 3:
            assigned[i:j] = 0
    _recover_edges(times, scores, energy, assigned)
    for i, j in _runs(times, assigned):
        if (
            i
            and j < len(times)
            and not assigned[i]
            and assigned[i - 1] == assigned[j]
            and times[j] - times[i - 1] < 6
        ):
            assigned[i:j] = assigned[j]
    turns = []
    envelope = uniform_filter1d(np.maximum(energy, -65), 9)
    for i, j in _runs(times, assigned):
        k = assigned[i]
        if not k:
            continue
        start = _quiet(envelope, times[i] - 1.35, 0.8)
        end = _quiet(envelope, times[j - 1] + 1.35, 0.8)
        if turns and times[i] - turns[-1][3] < 3.8:
            prior = turns[-1]
            boundary = _quiet(envelope, (times[i] + prior[3]) / 2, 1.1)
            prior[1] = start = boundary
        start = max(0.0, start, turns[-1][1] if turns else 0.0)
        end = min(end, duration)
        if end > start + 0.4:
            turns.append([start, end, k, times[j - 1]])
    if not turns:
        return None
    ids = {}
    segments = []
    for start, end, k, _ in turns:
        segments.append(
            {
                "start": round(start, 3),
                "end": round(end, 3),
                "singer": ids.setdefault(k, len(ids) + 1),
            }
        )
    return {"count": len(ids), "segments": segments}


def _power(db):
    return float(10 * np.log10(1e-10 + np.mean(10 ** (db / 10))))


def _regions(lead, backing):
    level = np.percentile(lead, 90)
    # Separate sustained, foreground backing passages from short responses.
    active = backing > level - 18
    spans = uniform_filter1d(active.astype(float), 250, mode="constant") >= 0.46
    edges = np.flatnonzero(np.diff(np.r_[False, spans, False])).reshape(-1, 2)
    voiced = uniform_filter1d(active.astype(float), 11, mode="constant") > 0.5
    # Cut just before the first consonant or after the tail, even when the
    # quieter stem arrives a little later than the other one.
    envelope = uniform_filter1d(np.maximum(np.maximum(lead, backing), -65), 7)
    for i, j in edges:
        if j - i < 700:
            continue
        a, b = max(i - 35, 0), min(j + 35, len(lead))
        v = np.flatnonzero(voiced[a:b])
        if not len(v):
            continue
        i, j = int(v[0] + a), int(v[-1] + a + 1)
        if j - i < 700 or np.mean(active[i:j]) < 0.66:
            continue
        main = lead[i:j]
        volume = _power(backing[i:j])
        relative = volume - _power(main)
        if volume < level - 8:
            continue
        i = min(i, round(_quiet(envelope, i / 100, 0.35) * 100))
        j = max(j, round(_quiet(envelope, j / 100, 0.35) * 100))
        if relative >= 12 and np.mean(main > level - 18) < 0.15 and j - i >= 900:
            yield i, j, True
        elif -3 <= relative <= 4 and np.mean(main > level - 18) > 0.55:
            yield i, j, False


def _center(z):
    return _unit(z.mean(axis=0, keepdims=True))[0]


def _supported(regions, backing_centers, times, embeddings, base):
    # The same group must carry an exposed line AND join the same lead
    # prominently on two separate occasions. Reject close vocal doubles.
    roles = np.zeros(len(times), dtype=int)
    for s in base["segments"]:
        roles[(times >= s["start"]) & (times < s["end"])] = s["singer"]
    centers = [_center(embeddings[roles == k]) for k in set(roles) if k]
    candidates = []
    for (a, b, solo), z in zip(regions, backing_centers):
        within = (times >= a / 100) & (times < b / 100)
        if solo:
            if np.any(roles[within]):
                continue
            k = 0
        else:
            labels = roles[within]
            if len(labels) < 4 or min(labels) != max(labels) or not labels[0]:
                continue
            if z @ _center(embeddings[within]) >= 0.58:
                continue
            k = labels[0]
        candidates.append((a / 100, b / 100, k, z))
    for start, end, role, anchor in candidates:
        if role:
            continue
        for i, (a, b, k, z) in enumerate(candidates):
            if not k or anchor @ z < 0.60:
                continue
            matches = [(a, b, z)]
            for c, d, h, x in candidates[i + 1 :]:
                if (
                    h == k
                    and c - matches[-1][1] >= 12
                    and anchor @ x >= 0.60
                    and all(x @ prev[2] >= 0.60 for prev in matches)
                ):
                    matches.append((c, d, x))
            if len(matches) < 2:
                continue
            outside = roles == k
            for c, d, _ in matches:
                outside &= (times < c) | (times >= d)
            if np.count_nonzero(outside) < MIN_TURN:
                continue
            center = _center(np.stack([anchor] + [m[2] for m in matches]))
            if any(center @ ref >= 0.58 for ref in centers):
                continue
            return sorted([(a, b) for a, b, _ in matches] + [(start, end)])
    return []


def _overlay(base, spans):
    # Preserve all unrelated boundaries and number roles by first appearance.
    if not spans:
        return base
    turns = [(s["start"], s["end"], s["singer"]) for s in base["segments"]]
    for a, b in spans:
        out = []
        for start, end, k in turns:
            if end <= a or start >= b:
                out.append((start, end, k))
            else:
                if a - start >= 1.5:
                    out.append((start, a, k))
                if end - b >= 1.5:
                    out.append((b, end, k))
        turns = out + [(a, b, 0)]
    ids = {}
    segments = []
    for a, b, k in sorted(turns):
        segment = {"start": a, "end": b, "singer": ids.setdefault(k, len(ids) + 1)}
        # A recurring co-vocal part belongs to the backing stem. The lead
        # can continue singing underneath this performance cue.
        if not k:
            segment["ensemble"] = True
        segments.append(segment)
    return {"count": len(ids), "segments": segments}


def _ensemble(base, times, embeddings, lead, wave, backing, model):
    """Promote at most one recurring co-vocal part per recording."""
    if not base or base["count"] >= MAX_ROLES or len(lead) != len(backing):
        return base
    regions = list(_regions(lead, backing))
    if not any(r[2] for r in regions) or sum(not r[2] for r in regions) < 2:
        return base
    # No extra model pass unless both kinds of evidence exist. The model
    # only receives sustained passages, never the entire backing track.
    bank = _features(wave)
    grid = np.arange(0, len(bank) - WINDOW, HOP)
    pos = [
        grid[(grid + WINDOW // 2 >= a) & (grid + WINDOW // 2 < b)]
        for a, b, _ in regions
    ]
    if min(map(len, pos)) < 4:
        return base
    z = _embed(model, bank, np.concatenate(pos))
    c = [_center(v) for v in np.split(z, np.cumsum(list(map(len, pos)))[:-1])]
    spans = _supported(regions, c, times, embeddings, base)
    return _overlay(base, spans)


def _read_stem(path):
    with sf.SoundFile(path) as stream:
        if (
            stream.samplerate != 44100
            or stream.channels != 2
            or not 11 < stream.frames / 44100 < 1201
        ):
            return None
        wave = np.concatenate(
            [
                resample_poly(chunk.mean(axis=1), 160, 441)
                for chunk in stream.blocks(blocksize=441000, dtype="float32")
            ]
        )
        duration = stream.frames / 44100
    energy = 10 * np.log10(
        1e-10 + (wave[: len(wave) // 160 * 160].reshape(-1, 160) ** 2).mean(axis=1)
    )
    return wave, energy, duration


def analyze(lead, backing=None):
    model = Path(os.environ.get("PJEVO_MODELS", ".runtime/models")) / "singer.onnx"
    if not model.is_file():
        return None
    recording = _read_stem(lead)
    if not recording:
        return None
    wave, energy, duration = recording
    del recording
    level = np.percentile(energy, 90)
    if level < -48:
        return None
    bank = _features(wave)
    positions = [
        i
        for i in range(0, len(bank) - WINDOW, HOP)
        if np.mean(energy[i : i + WINDOW] > level - 22) > 0.45
    ]
    if len(positions) < MIN_TURN:
        return None
    times = np.array(positions) / 100 + 1.5
    z = _embed(model, bank, positions)
    base = estimate(times, z, energy, duration)
    del wave, bank
    if not backing or not base or base["count"] >= MAX_ROLES:
        return base
    try:
        extra = _read_stem(backing)
        if not extra or extra[2] != duration:
            return base
        return _ensemble(base, times, z, energy, extra[0], extra[1], model)
    except Exception:  # noqa: BLE001 - optional model errors must retain the lead timeline
        # Backing inference is optional. Its decoder or model can fail without
        # affecting the already computed, independent lead-only timeline.
        return base
