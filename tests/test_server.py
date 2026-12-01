import base64
import concurrent.futures
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from mcp.server.fastmcp.exceptions import ToolError

import server


def file_replies(payload):
    yield {"file": {"name": "folder\\Lecture notes.pdf", "bytes": len(payload)}}
    yield {"chunk": base64.b64encode(payload).decode()}
    yield {"done": True}


class DownloadTests(unittest.TestCase):
    def setUp(self):
        temporary = self.enterContext(TemporaryDirectory())
        self.downloads = Path(temporary) / "downloads"
        self.enterContext(patch.object(server, "DOWNLOAD_DIR", self.downloads))

    def test_concurrent_downloads_preserve_both_files_and_bytes(self):
        with patch.object(server, "exchange", side_effect=lambda op, url: file_replies(url.encode())):
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as tasks:
                first, second = tasks.map(server.download_file, ("first content", "second content"))
        self.assertEqual({first["filename"], second["filename"]}, {"Lecture notes.pdf", "Lecture notes (2).pdf"})
        self.assertEqual(Path(first["path"]).read_bytes(), b"first content")
        self.assertEqual(Path(second["path"]).read_bytes(), b"second content")
        self.assertEqual(len(list(self.downloads.iterdir())), 2)

    def test_interrupted_and_inconsistent_downloads_are_discarded(self):
        interrupted = [{"file": {"name": "notes.pdf", "bytes": 3}}, {"chunk": "YWJj"}]
        short = [{"file": {"name": "notes.pdf", "bytes": 5}}, {"chunk": "YWJj"}, {"done": True}]
        for replies in (interrupted, short):
            with self.subTest(replies=replies), patch.object(server, "exchange", return_value=(frame for frame in replies)):
                with self.assertRaisesRegex(ToolError, "download ended early"):
                    server.download_file("file")
                self.assertEqual(list(self.downloads.iterdir()), [])

    def test_corrupt_and_oversized_chunks_are_discarded(self):
        corrupt = [{"file": {"name": "notes.pdf", "bytes": None}}, {"chunk": "?"}]
        oversized = [{"file": {"name": "notes.pdf", "bytes": None}}, {"chunk": "YWJj"}]
        for replies, message in [(corrupt, "invalid download"), (oversized, "exceeds the 200 MiB download limit")]:
            with (
                self.subTest(replies=replies),
                patch.object(server, "exchange", return_value=(frame for frame in replies)),
                patch.object(server, "MAX_FILE_BYTES", 2),
            ):
                with self.assertRaisesRegex(ToolError, message):
                    server.download_file("file")
                self.assertEqual(list(self.downloads.iterdir()), [])


class MaterialsTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(server, "cache", {}))
        self.items = [
            {"title": "Week 10 notes", "kind": "resource", "section": "Week 10"},
            {"title": "Week 1 lab", "kind": "file", "section": "Week 1"},
            {"title": "C notes", "kind": "resource", "section": "Week 1"},
        ]
        self.course = {"id": 42, "name": "Principles of Programming", "code": "COMP0002"}

    def test_course_pagination_and_cache_refresh(self):
        with patch.object(server, "chrome_call", return_value={"materials": self.items, "warnings": []}) as call:
            first = server.course_materials(42, limit=2)
            second = server.course_materials(42, limit=2, offset=first["next_offset"])
            self.assertEqual(first["materials"] + second["materials"], self.items)
            self.assertIsNone(second["next_offset"])
            self.assertEqual(call.call_count, 1)
            server.course_materials(42, refresh=True)
            self.assertEqual(call.call_count, 2)

    def test_search_distinguishes_week_numbers_and_paginates(self):
        def chrome_call(operation, **kwargs):
            if operation == "courses":
                return [self.course]
            return {"materials": self.items, "warnings": []}

        with patch.object(server, "chrome_call", side_effect=chrome_call):
            first = server.search_materials("week 1", 42, limit=1)
            second = server.search_materials("week 1", 42, limit=1, offset=first["next_offset"])
        self.assertEqual([r["title"] for r in first["matches"] + second["matches"]], ["Week 1 lab", "C notes"])
        self.assertIsNone(second["next_offset"])

    def test_default_week_search_stops_at_index_results(self):
        with patch.object(server, "get", side_effect=[
            [self.course], {"materials": self.items, "warnings": []},
        ]) as get:
            result = server.search_materials("week 10", 42)
        self.assertEqual(result["total"], 1)
        self.assertFalse(result["deep"])
        self.assertEqual(get.call_count, 2)
        self.assertEqual(get.call_args.kwargs, {"course_id": 42, "deep": False, "refresh": False})

    def test_default_filename_search_checks_attachments_after_an_index_miss(self):
        attached = {"title": "Lab guide", "filename": "Lab guide.pdf", "kind": "file"}
        with patch.object(server, "get", side_effect=[
            [self.course], {"materials": self.items, "warnings": []},
            {"materials": [attached], "warnings": []},
        ]) as get:
            result = server.search_materials("Lab guide.pdf", 42)
        self.assertEqual(result["matches"][0]["filename"], attached["filename"])
        self.assertTrue(result["deep"])
        self.assertEqual(get.call_args.kwargs, {
            "course_id": 42, "deep": True, "refresh": False, "target_filename": "Lab guide.pdf",
        })

    def test_explicit_search_modes_do_not_fall_back_or_stop_early(self):
        for deep in (True, False):
            with self.subTest(deep=deep), patch.object(server, "get", side_effect=[
                [self.course], {"materials": self.items, "warnings": []},
            ]) as get:
                result = server.search_materials("Lab guide.pdf", 42, deep=deep)
            self.assertEqual(result["total"], 0)
            self.assertEqual(result["deep"], deep)
            self.assertEqual(get.call_args.kwargs, {"course_id": 42, "deep": deep, "refresh": False})

    def test_scoped_deep_search_automatically_continues_until_complete(self):
        pending = {"materials": self.items[:1], "warnings": ["More pages."], "scan_pending": True}
        complete = {"materials": self.items, "warnings": []}
        with patch.object(server, "get", side_effect=[[self.course], pending, pending, complete]) as get:
            result = server.search_materials("week 1", 42, deep=True, limit=1)
        self.assertEqual(get.call_count, 4)
        self.assertEqual(result["total"], 2)
        self.assertEqual(result["next_offset"], 1)
        self.assertNotIn("scan_pending", result)

    def test_unfinished_scan_keeps_results_and_waits_to_offer_pagination(self):
        pending = {"materials": self.items, "warnings": ["More pages."], "scan_pending": True}
        with patch.object(server, "get", side_effect=[pending, pending, pending]) as get:
            result = server.course_materials(42, deep=True, limit=1)
        self.assertEqual(get.call_count, 3)
        self.assertEqual(result["total"], 3)
        self.assertTrue(result["scan_pending"])
        self.assertIsNone(result["next_offset"])

    def test_bridge_error_on_a_continuation_preserves_partial_results(self):
        pending = {"materials": self.items, "warnings": ["More pages."], "scan_pending": True}
        with patch.object(server, "get", side_effect=[pending, server.ToolError("Bridge stopped responding.")]):
            result = server.course_materials(42, deep=True)
        self.assertEqual(result["materials"], self.items)
        self.assertEqual(result["warnings"], ["More pages.", "Bridge stopped responding."])
        self.assertTrue(result["scan_pending"])

    def test_deep_refresh_only_restarts_the_first_slice(self):
        pending = {"materials": self.items, "warnings": ["More pages."], "scan_pending": True}
        complete = {"materials": self.items, "warnings": []}
        with patch.object(server, "chrome_call", side_effect=[pending, complete]) as call:
            server.course_materials(42, deep=True, refresh=True)
        self.assertTrue(call.call_args_list[0].kwargs["restart_scan"])
        self.assertNotIn("restart_scan", call.call_args_list[1].kwargs)

    def test_partial_scans_are_reported_and_not_cached(self):
        partial = {"materials": self.items, "warnings": ["Some sections could not be loaded."]}
        with patch.object(server, "chrome_call", return_value=partial) as call:
            self.assertEqual(server.course_materials(42)["warnings"], partial["warnings"])
            server.course_materials(42)
            self.assertEqual(call.call_count, 2)

    def test_cross_course_search_keeps_matches_when_another_course_fails(self):
        other_course = {"id": 43, "name": "Another Course", "code": "COMP0043"}

        def chrome_call(operation, **kwargs):
            if operation == "courses":
                return [other_course, self.course]
            if kwargs["course_id"] == other_course["id"]:
                raise server.MoodleError("Moodle request timed out.")
            return {"materials": self.items, "warnings": []}

        with patch.object(server, "chrome_call", side_effect=chrome_call):
            result = server.search_materials("C notes")
        self.assertEqual([item["course_id"] for item in result["matches"]], [42])
        self.assertEqual(result["warnings"], ["COMP0043: Moodle request timed out."])


if __name__ == "__main__":
    unittest.main()
