import hashlib
from io import BytesIO
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import update_ubuntu as ubuntu


class Response(BytesIO):
    def __init__(self, content, length=None):
        super().__init__(content)
        self.headers = {"Content-Length": str(len(content) if length is None else length)}


class UbuntuDownloadTests(unittest.TestCase):
    def setUp(self):
        scratch = ubuntu.ROOT / "_tmp"
        scratch.mkdir(exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=scratch)
        self.addCleanup(tmp.cleanup)
        self.target = Path(tmp.name) / "Packages.xz"
        self.url = "https://snapshot.ubuntu.com/example"
        self.digest = hashlib.sha256(b"good").hexdigest()

    def test_recovers_from_500_then_truncated_transfer(self):
        failure = HTTPError(self.url, 500, "Internal Server Error", {}, None)
        with patch.object(ubuntu.urllib.request, "urlopen", side_effect=[
            failure, Response(b"partial", 100), Response(b"good"),
        ]) as fetch, patch.object(ubuntu.time, "sleep") as sleep:
            digest = ubuntu.download(self.url, self.target, expected_sha256=self.digest)
        self.assertEqual(digest, self.digest)
        self.assertEqual(self.target.read_bytes(), b"good")
        self.assertEqual(fetch.call_count, 3)
        self.assertEqual(sleep.call_count, 2)

    def test_persistent_server_error_and_permanent_404(self):
        for status, attempts in [(503, 4), (404, 1)]:
            with self.subTest(status=status), patch.object(ubuntu.urllib.request, "urlopen",
                    side_effect=HTTPError(self.url, status, "unavailable", {}, None)) as fetch, patch.object(ubuntu.time, "sleep"):
                self.target.write_bytes(b"previous")
                with self.assertRaisesRegex(RuntimeError, self.url):
                    ubuntu.download(self.url, self.target)
                self.assertEqual(fetch.call_count, attempts)
                self.assertEqual(self.target.read_bytes(), b"previous")

    def test_corrupt_download_does_not_become_a_verified_cache_entry(self):
        source = {"suite": "noble", "path": "Packages.xz", "url": self.url, "sha256": self.digest}
        with patch.object(ubuntu.urllib.request, "urlopen", side_effect=[Response(b"bad"), Response(b"good")]) as fetch:
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                ubuntu.verified_index(source, self.target.parent)
            self.assertEqual(list(self.target.parent.iterdir()), [])
            self.assertEqual(ubuntu.verified_index(source, self.target.parent).read_bytes(), b"good")
            self.assertEqual(fetch.call_count, 2)
