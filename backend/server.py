"""Local reconstruction API for the GitHub Pages scanner."""

from __future__ import annotations

import json
import os
import re
import shutil
import sys
import threading
import time
import traceback
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

# Embedded Windows Python ignores the script directory when python*._pth exists.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from meshutil import export_all, load_mesh
from pipeline import PipelineError, gpu_available, reconstruct

ROOT = Path(os.environ.get("SKANER_DATA", Path(__file__).resolve().parent / "data"))
JOBS = ROOT / "jobs"
HOST = os.environ.get("SKANER_HOST", "127.0.0.1")
PORT = int(os.environ.get("SKANER_PORT", "8787"))
ALLOWED_ORIGINS = {
    "https://krz4czy.github.io",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
}
SAFE_NAME = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
SAFE_ID = re.compile(r"^[a-f0-9-]{8,64}$")

_lock = threading.Lock()
_worker_started = False


def job_dir(job_id: str) -> Path:
    return JOBS / job_id


def read_status(job_id: str) -> dict:
    path = job_dir(job_id) / "status.json"
    if not path.exists():
        raise FileNotFoundError(job_id)
    return json.loads(path.read_text(encoding="utf-8"))


def write_status(job_id: str, **fields) -> dict:
    path = job_dir(job_id) / "status.json"
    current = {}
    if path.exists():
        current = json.loads(path.read_text(encoding="utf-8"))
    current.update(fields)
    current["updatedAt"] = time.time()
    path.write_text(json.dumps(current, indent=2), encoding="utf-8")
    return current


def queue_worker() -> None:
    while True:
        nxt = None
        if JOBS.exists():
            for folder in sorted(JOBS.iterdir(), key=lambda p: p.stat().st_mtime):
                status_path = folder / "status.json"
                if not status_path.exists():
                    continue
                status = json.loads(status_path.read_text(encoding="utf-8"))
                if status.get("state") == "queued":
                    nxt = folder.name
                    break
        if not nxt:
            time.sleep(0.4)
            continue
        run_job(nxt)


def run_job(job_id: str) -> None:
    write_status(job_id, state="running", stage="start", message="Start rekonstrukcji", progress=0.02, error=None)

    def progress(stage: str, message: str, value: float) -> None:
        write_status(job_id, state="running", stage=stage, message=message, progress=value)

    try:
        status = read_status(job_id)
        result = reconstruct(job_dir(job_id), status.get("preset") or "fast", progress)
        write_status(job_id, state="done", stage="done", message="Model gotowy", progress=1.0, result=result)
    except Exception as exc:
        write_status(
            job_id,
            state="error",
            stage="error",
            message=str(exc) if isinstance(exc, PipelineError) else "Rekonstrukcja nie powiodła się.",
            error=traceback.format_exc()[-1500:],
            progress=read_status(job_id).get("progress", 0),
        )


def ensure_worker() -> None:
    global _worker_started
    with _lock:
        if _worker_started:
            return
        JOBS.mkdir(parents=True, exist_ok=True)
        thread = threading.Thread(target=queue_worker, name="skaner-worker", daemon=True)
        thread.start()
        _worker_started = True


class Handler(BaseHTTPRequestHandler):
    server_version = "Skaner3D/1.0"

    def log_message(self, fmt: str, *args) -> None:
        print("[%s] %s" % (self.log_date_time_string(), fmt % args))

    def _origin(self) -> str | None:
        origin = self.headers.get("Origin")
        if origin in ALLOWED_ORIGINS:
            return origin
        if origin and (origin.startswith("http://localhost:") or origin.startswith("http://127.0.0.1:")):
            return origin
        return None

    def _cors(self) -> None:
        origin = self._origin()
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Photo-Name, X-Lens, X-Chunk-Offset, X-Chunk-Total")
            self.send_header("Access-Control-Max-Age", "600")

    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > 1_000_000:
            raise ValueError("too large")
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self) -> None:
        ensure_worker()
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            if path in ("/", "/health", "/api/health"):
                self._json(200, {
                    "ok": True,
                    "name": "Skaner 3D",
                    "gpu": gpu_available(),
                    "time": time.time(),
                })
                return
            match = re.fullmatch(r"/api/jobs/([a-f0-9-]+)", path)
            if match:
                self._json(200, read_status(match.group(1)))
                return
            match = re.fullmatch(r"/api/jobs/([a-f0-9-]+)/files/([A-Za-z0-9._-]+)", path)
            if match:
                self._send_file(match.group(1), match.group(2))
                return
            self._json(404, {"error": "not found"})
        except FileNotFoundError:
            self._json(404, {"error": "job not found"})
        except Exception as exc:
            self._json(500, {"error": str(exc)})

    def do_POST(self) -> None:
        ensure_worker()
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            if path == "/api/jobs":
                body = self._read_json()
                preset = body.get("preset") if body.get("preset") in ("fast", "high") else "fast"
                job_id = uuid.uuid4().hex
                folder = job_dir(job_id)
                (folder / "images").mkdir(parents=True)
                (folder / "chunks").mkdir()
                write_status(
                    job_id,
                    id=job_id,
                    state="uploading",
                    stage="upload",
                    message="Oczekiwanie na zdjęcia",
                    progress=0,
                    preset=preset,
                    name=str(body.get("name") or "Skan")[:80],
                    photos=0,
                )
                self._json(201, read_status(job_id))
                return
            match = re.fullmatch(r"/api/jobs/([a-f0-9-]+)/complete", path)
            if match:
                job_id = match.group(1)
                status = read_status(job_id)
                images = list((job_dir(job_id) / "images").rglob("*.jpg")) + list((job_dir(job_id) / "images").rglob("*.png"))
                if len(images) < 8:
                    self._json(400, {"error": "Za mało zdjęć. Dodaj co najmniej 8."})
                    return
                write_status(job_id, state="queued", stage="queued", message="W kolejce", progress=0.01, photos=len(images), preset=status.get("preset"))
                self._json(200, read_status(job_id))
                return
            match = re.fullmatch(r"/api/jobs/([a-f0-9-]+)/scale", path)
            if match:
                job_id = match.group(1)
                status = read_status(job_id)
                if status.get("state") != "done":
                    self._json(409, {"error": "Model nie jest jeszcze gotowy."})
                    return
                body = self._read_json()
                scale = float(body.get("scale") or 0)
                if not (scale > 0) or scale > 1e6:
                    self._json(400, {"error": "Nieprawidłowa skala."})
                    return
                source = job_dir(job_id) / "output" / "source.glb"
                if not source.exists():
                    shutil.copyfile(job_dir(job_id) / "output" / "model.glb", source)
                mesh = load_mesh(source)
                meta = export_all(mesh, job_dir(job_id) / "output", scale=scale)
                result = dict(status.get("result") or {})
                result.update(meta)
                write_status(job_id, result=result)
                self._json(200, read_status(job_id))
                return
            self._json(404, {"error": "not found"})
        except FileNotFoundError:
            self._json(404, {"error": "job not found"})
        except Exception as exc:
            self._json(400, {"error": str(exc)})

    def do_PUT(self) -> None:
        ensure_worker()
        parsed = urlparse(self.path)
        match = re.fullmatch(r"/api/jobs/([a-f0-9-]+)/photos/([A-Za-z0-9._-]+)", parsed.path)
        if not match:
            self._json(404, {"error": "not found"})
            return
        job_id, photo_id = match.group(1), match.group(2)
        try:
            status = read_status(job_id)
            if status.get("state") not in ("uploading", "queued"):
                self._json(409, {"error": "To zadanie już wystartowało."})
                return
            query = parse_qs(parsed.query)
            offset = int((query.get("offset") or [self.headers.get("X-Chunk-Offset") or 0])[0])
            total = int((query.get("total") or [self.headers.get("X-Chunk-Total") or 0])[0])
            lens = (query.get("lens") or [self.headers.get("X-Lens") or "wide"])[0]
            if lens not in ("wide", "ultrawide", "imported"):
                lens = "imported"
            if total <= 0 or total > 40_000_000 or offset < 0 or offset > total:
                self._json(400, {"error": "Nieprawidłowy fragment."})
                return
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 2_000_000:
                self._json(400, {"error": "Fragment jest pusty albo za duży."})
                return
            data = self.rfile.read(length)
            chunk_path = job_dir(job_id) / "chunks" / f"{photo_id}.part"
            chunk_path.parent.mkdir(parents=True, exist_ok=True)
            mode = "r+b" if chunk_path.exists() else "wb"
            with chunk_path.open(mode) as handle:
                handle.seek(offset)
                handle.write(data)
            received = offset + len(data)
            done = received >= total
            if done:
                raw = chunk_path.read_bytes()
                if len(raw) < total:
                    self._json(409, {"error": "Brakuje fragmentu.", "received": len(raw)})
                    return
                folder = job_dir(job_id) / "images" / lens
                folder.mkdir(parents=True, exist_ok=True)
                (folder / f"{photo_id}.jpg").write_bytes(raw[:total])
                chunk_path.unlink(missing_ok=True)
                photos = len(list((job_dir(job_id) / "images").rglob("*.jpg")))
                write_status(job_id, photos=photos, message=f"Przyjęto {photos} zdjęć")
            self._json(200, {"ok": True, "received": received, "done": done})
        except FileNotFoundError:
            self._json(404, {"error": "job not found"})
        except Exception as exc:
            self._json(400, {"error": str(exc)})

    def _send_file(self, job_id: str, name: str) -> None:
        if not SAFE_NAME.match(name):
            self._json(400, {"error": "bad name"})
            return
        path = job_dir(job_id) / "output" / name
        if not path.exists():
            self._json(404, {"error": "file not found"})
            return
        data = path.read_bytes()
        types = {
            ".glb": "model/gltf-binary",
            ".stl": "model/stl",
            ".obj": "text/plain",
            ".json": "application/json",
        }
        self.send_response(200)
        self._cors()
        self.send_header("Content-Type", types.get(path.suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)


def main() -> None:
    ensure_worker()
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"Skaner 3D backend http://{HOST}:{PORT}", flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
