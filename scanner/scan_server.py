"""Runs Slither on one verified contract at a time, behind a unix socket.

The source comes from strangers, so this runs apart from the API (deploy/sealcove-scan.service): a throwaway user,
no network, no access to the operator's files, a memory cap. It writes only to its private /tmp.

POST /scan {"compiler": "0.8.28", "sources": {path: text}, "settings": {...}}
  200 {"findings": [{check, impact, confidence, description}], "counts": {impact: n}}
  422 {"error": "..."}
"""
import json
import os
import re
import signal
import socket
import socketserver
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler

HOME = os.environ.get("SCAN_HOME", "/opt/sealcove-scan")
SOCKET = os.environ.get("SCAN_SOCKET", "/run/sealcove-scan.sock")
SLITHER = os.environ.get("SCAN_SLITHER", f"{HOME}/venv/bin/slither")
TIMEOUT = int(os.environ.get("SCAN_TIMEOUT_SECONDS", "90"))
MAX_BODY = 3_000_000
MAX_FILES = 300
MAX_SOURCE = 2_000_000
MAX_FINDINGS = 60
SETTINGS = ("optimizer", "evmVersion", "viaIR", "remappings", "libraries")
IMPACTS = ("High", "Medium", "Low", "Informational")


class Refused(Exception):
    pass


def safe_path(name):
    parts = name.split("/")
    if not name or len(name) > 240 or "\0" in name or "\\" in name or name.startswith("/") or ".." in parts:
        raise Refused("a source path in this contract cannot be handled")
    return name


def scan(request):
    compiler = request.get("compiler", "")
    sources = request.get("sources")
    if not re.fullmatch(r"0\.\d{1,2}\.\d{1,2}", compiler):
        raise Refused("unsupported compiler version")
    solc = f"{HOME}/solc/{compiler}"
    if not os.access(solc, os.X_OK):
        raise Refused(f"compiler {compiler} is not installed on this scanner")
    if not isinstance(sources, dict) or not 0 < len(sources) <= MAX_FILES:
        raise Refused("no sources, or too many files")
    if not all(isinstance(text, str) for text in sources.values()):
        raise Refused("malformed sources")
    if sum(len(text) for text in sources.values()) > MAX_SOURCE:
        raise Refused("the source is too large to scan")
    settings = request.get("settings") or {}
    with tempfile.TemporaryDirectory() as tmp:
        root = os.path.join(tmp, "root")
        for name, text in sources.items():
            path = os.path.join(root, safe_path(name))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
        standard = os.path.join(tmp, "input.json")
        with open(standard, "w", encoding="utf-8") as f:
            json.dump({"language": "Solidity", "sources": {n: {"content": t} for n, t in sources.items()},
                       "settings": {k: settings[k] for k in SETTINGS if k in settings}}, f)
        out = os.path.join(tmp, "out.json")
        log = os.path.join(tmp, "slither.log")
        # its own process group, so a timeout takes solc down with slither. HOME: solc-select writes there on import.
        with open(log, "wb") as errors:
            proc = subprocess.Popen([SLITHER, standard, "--compile-force-framework", "solc-json", "--solc", solc, "--json", out],
                                    cwd=root, env={"HOME": tmp, "PATH": "/usr/bin:/bin"}, stdout=subprocess.DEVNULL,
                                    stderr=errors, start_new_session=True)
            try:
                proc.wait(timeout=TIMEOUT)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
                raise Refused("the scan took too long") from None
        try:
            with open(out, encoding="utf-8") as f:
                report = json.load(f)
        except (OSError, ValueError):
            with open(log, "rb") as f:
                print(f"slither exit {proc.returncode}: {f.read()[-800:].decode(errors='replace')}", file=sys.stderr, flush=True)
            raise Refused("the scanner could not finish on this contract") from None
    if not report.get("success"):
        raise Refused("the source did not compile in the scanner")
    detectors = report.get("results", {}).get("detectors", [])
    counts = {impact: sum(1 for d in detectors if d.get("impact") == impact) for impact in IMPACTS}
    listed = sorted((d for d in detectors if d.get("impact") in IMPACTS[:3]), key=lambda d: IMPACTS.index(d["impact"]))
    return {"counts": counts, "findings": [
        {"check": d.get("check", ""), "impact": d["impact"], "confidence": d.get("confidence", ""),
         "description": d.get("description", "").strip()[:700]} for d in listed[:MAX_FINDINGS]]}


class Handler(BaseHTTPRequestHandler):
    def address_string(self):
        return "local"

    def reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        length = int(self.headers.get("content-length") or 0)
        if self.path != "/scan" or not 0 < length <= MAX_BODY:
            return self.reply(422, {"error": "bad request"})
        try:
            request = json.loads(self.rfile.read(length))
            if not isinstance(request, dict):
                raise Refused("bad request")
            self.reply(200, scan(request))
        except Refused as e:
            self.reply(422, {"error": str(e)})
        except ValueError:
            self.reply(422, {"error": "bad request"})


class Server(socketserver.UnixStreamServer):
    request_queue_size = 8


def listen():
    """Under systemd the socket comes ready as fd 3 (root's, so only root can ask for scans); otherwise bind SCAN_SOCKET."""
    if os.environ.get("LISTEN_FDS") == "1":
        server = Server(SOCKET, Handler, bind_and_activate=False)
        server.socket.close()
        server.socket = socket.socket(fileno=3)
        return server
    if os.path.exists(SOCKET):
        os.unlink(SOCKET)
    server = Server(SOCKET, Handler)
    os.chmod(SOCKET, 0o600)
    return server


if __name__ == "__main__":
    with listen() as server:
        print("listening", flush=True)
        server.serve_forever()
