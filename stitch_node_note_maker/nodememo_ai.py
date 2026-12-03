"""Local handoff from a document-reading AI agent to NodeMemo."""

import argparse
import json
import math
import os
import re
import sqlite3
import tempfile
import uuid
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from time import monotonic
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlencode, urlsplit
from urllib.request import ProxyHandler, Request, build_opener
from xml.etree import ElementTree
from zipfile import BadZipFile, ZipFile

ROOT = Path(__file__).resolve().parent
HOST = "127.0.0.1"
PORT = 8766
UI_ORIGIN = f"http://{HOST}:8765"
API = "/api/ai/boards"
MAX_BODY = 2 * 1024 * 1024
JOB_TTL = 60 * 60
MAX_JOBS = 32
NS = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
W = "{" + NS["w"] + "}"


def extract_docx(path):
    with ZipFile(path) as archive:
        def read_xml(name):
            if archive.getinfo(name).file_size > 16 * 1024 * 1024:
                raise ValueError("Word XML section is too large.")
            return ElementTree.fromstring(archive.read(name))

        document = read_xml("word/document.xml")
        styles = {}
        if "word/styles.xml" in archive.namelist():
            for style in read_xml("word/styles.xml").findall("w:style", NS):
                name = style.find("w:name", NS)
                if name is not None:
                    styles[style.get(W + "styleId")] = name.get(W + "val")

    def paragraph_text(paragraph):
        return "".join(
            node.text or "" if node.tag == W + "t" else
            "\t" if node.tag == W + "tab" else "\n"
            for node in paragraph.iter()
            if node.tag in {W + "t", W + "tab", W + "br", W + "cr"}
        ).strip()

    blocks = []
    section = []
    for element in document.find("w:body", NS):
        if element.tag == W + "p":
            text = paragraph_text(element)
            if not text:
                continue
            style = element.find("w:pPr/w:pStyle", NS)
            style_id = style.get(W + "val", "") if style is not None else ""
            style_name = styles.get(style_id, style_id) or ""
            outline = element.find("w:pPr/w:outlineLvl", NS)
            heading = re.fullmatch(r"(?:heading|제목)\s*([1-9])", style_name, re.IGNORECASE)
            level = int(heading[1]) if heading else None
            outline_value = outline.get(W + "val", "") if outline is not None else ""
            if outline_value in "012345678" and len(outline_value) == 1:
                level = int(outline_value) + 1
            if level:
                section = section[:level - 1]
                section.extend([""] * (level - 1 - len(section)))
                section.append(text)
            blocks.append({"kind": "heading" if level else "paragraph", "text": text,
                           "section": [part for part in section if part], **({"level": level} if level else {})})
        elif element.tag == W + "tbl":
            rows = [["\n".join(filter(None, (paragraph_text(p) for p in cell.findall("w:p", NS))))
                     for cell in row.findall("w:tc", NS)] for row in element.findall("w:tr", NS)]
            blocks.append({"kind": "table", "rows": rows, "section": [part for part in section if part]})
    if not blocks:
        raise ValueError("No editable body text was found in the Word document.")
    return blocks


def extract_document(path):
    source = path.resolve(strict=True)
    match source.suffix.lower():
        case ".docx":
            blocks = extract_docx(source)
        case ".doc":
            if os.name != "nt":
                raise ValueError("Legacy .doc requires Microsoft Word on Windows. Convert it to .docx and retry.")
            try:
                from pywintypes import com_error
                from win32com.client import DispatchEx
            except ImportError as error:
                raise ValueError("Legacy .doc requires pywin32 and Microsoft Word. Convert it to .docx or install pywin32.") from error
            with tempfile.TemporaryDirectory(prefix="nodememo-word-") as folder:
                converted = Path(folder) / "source.docx"
                try:
                    word = DispatchEx("Word.Application")
                    try:
                        word.Visible = False
                        word.DisplayAlerts = 0
                        word.AutomationSecurity = 3
                        word.Options.UpdateLinksAtOpen = False
                        doc = word.Documents.Open(str(source), ConfirmConversions=False, ReadOnly=True, AddToRecentFiles=False)
                        try:
                            doc.SaveAs2(str(converted), FileFormat=16, AddToRecentFiles=False)
                        finally:
                            doc.Close(0)
                    finally:
                        word.Quit(0)
                except (AttributeError, com_error) as error:
                    raise ValueError("Word could not open the .doc file locally. Open it in Word or convert it to .docx and retry.") from error
                blocks = extract_docx(converted)
        case _:
            raise ValueError("Choose a .doc or .docx file.")
    return {"source": source.name, "title": source.stem,
            "blocks": [dict(block, index=index) for index, block in enumerate(blocks, 1)]}


def text(value, field, limit, required=False):
    if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
        raise ValueError(f"{field} must contain at most {limit} characters" + (" and be nonempty." if required else "."))
    return value


def normalize_graph(payload):
    if not isinstance(payload, dict):
        raise ValueError("The plan must be a JSON object.")
    title = text(payload.get("title"), "title", 100, required=True).strip()

    def edges(values, ids, field):
        if not isinstance(values, list) or len(values) > 3000:
            raise ValueError(f"{field} must be an array with at most 3000 items.")
        result = []
        pairs = set()
        for edge in values:
            if not isinstance(edge, dict):
                raise ValueError(f"{field} items must be objects.")
            source, target = edge.get("from"), edge.get("to")
            if not isinstance(source, str) or not isinstance(target, str) or source not in ids or target not in ids or source == target:
                raise ValueError(f"{field} must reference two different IDs in the same canvas.")
            if (source, target) in pairs:
                raise ValueError(f"{field} contains a duplicate connection.")
            pairs.add((source, target))
            result.append({"id": str(uuid.uuid4()), "from": source, "to": target})
        return result

    def nodes(values, nested=False):
        if not isinstance(values, list) or len(values) > 200 or (not nested and not values):
            raise ValueError("Provide 1–200 top-level nodes and up to 200 children per node.")
        result = []
        ids = set()
        for index, node in enumerate(values):
            if not isinstance(node, dict):
                raise ValueError("Nodes must be objects.")
            identity = text(node.get("id"), "node.id", 80, required=True)
            if not re.fullmatch(r"[A-Za-z0-9_-]+", identity) or identity in ids:
                raise ValueError("Node IDs must be unique within a canvas and use letters, digits, underscores or hyphens.")
            ids.add(identity)
            item = {
                "id": identity, "title": text(node.get("title"), "node.title", 100, required=True).strip(),
                "description": text(node.get("description", ""), "node.description", 1000),
            }
            tags = node.get("tags", [])
            if not isinstance(tags, list) or len(tags) > 25:
                raise ValueError("node.tags must be an array of up to 25 strings.")
            if tags:
                item["tags"] = [text(tag, "node.tags", 100, required=True) for tag in tags]
            for axis, default in (("x", 32 + index % 3 * 340), ("y", 40 + index // 3 * 260)):
                coordinate = node.get(axis, default)
                if type(coordinate) not in (int, float) or not math.isfinite(coordinate) or abs(coordinate) > 100_000:
                    raise ValueError("Coordinates must be finite numbers within ±100,000.")
                item[axis] = coordinate
            if nested:
                item["markdown"] = text(node.get("markdown", ""), "node.markdown", 200_000)
            else:
                item["children"], children = nodes(node.get("children", []), nested=True)
                item["childEdges"] = edges(node.get("childEdges", []), children, "childEdges")
            result.append(item)
        return result, ids

    roots, ids = nodes(payload.get("nodes"))
    return {"version": 1, "title": title, "nodes": roots, "edges": edges(payload.get("edges", []), ids, "edges")}


def serve(port, workspace=None, migration_origin=False, on_ready=None):
    jobs = {}
    lock = Lock()

    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(ROOT), **kwargs)

        def log_request(self, code="-", size="-"):
            if not self.path.startswith("/api/") and "ai=" not in self.path:
                super().log_request(code, size)

        def api_response(self, status, payload):
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            if self.headers.get("Origin") == ui_origin:
                self.send_header("Access-Control-Allow-Origin", ui_origin)
                self.send_header("Vary", "Origin")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def local_request(self):
            if self.headers.get("Host") != f"{HOST}:{port}" or self.headers.get("Origin") not in (None, origin, ui_origin):
                self.api_response(403, {"error": "Only same-origin loopback requests are accepted."})
                return False
            return True

        def lookup(self, token):
            job = jobs.get(token)
            return job if job and monotonic() - job["created"] < JOB_TTL else None

        def do_GET(self):
            route = urlsplit(self.path).path
            if not route.startswith("/api/"):
                if not self.local_request():
                    return
                if route not in ("/", "/app-icon.png") and Path(unquote(route)).suffix not in (".html", ".css", ".js"):
                    return self.send_error(404)
                return super().do_GET()
            if not self.local_request():
                return
            if workspace and route == "/api/workspace":
                return self.workspace_response(workspace.list_boards)
            if workspace and route == "/api/workspace/appearance":
                return self.workspace_response(workspace.appearance)
            export = re.fullmatch(r"/api/workspace/boards/([^/]+)/sqlite", route)
            if workspace and export:
                return self.workspace_response(lambda: workspace.export_sqlite(unquote(export[1])))
            match = re.fullmatch(API + r"/([0-9a-f]{32})(/status)?", route)
            if not match:
                return self.api_response(404, {"error": "Unknown API path."})
            with lock:
                job = self.lookup(match[1])
                if not job:
                    return self.api_response(404, {"error": "This NodeMemo import does not exist or has expired."})
                if match[2]:
                    return self.api_response(200, {"status": job["status"], **({"board": job["applied_board"]} if "applied_board" in job else {})})
                return self.api_response(200, {"graph": job["graph"], "board": job["board"]})

        def request_json(self, limit=MAX_BODY):
            size = int(self.headers.get("Content-Length", "0"))
            if self.headers.get_content_type() != "application/json" or not 0 < size <= limit:
                raise ValueError("JSON 요청의 형식 또는 크기가 올바르지 않습니다.")
            return json.loads(self.rfile.read(size))

        def do_OPTIONS(self):
            if not self.local_request():
                return
            path = urlsplit(self.path).path
            if not ((workspace and path.startswith("/api/workspace")) or
                    re.fullmatch(API + r"/[0-9a-f]{32}/complete", path)):
                return self.api_response(404, {"error": "Unknown API path."})
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", ui_origin)
            self.send_header("Access-Control-Allow-Methods", "POST, PUT, DELETE")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Vary", "Origin")
            self.end_headers()

        def workspace_response(self, operation):
            try:
                result = operation()
            except workspace.conflict_error as error:
                return self.api_response(409, {"error": str(error)})
            except (ValueError, UnicodeError, TypeError) as error:
                return self.api_response(400, {"error": str(error)})
            except sqlite3.Error:
                return self.api_response(503, {"error": "SQLite에 저장하거나 데이터를 읽을 수 없습니다. 잠시 뒤 다시 시도해 주세요."})
            return self.api_response(200, result)

        def do_PUT(self):
            if not self.local_request():
                return
            route = urlsplit(self.path).path
            if workspace and route == "/api/workspace/appearance":
                return self.workspace_response(lambda: workspace.save_appearance(self.request_json(128)))
            if workspace and route == "/api/workspace/order":
                return self.workspace_response(lambda: workspace.reorder(self.request_json(48 * 1024 * 1024)))
            match = re.fullmatch(r"/api/workspace/boards/([^/]+)", route)
            if not workspace or not match:
                return self.api_response(404, {"error": "Unknown API path."})
            return self.workspace_response(lambda: workspace.save(unquote(match[1]), self.request_json(48 * 1024 * 1024)))

        def do_DELETE(self):
            if not self.local_request():
                return
            match = re.fullmatch(r"/api/workspace/boards/([^/]+)", urlsplit(self.path).path)
            if not workspace or not match:
                return self.api_response(404, {"error": "Unknown API path."})
            return self.workspace_response(lambda: workspace.delete(unquote(match[1]), self.request_json(128)))

        def do_POST(self):
            if not self.local_request():
                return
            route = urlsplit(self.path).path
            if workspace and route == "/api/workspace/boards":
                return self.workspace_response(lambda: workspace.create(self.request_json(48 * 1024 * 1024)))
            if workspace and route == "/api/workspace/import-sqlite":
                return self.workspace_response(lambda: workspace.import_sqlite(self.request_json(24 * 1024 * 1024)))
            if workspace and migration_origin and route == "/api/workspace/migrate":
                return self.workspace_response(lambda: workspace.migrate(self.request_json(48 * 1024 * 1024)))
            complete = re.fullmatch(API + r"/([0-9a-f]{32})/complete", route)
            if complete:
                try:
                    applied = str(uuid.UUID(self.request_json()["board"]))
                except (ValueError, TypeError, AttributeError, KeyError):
                    return self.api_response(400, {"error": "A board ID is required."})
                with lock:
                    job = self.lookup(complete[1])
                    if not job:
                        return self.api_response(404, {"error": "Import expired."})
                    if job["board"] not in (None, applied) or job.get("applied_board", applied) != applied:
                        return self.api_response(409, {"error": "The applied board does not match this import."})
                    job["status"] = "applied"
                    job["applied_board"] = applied
                return self.api_response(200, {"status": "applied", "board": applied})
            if route != API:
                return self.api_response(404, {"error": "Unknown API path."})
            if self.headers.get("Origin") is not None or self.headers.get("X-NodeMemo-Client") != "local-cli":
                return self.api_response(403, {"error": "Publish using the local NodeMemo CLI."})
            try:
                request = self.request_json()
                if not isinstance(request, dict):
                    raise ValueError("The request must be a JSON object.")
                graph = normalize_graph(request.get("graph"))
                board = request.get("board")
                if board is not None:
                    board = str(uuid.UUID(board))
            except (ValueError, TypeError, AttributeError, OverflowError, RecursionError) as error:
                return self.api_response(400, {"error": str(error)})
            token = uuid.uuid4().hex
            with lock:
                for old in list(jobs):
                    if not self.lookup(old):
                        del jobs[old]
                if len(jobs) >= MAX_JOBS:
                    return self.api_response(429, {"error": "The local import queue is full. Retry after an existing job expires."})
                jobs[token] = {"graph": graph, "board": board, "created": monotonic(), "status": "pending"}
            path = "/1/code.html" if board else "/"
            params = {"ai": token, **({"board": board} if board else {})}
            self.api_response(201, {"id": token, "url": ui_origin + path + "?" + urlencode(params)})

    with ThreadingHTTPServer((HOST, port), Handler) as server:
        port = server.server_port
        origin = f"http://{HOST}:{port}"
        ui_origin = origin if workspace and not migration_origin else UI_ORIGIN
        print(f"NodeMemo listening at {origin}", flush=True)
        if on_ready:
            on_ready(port, server.shutdown)
        server.serve_forever()


def call_api(port, path, data=None):
    url = f"http://{HOST}:{port}{API}{path}"
    headers = {"X-NodeMemo-Client": "local-cli", "Content-Type": "application/json"}
    request = Request(url, data=None if data is None else json.dumps(data, ensure_ascii=False).encode("utf-8"), headers=headers)
    try:
        with build_opener(ProxyHandler({})).open(request, timeout=5) as response:
            return json.load(response)
    except HTTPError as error:
        try:
            detail = json.load(error).get("error", str(error))
        except (ValueError, AttributeError):
            detail = "The port is not serving the NodeMemo AI bridge."
        raise ValueError(detail) from error
    except URLError as error:
        raise ValueError("Start NodeMemo with 'python stitch_node_note_maker/nodememo_ai.py serve' and retry.") from error


def options():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=PORT)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("serve")
    extract = commands.add_parser("extract")
    extract.add_argument("document", type=Path)
    extract.add_argument("--output", type=Path, help="Write UTF-8 JSON to a new file.")
    publish = commands.add_parser("publish")
    publish.add_argument("plan", type=Path)
    publish.add_argument("--board", help="Existing board ID. Omit to create a new board.")
    publish.add_argument("--no-open", action="store_true")
    status = commands.add_parser("status")
    status.add_argument("import_id")
    return parser


def main():
    import sys
    sys.stdout.reconfigure(encoding="utf-8")
    parser = options()
    args = parser.parse_args()
    try:
        if args.command == "serve":
            serve(args.port)
        elif args.command == "extract":
            data = json.dumps(extract_document(args.document), ensure_ascii=False, indent=2)
            if args.output:
                with args.output.open("x", encoding="utf-8") as output:
                    output.write(data + "\n")
            else:
                print(data)
        elif args.command == "publish":
            result = call_api(args.port, "", {"graph": json.loads(args.plan.read_text(encoding="utf-8-sig")), "board": args.board})
            if not args.no_open:
                webbrowser.open(result["url"])
            print(json.dumps(result, ensure_ascii=False))
        else:
            if not re.fullmatch("[0-9a-f]{32}", args.import_id):
                raise ValueError("Provide the import ID returned by publish.")
            print(json.dumps(call_api(args.port, "/" + args.import_id + "/status"), ensure_ascii=False))
    except (ValueError, OSError, BadZipFile, ElementTree.ParseError, KeyError) as error:
        parser.exit(1, f"NodeMemo: {error}\n")
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

