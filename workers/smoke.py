"""Offline check of the split deployment. Uses a throwaway library and generated tones."""

import http.client
import io
import json
import math
import os
from pathlib import Path
import secrets
import select
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import wave


REMOTE = "--remote" in sys.argv
if REMOTE:
    sys.argv.remove("--remote")


def upload():
    data = io.BytesIO()
    with wave.open(data, "wb") as track:
        track.setparams((1, 2, 8000, 0, "NONE", ""))
        track.writeframes(b"".join(struct.pack("<h", int(4000 * math.sin(i * 0.3)))
                                   for i in range(16000)))
    return (b'--audio\r\nContent-Disposition: form-data; name="lyrics"\r\n\r\n'
            b'[00:00.10]Test\r\n--audio\r\nContent-Disposition: form-data; '
            b'name="file"; filename="tone.wav"\r\nContent-Type: audio/wav\r\n\r\n'
            + data.getvalue() + b'\r\n--audio--\r\n')


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
    if process.stderr:
        process.stderr.close()


class Attachment(unittest.TestCase):
    def start(self, *args, **kwargs):
        proc = subprocess.Popen(args, env=self.env, **kwargs)
        self.addCleanup(stop, proc)
        return proc

    def gateway(self):
        keys = Path(self.env["PJEVO_DATA"]) / "workers.json"
        secret = secrets.token_hex(32)
        keys.write_text(json.dumps({"mac": secret}))
        keys.chmod(0o600)
        self.env.update(PJEVO_WORKER_KEYS_FILE=str(keys), PJEVO_GATEWAY_PORT="0")
        gateway = self.start(sys.executable, "-B", "-m", "server.gateway", stdout=subprocess.PIPE)
        self.addCleanup(gateway.stdout.close)
        self.assertTrue(select.select([gateway.stdout], [], [], 10)[0])
        address = gateway.stdout.readline().decode().strip().split()[-1]
        # Different data roots, private credentials, no shared model paths on the host.
        scratch = Path(self.enterContext(tempfile.TemporaryDirectory()))
        token = scratch / "token"
        token.write_text(secret)
        token.chmod(0o600)
        del self.env["PJEVO_WORKER_KEYS_FILE"]
        self.env.update(PJEVO_DATA=str(scratch / "absent"), TMPDIR=str(scratch),
                        PJEVO_WORKER_URL="ws://" + address, PJEVO_WORKER_TOKEN_FILE=str(token))

    def request(self, path, body=None, mime="application/json"):
        client = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            client.request("GET" if body is None else "POST", "/api/" + path,
                           body, {"Content-Type": mime})
            response = client.getresponse()
            raw = response.read()
            self.assertEqual(response.status, 200, raw)
            return json.loads(raw)
        finally:
            client.close()

    def until(self, read, condition):
        until = time.monotonic() + 90
        while time.monotonic() < until:
            item = read()
            if condition(item):
                return item
            time.sleep(0.1)
        self.fail(f"Timed out waiting for {item}")

    def test_import_repair_reconnect(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.env = dict(os.environ, PORT="0", PJEVO_DATA=root, PJEVO_OFFLINE="1",
                        PJEVO_ASTRA="off", PJEVO_PROCESSOR_MODE="attached",
                        PJEVO_ACCELERATOR="cpu", PJEVO_SINGER_DEVICE="cpu",
                        PJEVO_TRANSCRIBE="0", PJEVO_WORKER_IDLE_SECONDS="120")
        server = self.start("server/target/debug/pjevo", stderr=subprocess.PIPE)
        self.assertTrue(select.select([server.stderr], [], [], 10)[0])
        line = server.stderr.readline().decode().strip()
        self.assertIn("127.0.0.1:", line, line)
        self.port = int(line.rsplit(":", 1)[1])

        def status():
            return self.request("health")["modelWorkers"]

        self.assertEqual(status()["mode"], "attached")
        if REMOTE:
            self.gateway()
        for number in range(3):
            job = self.request("import", upload(), "multipart/form-data; boundary=audio")
            song = "songs/" + job["id"]
            if number == 0:
                self.until(status, lambda s: s["split"]["state"] == "waiting")
            if number in (0, 2):
                agent = (self.start(sys.executable, "-B", "-m", "workers.remote") if REMOTE
                         else self.start(sys.executable, "-B", "workers/processor.py"))
            result = self.until(lambda: self.request(song), lambda s: s["status"] != "processing")
            self.assertEqual(result["status"], "ready", result)
            self.assertTrue(result["hasStems"])
            self.assertEqual(status()["split"]["completed"], number + 1)
            if number == 0:
                self.assertEqual(status()["parts"]["completed"], 1)
                self.request(song + "/feedback", b'{"rating":"bad","reasons":["wrong_words"]}')
                self.until(status, lambda s: s["repair"]["completed"] == 1)
            if number == 1:
                self.assertEqual(status()["split"]["reused"], 1)
                stop(agent)
                if REMOTE:
                    time.sleep(0.5)
                    self.assertFalse(Path(self.env["PJEVO_DATA"]).exists())
        self.assertEqual(status()["split"]["started"], 2)


if __name__ == "__main__":
    unittest.main()
