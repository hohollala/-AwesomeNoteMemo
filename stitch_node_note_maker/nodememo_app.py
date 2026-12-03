"""SQLite persistence and Windows launch modes for NodeMemo."""

import argparse
import base64
import hashlib
import json
import os
import re
import sqlite3
import sys
import tempfile
import threading
import uuid
import webbrowser
from contextlib import closing
from pathlib import Path
from time import monotonic

from nodememo_ai import ROOT, serve

SQLITE_BOARD_LIMIT = 16 * 1024 * 1024
SQLITE_BOARD_ID = 0x4E4D4244
SQLITE_BOARD_SCHEMA = "CREATE TABLE board_export (part INTEGER PRIMARY KEY, payload BLOB NOT NULL)"


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def validate_graph(graph):
    if not isinstance(graph, dict) or type(graph.get("version")) not in (int, str) or graph["version"] not in (1, "1.0"):
        raise ValueError("지원하는 보드 버전이 아닙니다.")
    if not isinstance(graph.get("nodes"), list) or not isinstance(graph.get("edges"), list):
        raise ValueError("보드의 노드와 연결선은 배열이어야 합니다.")
    ids = set()
    for node in graph["nodes"]:
        if not isinstance(node, dict):
            raise ValueError("노드 형식이 잘못됐습니다.")
        identity = node.get("id")
        name = node.get("title") if node.get("title") is not None else node.get("name")
        if not isinstance(identity, str) or not identity.strip() or identity in ids or not isinstance(name, str) or not name.strip():
            raise ValueError("노드에는 고유 ID와 이름이 필요합니다.")
        ids.add(identity)
    for edge in graph["edges"]:
        if not isinstance(edge, dict) or any(not isinstance(edge.get(key), str) or edge[key] not in ids for key in ("from", "to")):
            raise ValueError("존재하지 않는 노드에 연결된 선이 있습니다.")


def normalize_board(board):
    if not isinstance(board, dict):
        raise ValueError("보드 형식이 잘못됐습니다.")
    identity, name, graph = board.get("id"), board.get("name"), board.get("graph")
    if not isinstance(identity, str) or not identity.strip() or len(identity) > 200 or not isinstance(name, str) or not name.strip():
        raise ValueError("보드 ID와 이름이 필요합니다.")
    receipts = board.get("aiImports", [])
    if not isinstance(receipts, list) or any(not isinstance(receipt, str) for receipt in receipts):
        raise ValueError("AI 등록 기록의 형식이 잘못됐습니다.")
    validate_graph(graph)
    return {"id": identity, "name": name, "graph": graph, "aiImports": receipts}


class Conflict(Exception):
    pass


class Workspace:
    conflict_error = Conflict
    board_order = "ORDER BY position IS NULL, position, rowid"

    def __init__(self, path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self.connect()) as connection, connection:
            connection.executescript("""
                CREATE TABLE IF NOT EXISTS boards (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL, graph TEXT NOT NULL,
                    receipts TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1
                );
                CREATE TABLE IF NOT EXISTS migrations (source TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS appearance (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    theme TEXT NOT NULL CHECK (theme IN ('dark', 'light'))
                );
            """)
            connection.execute("BEGIN IMMEDIATE")
            if not any(row["name"] == "position" for row in connection.execute("PRAGMA table_info(boards)")):
                connection.execute("ALTER TABLE boards ADD COLUMN position INTEGER")

    def connect(self):
        connection = sqlite3.connect(self.path, timeout=5)
        connection.row_factory = sqlite3.Row
        return connection

    @staticmethod
    def board(row):
        return {
            "id": row["id"], "name": row["name"], "graph": json.loads(row["graph"]),
            "aiImports": json.loads(row["receipts"]), "revision": row["revision"],
        }

    def list_boards(self):
        with closing(self.connect()) as connection:
            return [self.board(row) for row in connection.execute(f"SELECT * FROM boards {self.board_order}")]

    def reorder(self, payload):
        before = payload.get("before") if isinstance(payload, dict) else None
        after = payload.get("after") if isinstance(payload, dict) else None
        if not all(isinstance(ids, list) and all(isinstance(i, str) for i in ids) for ids in (before, after)):
            raise ValueError("보드 순서가 올바르지 않습니다.")
        if len(before) != len(after) or len(set(before)) != len(before) or set(before) != set(after):
            raise ValueError("보드 순서가 올바르지 않습니다.")
        with closing(self.connect()) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            current = [row["id"] for row in connection.execute(f"SELECT id FROM boards {self.board_order}")]
            if before != current:
                raise Conflict("보드 목록이 변경됐습니다. 새로고침 후 다시 시도해 주세요.")
            connection.executemany("UPDATE boards SET position = ? WHERE id = ?", enumerate(after))
        return {"order": after}

    def appearance(self):
        with closing(self.connect()) as connection:
            row = connection.execute("SELECT theme FROM appearance WHERE id = 1").fetchone()
        return {"theme": row["theme"] if row else "dark"}

    def save_appearance(self, payload):
        theme = payload.get("theme") if isinstance(payload, dict) else None
        if theme not in ("dark", "light"):
            raise ValueError("테마는 dark 또는 light여야 합니다.")
        with closing(self.connect()) as connection, connection:
            connection.execute("INSERT OR REPLACE INTO appearance (id, theme) VALUES (1, ?)", (theme,))
        return {"theme": theme}

    @staticmethod
    def insert(connection, board):
        connection.execute("INSERT INTO boards (id, name, graph, receipts) VALUES (?, ?, ?, ?)",
                           (board["id"], board["name"], encode(board["graph"]), encode(board["aiImports"])))

    def create(self, payload):
        board = normalize_board(payload)
        with closing(self.connect()) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            if board["aiImports"]:
                receipt = board["aiImports"][0]
                for row in connection.execute("SELECT * FROM boards"):
                    if receipt in json.loads(row["receipts"]):
                        return self.board(row)
            self.insert(connection, board)
        return {**board, "revision": 1}

    def export_sqlite(self, identity):
        with closing(self.connect()) as connection:
            row = connection.execute("SELECT * FROM boards WHERE id = ?", (identity,)).fetchone()
        if row is None:
            raise Conflict("보드를 찾을 수 없습니다.")
        payload = encode({"name": row["name"], "graph": json.loads(row["graph"])}).encode("utf-8")
        if len(payload) > SQLITE_BOARD_LIMIT:
            raise ValueError("SQLite 파일은 16MB까지 저장할 수 있습니다.")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "board.sqlite3"
            with closing(sqlite3.connect(path)) as db, db:
                db.execute(f"PRAGMA application_id = {SQLITE_BOARD_ID}")
                db.execute("PRAGMA user_version = 1")
                db.execute(SQLITE_BOARD_SCHEMA)
                db.executemany("INSERT INTO board_export VALUES (?, ?)",
                               enumerate(payload[i:i + 65536] for i in range(0, len(payload), 65536)))
            if path.stat().st_size > SQLITE_BOARD_LIMIT:
                raise ValueError("SQLite 파일은 16MB까지 저장할 수 있습니다.")
            return {"file": base64.b64encode(path.read_bytes()).decode("ascii")}

    def import_sqlite(self, payload):
        raw = payload.get("file") if isinstance(payload, dict) else None
        if not isinstance(raw, str) or len(raw) > 4 * ((SQLITE_BOARD_LIMIT + 2) // 3):
            raise ValueError("SQLite 파일은 16MB까지 가져올 수 있습니다.")
        data = base64.b64decode(raw, validate=True)
        if len(data) > SQLITE_BOARD_LIMIT or not data.startswith(b"SQLite format 3\0"):
            raise ValueError("올바른 보드 SQLite 파일을 선택해 주세요.")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "board.sqlite3"
            path.write_bytes(data)
            try:
                with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
                    db.execute("PRAGMA trusted_schema = OFF")
                    schema = db.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'board_export'").fetchone()
                    if (db.execute("PRAGMA application_id").fetchone()[0] != SQLITE_BOARD_ID
                            or db.execute("PRAGMA user_version").fetchone()[0] != 1
                            or schema != (SQLITE_BOARD_SCHEMA,)):
                        raise ValueError("NodeMemo에서 저장한 보드 SQLite 파일을 선택해 주세요.")
                    chunks = bytearray()
                    for index, (part, chunk) in enumerate(db.execute("SELECT part, payload FROM board_export ORDER BY part")):
                        if part != index or not isinstance(chunk, bytes) or not 0 < len(chunk) <= 65536:
                            raise ValueError("보드 SQLite 데이터가 손상됐습니다.")
                        chunks.extend(chunk)
                        if len(chunks) > SQLITE_BOARD_LIMIT:
                            raise ValueError("SQLite 파일은 16MB까지 가져올 수 있습니다.")
                board = json.loads(chunks.decode("utf-8"))
            except sqlite3.Error as error:
                raise ValueError("보드 SQLite 파일을 읽을 수 없습니다.") from error
        if not isinstance(board, dict):
            raise ValueError("보드 SQLite 데이터가 올바르지 않습니다.")
        return self.create({"id": str(uuid.uuid4()), "name": board.get("name"), "graph": board.get("graph")})

    def save(self, identity, payload):
        if not isinstance(payload, dict) or type(payload.get("revision")) is not int:
            raise ValueError("보드의 저장 버전이 필요합니다.")
        graph = payload.get("graph")
        validate_graph(graph)
        receipt = payload.get("receipt")
        if receipt is not None and not isinstance(receipt, str):
            raise ValueError("AI 등록 기록의 형식이 잘못됐습니다.")
        with closing(self.connect()) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT * FROM boards WHERE id = ?", (identity,)).fetchone()
            if not row:
                raise Conflict("보드를 찾을 수 없습니다. 홈에서 다시 열어 주세요.")
            board = self.board(row)
            if receipt and receipt in board["aiImports"]:
                return board
            if board["revision"] != payload["revision"]:
                raise Conflict("다른 화면에서 보드가 변경됐습니다. 새로고침 후 다시 시도해 주세요.")
            if receipt:
                board["aiImports"].append(receipt)
            connection.execute("UPDATE boards SET graph = ?, receipts = ?, revision = revision + 1 WHERE id = ?",
                               (encode(graph), encode(board["aiImports"]), identity))
        return {**board, "graph": graph, "revision": board["revision"] + 1}

    def delete(self, identity, payload):
        revision = payload.get("revision") if isinstance(payload, dict) else None
        if type(revision) is not int or not 1 <= revision <= 2**63 - 1:
            raise ValueError("보드의 저장 버전이 필요합니다.")
        with closing(self.connect()) as connection, connection:
            result = connection.execute("DELETE FROM boards WHERE id = ? AND revision = ?", (identity, revision))
            if result.rowcount != 1:
                raise Conflict("보드가 변경됐거나 이미 삭제됐습니다. 새로고침 후 다시 시도해 주세요.")
        return {"id": identity}

    def migrate(self, payload):
        if not isinstance(payload, list):
            raise ValueError("이전 보드 목록의 형식이 잘못됐습니다.")
        self.merge_boards((normalize_board(board) for board in payload), "(이전 브라우저)")
        return self.list_boards()

    def merge_boards(self, boards, conflict_label, source=None, theme=None):
        with closing(self.connect()) as connection, connection:
            connection.execute("BEGIN IMMEDIATE")
            if source and connection.execute("SELECT 1 FROM migrations WHERE source = ?", (source,)).fetchone():
                return
            for board in boards:
                fingerprint = hashlib.sha256(encode(board).encode("utf-8")).hexdigest()
                if connection.execute("SELECT 1 FROM migrations WHERE source = ?", (fingerprint,)).fetchone():
                    continue
                existing = connection.execute("SELECT * FROM boards WHERE id = ?", (board["id"],)).fetchone()
                if existing:
                    current = self.board(existing)
                    if any(current[key] != board[key] for key in ("name", "graph", "aiImports")):
                        self.insert(connection, {
                            **board, "id": str(uuid.uuid4()), "name": f"{board['name']} {conflict_label}",
                        })
                else:
                    self.insert(connection, board)
                connection.execute("INSERT INTO migrations VALUES (?)", (fingerprint,))
            if theme in ("light", "dark"):
                connection.execute("INSERT OR IGNORE INTO appearance (id, theme) VALUES (1, ?)", (theme,))
            if source:
                connection.execute("INSERT INTO migrations VALUES (?)", (source,))

    def import_legacy_database(self, path):
        path = path.resolve()
        if path == self.path.resolve() or not path.is_file():
            return
        source_key = "legacy-sqlite:" + os.path.normcase(str(path))
        with closing(self.connect()) as db:
            if db.execute("SELECT 1 FROM migrations WHERE source = ?", (source_key,)).fetchone():
                return

        try:
            with tempfile.TemporaryDirectory(prefix="nodememo-migration-") as directory:
                target = Path(directory) / "snapshot.sqlite3"
                deadline = monotonic() + 10

                def check_lock(status, _remaining, _total):
                    if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) and monotonic() > deadline:
                        raise sqlite3.OperationalError("이전 앱에서 SQLite 파일을 사용 중입니다.")

                with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as legacy:
                    with closing(sqlite3.connect(target)) as snapshot:
                        legacy.backup(snapshot, pages=256, progress=check_lock)
                        snapshot.row_factory = sqlite3.Row
                        snapshot.execute("PRAGMA trusted_schema = OFF")
                        schema = snapshot.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'boards'").fetchone()
                        if not schema or not re.match(r"CREATE TABLE\b", schema["sql"] or "", re.IGNORECASE):
                            raise ValueError("기존 보드 테이블을 찾을 수 없습니다.")
                        theme = None
                        if snapshot.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'appearance'").fetchone():
                            setting = snapshot.execute("SELECT theme FROM appearance WHERE id = 1").fetchone()
                            theme = setting["theme"] if setting else None
                        rows = snapshot.execute("SELECT id, name, graph, receipts, revision FROM boards ORDER BY rowid")
                        self.merge_boards((normalize_board(self.board(row)) for row in rows),
                                          "(이전 데이터)", source=source_key, theme=theme)
        except (OSError, sqlite3.Error, ValueError, IndexError) as error:
            raise OSError(f"이전 SQLite 파일을 가져올 수 없습니다.\n{path}\n{error}") from error


def executable_directory():
    return Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else ROOT.parent


def data_path(mode, override=None):
    if override:
        return Path(override).resolve() / "workspace.sqlite3"
    if os.name == "nt":
        return Path.home() / ".NodeMemo" / "workspace.sqlite3"
    if mode == "portable":
        return executable_directory() / "data" / "workspace.sqlite3"
    return Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share")) / "NodeMemo" / "workspace.sqlite3"


def legacy_database_paths(mode):
    base = executable_directory()
    portable = base / "data" / "workspace.sqlite3"
    app_data = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    installed = app_data / "NodeMemo" / "workspace.sqlite3"
    yield from ((portable, installed) if mode == "portable" else (installed, portable))
    dist = base if base.name.lower() == "dist" else base.parent
    if dist.name.lower() != "dist":
        return
    yield dist / "data" / "workspace.sqlite3"
    previous = []
    for sibling in dist.iterdir():
        version = re.fullmatch(r"windows-(\d+)\.(\d+)\.(\d+)", sibling.name, re.IGNORECASE)
        if version:
            previous.append((tuple(map(int, version.groups())), sibling))
    for _, sibling in sorted(previous, reverse=True):
        yield sibling / "data" / "workspace.sqlite3"


def open_workspace(mode, override=None):
    workspace = Workspace(data_path(mode, override))
    if os.name == "nt" and override is None:
        for legacy in dict.fromkeys(legacy_database_paths(mode)):
            workspace.import_legacy_database(legacy)
    return workspace


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("installed", "portable"), default="installed")
    parser.add_argument("--data-dir", type=Path)
    parser.add_argument("--port", type=int)
    parser.add_argument("--migration-origin", action="store_true",
                        help="Allow the existing browser app at 127.0.0.1:8765 to migrate into this database.")
    parser.add_argument("--open", action="store_true")
    args = parser.parse_args()
    port = args.port or (8768 if args.mode == "installed" else 8769)
    try:
        path = data_path(args.mode, args.data_dir)
        if path.resolve().is_relative_to(ROOT):
            parser.error("SQLite data must be stored outside the directory serving the web interface.")
        workspace = open_workspace(args.mode, args.data_dir)
        print(f"NodeMemo SQLite: {path}", flush=True)
        on_ready = None
        if args.open:
            on_ready = lambda bound_port, _shutdown: threading.Thread(
                target=webbrowser.open, args=(f"http://127.0.0.1:{bound_port}/",), daemon=True,
            ).start()
        serve(port, workspace=workspace, migration_origin=args.migration_origin, on_ready=on_ready)
    except (OSError, sqlite3.Error) as error:
        parser.exit(1, f"NodeMemo SQLite: {error}\n")


if __name__ == "__main__":
    main()

