import asyncio
import base64
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import bridge
import browser
import install
import server


COURSE = {"id": 17, "name": "Engineering", "code": "ENGF0001"}
BASE = "https://moodle.ucl.ac.uk"
URL = BASE + "/pluginfile.php/6/mod_resource/content/1/Guide.pdf"


def item(title="Guide.pdf", section="W01", url=URL, kind="file"):
    return dict(title=title, section=section, url=url, kind=kind)


def listing(*items, pending=False):
    data = dict(materials=list(items), warnings=[])
    if pending:
        data.update(scan_pending=True, warnings=["Continue"])
    return data


def payload(data=b"abc"):
    yield {"file": {"name": "Guide.pdf", "bytes": len(data), "etag": '"v1"'}}
    yield {"chunk": base64.b64encode(data).decode()}
    yield {"done": True}


class Workflows(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        runtime = self.root / "runtime"
        self.enterContext(patch.object(bridge, "RUNTIME", runtime))
        self.enterContext(patch.object(install, "RUNTIME", runtime))
        self.enterContext(patch.object(server, "DOWNLOAD_DIR", self.root / "Downloads" / "Moodle MCP"))
        self.enterContext(patch.dict(os.environ, {"UCL_MOODLE_AUTO_CHROMIUM": "0"}))
        self.identity = dict(courses=[COURSE], account="person", session="A")
        self.listings = [listing(item())]
        self.requests = []
        self.enterContext(patch.object(server, "chrome_call", side_effect=self.reply))
        self.transfer = self.enterContext(patch.object(server, "exchange", side_effect=lambda *a, **k: payload()))

    def reply(self, op, **args):
        if op == "courses":
            return self.identity
        if op == "assessments":
            return {url: {"deadline": "Due: 18 May"} for url in args["urls"]}
        self.requests.append(args)
        return self.listings.pop(0)

    def call(self, name, **args):
        result = asyncio.run(server.mcp.call_tool(name, args))
        return json.loads(result[0].text)

    def sync(self, **args):
        return self.call("sync_materials", course_id=17, **args)

    def test_refresh_bypasses_complete_listing_on_every_pass(self):
        self.listings = [listing(item("old")), listing(item("first"), pending=True), listing(item("new"))]
        self.call("course_materials", course_id=17, deep=True)
        result = self.call("course_materials", course_id=17, deep=True, refresh=True)
        self.assertEqual(result["materials"][0]["title"], "new")
        self.assertEqual([bool(req.get("restart_scan")) for req in self.requests], [False, True, False])

    def test_session_change_drops_index_and_account_change_separates_history(self):
        self.sync(preview=False)
        self.assertEqual(self.sync()["files"][0]["status"], "unchanged")
        self.assertEqual(len(self.requests), 1)
        self.identity.update(session="B", account="other")
        self.listings.append(listing(item("Different")))
        row = self.sync()["files"][0]
        self.assertEqual(row["title"], "Different")
        self.assertEqual(row["status"], "new")
        self.assertEqual(len(self.requests), 2)

    def test_week_number_must_belong_to_week(self):
        self.listings = [listing(item("Week 10 notes", "Term 1"), item("Week 2", "Assignment 1"),
                                 item("Week_01_notes.pdf", ""), item("W1", ""), item("Week 1", ""))]
        for query in ("week 1", "week_01", "W1", "wk-1"):
            data = self.call("search_materials", query=query, course_id=17)
            self.assertEqual({m["title"] for m in data["matches"]}, {"Week_01_notes.pdf", "W1", "Week 1"})

    def test_near_filename_does_not_block_exact_file(self):
        self.listings = [listing(item("Lab guide solutions.pdf")), listing(item("Lab guide.pdf"))]
        data = self.call("search_materials", query="Lab guide.pdf", course_id=17)
        self.assertTrue(data["deep"])
        self.assertEqual(data["matches"][0]["title"], "Lab guide.pdf")

    def test_partial_search_returns_resume_ids(self):
        courses = [dict(COURSE, id=i) for i in range(1, 13)]
        self.identity["courses"] = courses
        self.listings = [listing(item(), pending=True) for _ in courses]
        data = self.call("search_materials", query="Guide", deep=True)
        self.assertEqual(len(self.requests), 6)
        self.assertEqual(data["remaining_course_ids"], list(range(1, 13)))
        self.listings = [listing(item())]
        data = self.call("search_materials", query="Guide", deep=True, course_ids=[12])
        self.assertEqual(data["matches"][0]["course_id"], 12)

    def test_no_new_work_after_deadline(self):
        token = server.current.set(([COURSE], None, time.monotonic() + 1))
        try:
            self.assertEqual(server.search_materials("notes")["remaining_course_ids"], [17])
            self.assertFalse(self.requests)
        finally:
            server.current.reset(token)

    def test_preview_then_incremental_sync_and_local_edit(self):
        self.assertEqual(self.sync(week=1)["files"][0]["status"], "new")
        self.assertFalse(server.DOWNLOAD_DIR.exists())
        self.assertEqual(self.sync(week=2)["total"], 0)
        out = self.sync(week=1, preview=False)["files"][0]
        path = Path(out["path"])
        self.assertEqual(path.relative_to(server.DOWNLOAD_DIR).parts, ("ENGF0001 (17)", "Week 01", "Guide.pdf"))
        self.assertEqual(self.sync(preview=False)["files"][0]["status"], "unchanged")
        self.assertEqual(self.transfer.call_count, 1)
        path.write_bytes(b"xyz")
        self.assertEqual(self.sync()["files"][0]["status"], "missing_or_edited")
        other = self.sync(preview=False)["files"][0]
        self.assertEqual(Path(other["path"]).read_bytes(), b"abc")
        self.assertEqual(path.read_bytes(), b"xyz")

    def test_revision_change_and_same_payload(self):
        self.sync(preview=False)
        self.listings = [listing(item(url=URL.replace("/content/1/", "/content/2/")))]
        self.assertEqual(self.sync(refresh=True)["files"][0]["status"], "changed")
        self.assertEqual(self.sync(preview=False)["files"][0]["status"], "unchanged")
        self.assertEqual(len(list(server.DOWNLOAD_DIR.rglob("*.pdf"))), 1)

    def test_unknown_revision_uses_etag_and_respects_file_edits(self):
        self.listings = [listing(item(url=BASE + "/mod/resource/view.php?id=8", kind="resource"))]
        self.sync(preview=False)
        self.assertEqual(self.sync()["files"][0]["status"], "verify")
        self.transfer.side_effect = lambda *a, **kw: (r for r in [{"done": True, "unchanged": True}])
        self.assertEqual(self.sync(preview=False)["files"][0]["status"], "unchanged")
        self.assertEqual(self.transfer.call_args.kwargs["etag"], '"v1"')

    def test_only_complete_scans_report_missing_downloads(self):
        path = self.sync(preview=False)["files"][0]["path"]
        self.listings = [{"warnings": ["partial"], "materials": []}, listing()]
        self.assertEqual(self.sync(refresh=True)["no_longer_listed"], [])
        self.assertEqual(self.sync(refresh=True, week=1)["no_longer_listed"], [])
        self.assertEqual(self.sync()["no_longer_listed"], [path])
        self.assertTrue(Path(path).exists())

    def test_failure_isolated_and_selection_restricted(self):
        other = URL + "2"
        self.listings = [listing(item(), item(url=other))]
        self.transfer.side_effect = [bridge.MoodleError("missing"), payload()]
        data = self.sync(preview=False)
        self.assertEqual(data["failed_urls"], [URL])
        self.assertEqual(data["files"][1]["status"], "downloaded")
        self.assertEqual(self.sync(preview=False, urls=["not in course"])["total"], 0)
        self.assertEqual(self.transfer.call_count, 2)

    def test_single_download_fresh_directory_and_no_duplicate(self):
        files = [self.call("download_file", url=URL) for _ in range(2)]
        self.assertEqual(files[0]["path"], files[1]["path"])
        self.assertTrue(files[1]["unchanged"])

    def test_assessments_exclude_resources_and_paginate(self):
        self.listings = [listing(item(), item(kind="assign"), item(kind="quiz", url=URL+"2"))]
        data = self.call("list_assessments", course_id=17, limit=1)
        self.assertEqual(data["next_offset"], 1)
        self.assertEqual(data["total"], 2)
        self.assertEqual(data["assessments"][0]["deadline"], "Due: 18 May")

    def test_chromium_lifecycle(self):
        with patch.object(browser, "enabled", return_value=True), patch.object(browser, "connected", return_value=True), \
             patch("subprocess.Popen") as launch:
            with browser.browser_session():
                pass
            launch.assert_not_called()
        with patch.object(browser, "enabled", return_value=True), patch.object(browser, "running", return_value=False), \
             patch.object(browser, "connected", side_effect=[False, True]), patch("shutil.which", return_value="chromium"), \
             patch("subprocess.Popen") as launch:
            launch.return_value.poll.return_value = None
            with self.assertRaises(RuntimeError), browser.browser_session():
                raise RuntimeError("cancel")
            launch.return_value.terminate.assert_called_once()
            launch.return_value.wait.assert_called_once()

    def test_linux_installer(self):
        config = self.root / "config"
        with patch.dict(os.environ, {"CHROME_CONFIG_HOME": str(config)}), patch("builtins.print"):
            install.install(False, "chromium", True)
            manifest = config / "chromium" / "NativeMessagingHosts" / (bridge.HOST + ".json")
            self.assertTrue(Path(json.loads(manifest.read_text())["path"]).exists())
            self.assertTrue((bridge.RUNTIME / "auto-chromium").exists())
            install.install(False, "chromium")
            self.assertFalse((bridge.RUNTIME / "auto-chromium").exists())
