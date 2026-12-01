import fcntl
import threading
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import bridge


class EchoPort:
    def request(self, request):
        yield {"result": request["args"]}


class BridgeTests(unittest.TestCase):
    def setUp(self):
        runtime = self.enterContext(TemporaryDirectory(prefix="mcp-", dir="/tmp"))
        socket = Path(runtime) / "test.sock"
        self.enterContext(patch.object(bridge, "SOCKET", socket))
        server = self.enterContext(bridge.NativeServer(str(socket), bridge.RequestHandler))
        server.port = EchoPort()
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 1)
        self.addCleanup(server.shutdown)

    def test_file_link_with_unicode_survives_json_framing(self):
        path = ("漢😀" * 20 + "/") * 30
        url = "https://moodle.ucl.ac.uk/pluginfile.php/7/mod_resource/content/0/" + path + "notes.pdf"
        self.assertLess(len(url), 4000)
        self.assertGreater(len(bridge.encode({"url": url})), 8192)
        self.assertEqual(bridge.chrome_call("download", url=url), {"url": url})

    def test_unknown_operation_reports_a_bridge_error(self):
        with self.assertRaisesRegex(bridge.MoodleError, "Unknown Moodle bridge operation"):
            bridge.chrome_call("unknown")

    def test_overlong_request_reports_a_bridge_error(self):
        with self.assertRaisesRegex(bridge.MoodleError, "request is too large"):
            bridge.chrome_call("download", url="x" * bridge.MAX_REQUEST_BYTES)

    def test_replacement_host_waits_for_previous_host_to_release_lock(self):
        lock_path = bridge.SOCKET.with_suffix(".lock")
        with lock_path.open("a") as previous, lock_path.open("a") as replacement:
            fcntl.flock(previous, fcntl.LOCK_EX)
            real_flock = fcntl.flock
            attempted = threading.Event()

            def observed_flock(lock, flags):
                try:
                    return real_flock(lock, flags)
                except BlockingIOError:
                    attempted.set()
                    raise

            def release_previous_host():
                attempted.wait(1)
                real_flock(previous, fcntl.LOCK_UN)

            release = threading.Thread(target=release_previous_host, daemon=True)
            with patch.object(fcntl, "flock", side_effect=observed_flock):
                release.start()
                try:
                    self.assertTrue(bridge.acquire_profile_lock(replacement))
                    self.assertTrue(attempted.is_set())
                finally:
                    release.join(1)


if __name__ == "__main__":
    unittest.main()
