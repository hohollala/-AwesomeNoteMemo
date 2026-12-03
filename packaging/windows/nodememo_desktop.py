"""Windows entry point for the installed and portable NodeMemo packages."""

import argparse
import ctypes
import os
import sqlite3
import sys
from queue import Queue
import threading
from pathlib import Path

from nodememo_ai import serve
from nodememo_app import open_workspace


def display_name():
    language = ctypes.windll.kernel32.GetUserDefaultUILanguage()
    return "어썸노드메모" if (language & 0x3ff) == 0x12 else "NodeMemo"


def notify(message):
    ctypes.windll.user32.MessageBoxW(0, str(message), display_name(), 0x10)


def launch_window(port, workspace):
    import webview

    os.environ["PYWEBVIEW_GUI"] = "edgechromium"
    from webview.platforms import winforms

    if not winforms.is_chromium:
        raise RuntimeError("Microsoft WebView2 Runtime이 필요합니다.")

    ready = Queue()

    def run_server():
        try:
            serve(port, workspace=workspace, on_ready=lambda *address: ready.put(address))
        except OSError as error:
            ready.put((error, None))

    server = threading.Thread(target=run_server, daemon=True)
    server.start()
    address, shutdown = ready.get()
    if shutdown is None:
        raise address
    try:
        webview.settings["ALLOW_DOWNLOADS"] = True
        webview.create_window(display_name(), f"http://127.0.0.1:{address}/", width=1200, height=800)
        webview.start(gui="edgechromium", private_mode=True)
    finally:
        shutdown()
        server.join()


def main():
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--headless", action="store_true")
    parser.add_argument("--port", type=int)
    parser.add_argument("--data-dir", type=Path)
    args = parser.parse_args()
    portable = "portable" in Path(sys.executable).stem.lower()
    mode = "portable" if portable else "installed"
    port = args.port
    if port is None:
        port = (8769 if portable else 8768) if args.headless else 0
    try:
        workspace = open_workspace(mode, args.data_dir)
        if args.headless:
            serve(port, workspace=workspace)
        else:
            launch_window(port, workspace)
    except (OSError, sqlite3.Error, RuntimeError, ImportError) as error:
        if args.headless:
            print(error, file=sys.stderr)
        else:
            notify(error)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

