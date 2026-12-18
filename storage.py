"""Private, local Moodle index and download history. No cookies or signed URLs."""
import hashlib
import json
import sqlite3
import time
from contextlib import closing, contextmanager
from pathlib import Path

import bridge


class Store:
    def __init__(self, session, account):
        bridge.prepare_runtime()
        self.path = bridge.RUNTIME / "index.sqlite3"
        self.path.touch(mode=0o600, exist_ok=True)
        self.session = session
        self.account = account or session
        with self.db() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS listings(
                session TEXT, course INTEGER, deep INTEGER, expires REAL, data TEXT,
                PRIMARY KEY(session, course, deep))""")
            db.execute("""CREATE TABLE IF NOT EXISTS downloads(
                account TEXT, course INTEGER, url TEXT, data TEXT,
                PRIMARY KEY(account, course, url))""")
            db.execute("DELETE FROM listings WHERE expires <= ? OR session != ?", (time.time(), session))

    @contextmanager
    def db(self):
        with closing(sqlite3.connect(self.path, timeout=3)) as conn, conn:
            yield conn

    def invalidate(self, course):
        with self.db() as db:
            db.execute("DELETE FROM listings WHERE course=?", (course,))

    def listing(self, course, deep):
        with self.db() as db:
            row = db.execute("SELECT data FROM listings WHERE session=? AND course=? AND deep=? AND expires>?",
                             (self.session, course, deep, time.time())).fetchone()
        return json.loads(row[0]) if row else None

    def save_listing(self, course, deep, data, seconds):
        with self.db() as db:
            db.execute("INSERT OR REPLACE INTO listings VALUES(?,?,?,?,?)",
                       (self.session, course, deep, time.time() + seconds, json.dumps(data)))

    def history(self, course):
        with self.db() as db:
            return {url: json.loads(data) for url, data in db.execute(
                "SELECT url,data FROM downloads WHERE account=? AND course=?", (self.account, course))}

    def record(self, course, url, entry):
        with self.db() as db:
            db.execute("INSERT OR REPLACE INTO downloads VALUES(?,?,?,?)",
                       (self.account, course, url, json.dumps(entry)))


def digest(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def intact(entry, root):
    try:
        path = Path(entry["path"])
        return (path.resolve().is_relative_to(root.resolve()) and path.is_file() and
                not path.is_symlink() and path.stat().st_size == entry["bytes"] and digest(path) == entry["sha256"])
    except (OSError, KeyError, ValueError):
        return False
