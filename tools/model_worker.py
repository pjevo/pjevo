"""Private long-lived child of the local Pjevo server. One request at a time."""

import contextlib
import json
import os
from pathlib import Path
import sys


class DeviceReports:
    """Forward only internal device changes, keeping library diagnostics separate."""

    def __init__(self, send):
        self.send = send
        self.stderr = sys.stderr

    def write(self, text):
        if text.startswith("pjevo-repair ") or text in (
            "pjevo-device parts cpu",
            "pjevo-device parts coreml",
            "pjevo-device whisper cpu",
            "pjevo-device whisper mps",
        ):
            self.send(text)
        return self.stderr.write(text)

    def __getattr__(self, name):
        return getattr(self.stderr, name)


def process(role, request):
    if role == "repair":
        import repair

        try:
            return repair.repair(request)
        except SystemExit as error:
            raise RuntimeError("Repair failed") from error
    lead = Path(request["lead"])
    task = request["task"]
    if role == "parts" and task == "parts":
        import split_vocals

        split_vocals.main(lead, Path(request["backing"]), Path(request["out"]))
        return None
    if role != "speech":
        raise ValueError("Wrong worker")

    import transcribe
    import whisper_runtime

    whisper_runtime.reuse_model = True
    payload = request.get("input") or {}
    result = {"model": transcribe.TURBO_LABEL}
    if task == "transcribe":
        context = payload.get("context", "")
        if not isinstance(context, str) or len(context) > 32000:
            context = ""
        result["lyrics"] = transcribe.transcribe(lead, context)
        if context:
            result["usedContext"] = bool(transcribe.hints(context))
    elif task == "align":
        import align_lyrics

        audio = align_lyrics.vocals(lead, Path(request["backing"]), payload["duration"])
        result["lyrics"] = whisper_runtime.run_whisper(
            transcribe.require_turbo(), lambda net: align_lyrics.align(payload, audio, net)
        )
    else:
        raise ValueError("Wrong task")
    return result


def serve(role, stream, send):
    send("pjevo-ready")
    with contextlib.redirect_stderr(DeviceReports(send)):
        for message in stream:
            try:
                result = process(role, json.loads(message))
                response = "pjevo-done"
                if result is not None:
                    response += " " + json.dumps(
                        result, allow_nan=False, ensure_ascii=False, separators=(",", ":")
                    )
                send(response)
                # Retain model weights only between songs.
                del result, response, message
            except Exception as exc:
                print(f"Local {role} worker failed ({type(exc).__name__})", file=sys.stderr)
                send("pjevo-failed")
                return


if __name__ == "__main__":
    # Native providers occasionally print to stdout. Only the protocol
    # writer may use the original pipe back to the server.
    with os.fdopen(os.dup(1), "w", encoding="utf-8") as protocol:
        os.dup2(2, 1)
        serve(sys.argv[1], sys.stdin.buffer, lambda s: print(s, file=protocol, flush=True))
