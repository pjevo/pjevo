"""Model-free readback, publication and same-song comparison tests."""
import hashlib
import unittest
from unittest.mock import AsyncMock, Mock

from mutagen.ogg import OggPage

from workers import repack
from workers.test_repack import header, legacy, silence


def archive(serial, changed=False):
    head = header()
    tags = OggPage()
    tags.serial = head.serial = serial
    tags.sequence = 1
    tags.packets = [b"OpusTags" + (8).to_bytes(4, "little") + b"testdata" + bytes(4)]
    frames = 264001
    index = dict(v=1, frames=frames, generation=str(serial) * 32)
    files, audio = {}, {}
    for tier in ("low", "high"):
        packets = [silence()] * 276
        if changed and tier == "high":
            packets[-1] = silence(255)
        sections = legacy(head, tags, packets, frames)
        data = audio[tier] = b"".join(sections)
        files[tier] = dict(size=len(data), hashes=[hashlib.sha256(data).hexdigest()])
        index[tier] = dict(original=dict(offset=0, sizes=list(map(len, sections))))
    return dict(index=index, files=files), audio


class Migration(unittest.IsolatedAsyncioTestCase):
    def attempt(self, *, compare=False, different=False, corrupt=None):
        before, data = archive(1)
        peer, active = archive(2, different)
        staged = {}
        job = dict(repack=1, id="a" * 32, attempt="b" * 32, before=before)
        if compare:
            job["peer"] = peer

        def read(path, dest, size):
            op, tier = path.split("/")[-2:]
            audio = dict(input=data, peer=active, verify=staged)[op][tier]
            self.assertEqual(len(audio), size)
            dest.write_bytes(audio if (op, tier) != corrupt else bytes(size))

        def write(path, source):
            tier = path.split("/")[-1]
            staged[tier] = source.read_bytes()
            return len(staged[tier])

        client = Mock(post=AsyncMock(), read=Mock(side_effect=read), write=Mock(side_effect=write))
        return repack.Repack(client, {}, job)

    async def test_only_share_when_packets_match_in_both_tiers(self):
        for different in (False, True):
            with self.subTest(different=different):
                attempt = self.attempt(compare=True, different=different)
                await attempt.run()
                call = attempt.client.post.await_args
                self.assertEqual(call.args, (attempt.base + "finish",))
                self.assertEqual(call.kwargs.get("share", False), not different)
                self.assertEqual(attempt.client.write.call_count, 2 if different else 0)
                self.assertEqual(call.kwargs["generation"], "1" * 32)
                if different:
                    for tier, size in call.kwargs["files"].items():
                        self.assertLess(size, attempt.job["before"]["files"][tier]["size"])
                        self.assertEqual(size, sum(call.kwargs["index"][tier]["original"]["sizes"]))
                else:
                    self.assertEqual(call.kwargs["peer"], "2" * 32)

    async def test_checksum_failures_never_publish(self):
        for op in ("input", "verify", "peer"):
            with self.subTest(op=op):
                attempt = self.attempt(compare=op == "peer", corrupt=(op, "high"))
                with self.assertRaises(ExceptionGroup) as error:
                    await attempt.run()
                self.assertIsInstance(error.exception.exceptions[0], ValueError)
                attempt.client.post.assert_not_awaited()

    async def test_current_before_history_and_bounded_resume(self):
        old = dict(version="c" * 32, historical=True)
        current = dict(version="e" * 32, historical=False)
        page = [dict(versions=[old], after=old["version"]), dict(versions=[current])]
        client = Mock(post=AsyncMock(side_effect=page + [dict(skipped="packed"), RuntimeError("Processor HTTP 409")]))
        result = await repack.migrate(client, limit=1)
        self.assertEqual(result, {"skipped_packed": 1, "skipped_conflict": 1})
        self.assertEqual([call.kwargs["version"] for call in client.post.await_args_list[2:]],
                         [current["version"], old["version"]])
