#!/usr/bin/env python3
"""Runs Warmux on this computer, and lets "Edit maps" save into folders.

    python3 serve.py           then open http://localhost:8000
    python3 serve.py 8080      on another port
    python3 serve.py --lan     others on your network can play too (not save)

Backgrounds go to user_bg/MAP.jpg and grounds to user_map/MAP.png, beside this
file. A picture that is replaced or undone is moved to "old" in that folder.
Pictures you put or change there yourself are used after a reload of the page.

    python3 serve.py --index [FOLDER]

only writes user_maps.json, the list of these pictures. A plain web server,
such as GitHub Pages, needs it to show them. It is also written on every save.
"""
import argparse
import http.server
import json
import os
import re
import sys
import tempfile
from urllib.parse import unquote, urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
FOLDERS = ("user_bg", "user_map")
NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*\.(jpe?g|png|webp)", re.IGNORECASE)
MAX_SIZE = 100 * 1024 * 1024


def index(root):
    """The pictures in both folders, oldest first, as {folder: [[name, time]]}."""
    found = {}
    for folder in FOLDERS:
        path, items = os.path.join(root, folder), []
        if os.path.isdir(path):
            for name in os.listdir(path):
                full = os.path.join(path, name)
                if NAME.fullmatch(name) and os.path.isfile(full):
                    items.append([name, int(os.path.getmtime(full) * 1000)])
        found[folder] = sorted(items, key=lambda i: (i[1], i[0]))
    return found


def write_index(root):
    with open(os.path.join(root, "user_maps.json"), "w", encoding="utf-8") as f:
        json.dump(index(root), f, indent=1)


def set_aside(folder, name):
    old = os.path.join(folder, "old")
    os.makedirs(old, exist_ok=True)
    os.replace(os.path.join(folder, name), os.path.join(old, name))


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".wasm": "application/wasm", ".js": "text/javascript"}

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=HERE, **kwargs)

    def end_headers(self):
        # Always ask for changes, so that an update never needs a forced reload
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, text, *args):
        if self.command in ("PUT", "DELETE") or not str(args[1] if len(args) > 1 else "").startswith(("2", "3")):
            super().log_message(text, *args)

    def may_save(self):
        return self.client_address[0] in ("127.0.0.1", "::1")

    def answer(self, status, data):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self):
        if urlsplit(self.path).path == "/user_maps.json":
            self.answer(200, {**index(HERE), "save": self.may_save()})
        else:
            super().do_GET()

    def target(self):
        """The folder and file name of a change, or None after refusing it."""
        parts = unquote(urlsplit(self.path).path).split("/")
        origin = self.headers.get("Origin")
        if not self.may_save() or (origin and urlsplit(origin).netloc != self.headers.get("Host")):
            self.close_connection = True
            self.answer(403, {"error": "Saving is only possible on the computer that runs serve.py."})
        elif len(parts) != 3 or parts[1] not in FOLDERS or not NAME.fullmatch(parts[2]):
            self.close_connection = True
            self.answer(400, {"error": "Not a picture in user_bg or user_map."})
        else:
            return os.path.join(HERE, parts[1]), parts[2]
        return None

    def do_PUT(self):
        target = self.target()
        if not target:
            return
        folder, name = target
        size = int(self.headers.get("Content-Length") or 0)
        if not 0 < size <= MAX_SIZE:
            self.close_connection = True
            return self.answer(413, {"error": "The picture is empty or too big."})
        data = self.rfile.read(size)
        if len(data) != size or not data.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff")):
            return self.answer(400, {"error": "That is not a complete PNG or JPEG picture."})
        try:
            os.makedirs(folder, exist_ok=True)
            fd, temporary = tempfile.mkstemp(dir=folder, prefix=".saving-")
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.chmod(temporary, 0o644)
            if os.path.exists(os.path.join(folder, name)):
                set_aside(folder, name)
            os.replace(temporary, os.path.join(folder, name))
            write_index(HERE)
        except OSError as e:
            return self.answer(500, {"error": f"Could not save: {e.strerror}."})
        self.answer(200, {"saved": f"{os.path.basename(folder)}/{name}"})

    def do_DELETE(self):
        """Undo: moves every picture for that map away, whatever its type."""
        target = self.target()
        if not target:
            return
        folder, name = target
        stem = os.path.splitext(name)[0]
        try:
            for other, _ in index(HERE)[os.path.basename(folder)]:
                if os.path.splitext(other)[0] == stem:
                    set_aside(folder, other)
            write_index(HERE)
        except OSError as e:
            return self.answer(500, {"error": f"Could not undo: {e.strerror}."})
        self.answer(200, {})


def main():
    parser = argparse.ArgumentParser(description="Runs Warmux on this computer.")
    parser.add_argument("port", nargs="?", type=int, default=8000)
    parser.add_argument("--lan", action="store_true", help="let others on your network play too")
    parser.add_argument("--index", nargs="?", const=HERE, metavar="FOLDER", help="only write user_maps.json")
    args = parser.parse_args()
    if args.index:
        return write_index(args.index)
    http.server.ThreadingHTTPServer.allow_reuse_address = os.name != "nt"
    try:
        server = http.server.ThreadingHTTPServer(("" if args.lan else "127.0.0.1", args.port), Handler)
    except OSError:
        sys.exit(f"Port {args.port} is in use. If that is another server for this game "
                 "(python3 -m http.server), stop it with Ctrl+C and try again.")
    print(f"Warmux is at http://localhost:{args.port}\n"
          f"If you used http://0.0.0.0:{args.port} before, use that again: your settings belong to the address.\n"
          "Pictures from Edit maps are saved in user_bg and user_map. Ctrl+C stops.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print()


if __name__ == "__main__":
    main()
