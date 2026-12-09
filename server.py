#!/usr/bin/env python3
"""Mirage Lens — a local image-understanding playground for Cactus Mirage.

The model runs on the CPU of this machine through the installed cactus-compute
package. The browser only sends an image and receives the structured result.
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import re
import subprocess
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"

LANGUAGES = {"en", "de", "fr", "es", "it", "nl", "pl"}
MAX_BODY = 40 * 1024 * 1024

_model = None
_model_error = None
_model_state = "loading"
_model_lock = threading.Lock()
_model_ready = threading.Event()
_machine_cache: str | None = None


# ---------------------------------------------------------------------------
# machine / model facts


def _run(command: list[str], timeout: float = 2.0) -> str:
    try:
        return subprocess.run(
            command,
            check=True,
            capture_output=True,
            text=True,
            timeout=timeout,
        ).stdout.strip()
    except Exception:
        return ""


def _machine_name() -> str:
    """A short, friendly chip description such as 'M4 Pro MacBook Pro'."""
    global _machine_cache
    if _machine_cache:
        return _machine_cache
    if sys.platform == "darwin":
        chip = _run(["sysctl", "-n", "machdep.cpu.brand_string"])
        chip = re.sub(r"^Apple\s+", "", chip)
        model = ""
        hardware = _run(["system_profiler", "SPHardwareDataType"], timeout=6)
        match = re.search(r"Model Name:\s*(.+)", hardware)
        if match:
            model = match.group(1).strip()
        if chip and model:
            _machine_cache = f"{chip} {model}"
        else:
            _machine_cache = chip or model or "Mac"
    elif sys.platform.startswith("linux"):
        chip = ""
        for line in Path("/proc/cpuinfo").read_text(errors="ignore").splitlines():
            if line.lower().startswith("model name"):
                chip = line.split(":", 1)[1].strip()
                break
        _machine_cache = chip or "Linux"
    else:
        _machine_cache = os.uname().machine if hasattr(os, "uname") else "Local machine"
    return _machine_cache


def _rss_mb() -> float:
    try:
        output = subprocess.run(
            ["ps", "-o", "rss=", "-p", str(os.getpid())],
            check=True,
            capture_output=True,
            text=True,
            timeout=2,
        ).stdout.strip()
        if output:
            return int(output) / 1024.0
    except Exception:
        pass
    try:
        import resource

        value = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return value / (1024.0 * 1024.0) if sys.platform == "darwin" else value / 1024.0
    except Exception:
        return 0.0


def _model_size_mb() -> float:
    try:
        path = getattr(_model, "weights", None)
        if path and os.path.exists(path):
            return os.path.getsize(path) / 1_000_000.0
    except Exception:
        pass
    return 21.6


def status_payload() -> dict:
    try:
        import cactus

        version = getattr(cactus, "__version__", "")
    except Exception:
        version = ""
    return {
        "machine": _machine_name(),
        "vcpu": os.cpu_count() or 1,
        "rss_mb": round(_rss_mb(), 1),
        "model": "Cactus Mirage",
        "params": "51M",
        "size_mb": max(22, round(_model_size_mb())),
        "state": _model_state,
        "error": _model_error,
        "cactus": version,
    }


# ---------------------------------------------------------------------------
# model lifecycle


def load_model() -> None:
    global _model, _model_error, _model_state
    try:
        from cactus import Mirage

        model = Mirage()
        with _model_lock:
            _model = model
            _model_state = "ready"
        print("• Cactus Mirage loaded", flush=True)
        # Prepare the inference path (and make the first browser request snappy).
        try:
            from PIL import Image

            image = Image.new("RGB", (32, 32), (18, 18, 24))
            with _model_lock:
                model.describe(image, options={"sections": ["scene"]}, language="en")
        except Exception:
            pass
    except Exception as exc:  # pragma: no cover - environment dependent
        _model_error = str(exc)
        _model_state = "error"
        print(f"! Could not load Mirage: {exc}", file=sys.stderr, flush=True)
        traceback.print_exc()
    finally:
        _model_ready.set()


def wait_for_model(timeout: float = 600.0) -> None:
    if not _model_ready.wait(timeout):
        raise RuntimeError("Mirage is still loading; try again in a moment")
    if _model_state != "ready" or _model is None:
        raise RuntimeError(_model_error or "Mirage is not available")


# ---------------------------------------------------------------------------
# HTTP helpers


def parse_image(value: str) -> tuple[bytes, int, int]:
    if not isinstance(value, str) or not value:
        raise ValueError("no image was supplied")
    encoded = value
    if value.startswith("data:"):
        try:
            _header, encoded = value.split(",", 1)
        except ValueError as exc:
            raise ValueError("the image data URL is malformed") from exc
    try:
        raw = base64.b64decode(encoded, validate=False)
    except Exception as exc:
        raise ValueError("the image is not valid base64") from exc
    if not raw:
        raise ValueError("the image is empty")
    if len(raw) > MAX_BODY:
        raise ValueError("the image is too large")
    try:
        from PIL import Image

        with Image.open(io.BytesIO(raw)) as image:
            image.load()
            width, height = image.size
    except Exception as exc:
        raise ValueError("the image could not be decoded") from exc
    if width <= 0 or height <= 0:
        raise ValueError("the image has no pixels")
    return raw, int(width), int(height)


def describe(raw: bytes, options: dict, language: str) -> dict:
    wait_for_model()
    started = time.perf_counter()
    with _model_lock:
        result = _model.describe(raw, options=options, language=language)
    return {
        "result": result,
        "inference_ms": round((time.perf_counter() - started) * 1000, 1),
    }


def extract(raw: bytes, form: dict, language: str) -> dict:
    wait_for_model()
    started = time.perf_counter()
    with _model_lock:
        result = _model.extract(raw, form, language=language)
    return {
        "result": result,
        "inference_ms": round((time.perf_counter() - started) * 1000, 1),
    }


def json_response(handler: BaseHTTPRequestHandler, payload: dict, status: int = 200) -> None:
    body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    handler.wfile.write(body)


def error_response(handler: BaseHTTPRequestHandler, message: str, status: int = 400) -> None:
    json_response(handler, {"ok": False, "error": message}, status)


class Handler(BaseHTTPRequestHandler):
    server_version = "MirageLens/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:  # keep the console quiet
        if args and str(args[0]).startswith(("GET /api", "POST /api")):
            return
        super().log_message(fmt, *args)

    def do_GET(self) -> None:  # noqa: N802
        path = unquote(urlparse(self.path).path)
        if path == "/api/status":
            json_response(self, {"ok": True, **status_payload()})
            return
        if path == "/health":
            json_response(self, {"ok": True})
            return
        if path in ("/", "/index.html"):
            self._static(STATIC / "index.html")
            return
        if path.startswith("/static/"):
            self._static(STATIC / path[len("/static/") :])
            return
        if path == "/favicon.svg":
            self._static(STATIC / "favicon.svg")
            return
        self._not_found()

    def do_POST(self) -> None:  # noqa: N802
        path = unquote(urlparse(self.path).path)
        if path not in ("/api/describe", "/api/extract"):
            self._not_found()
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = 0
        if length <= 0:
            self.close_connection = True
            error_response(self, "empty request")
            return
        if length > MAX_BODY:
            self.close_connection = True
            error_response(self, "the request is too large", 413)
            return
        try:
            payload = json.loads(self.rfile.read(length))
            if not isinstance(payload, dict):
                raise ValueError("the request must be a JSON object")
            raw, width, height = parse_image(payload.get("image"))
            language = payload.get("language") or "en"
            if language not in LANGUAGES:
                raise ValueError(f"unsupported language: {language}")

            if path == "/api/describe":
                options = payload.get("options") or {}
                if not isinstance(options, dict):
                    raise ValueError("options must be an object")
                allowed = {
                    "sections",
                    "fields",
                    "conf",
                    "text_conf",
                    "max_objects",
                    "max_text_lines",
                    "max_tokens",
                    "mask_format",
                }
                options = {key: value for key, value in options.items() if key in allowed}
                answer = describe(raw, options, language)
            else:
                form = payload.get("form")
                if not isinstance(form, dict) or not form:
                    raise ValueError("the form must be a nonempty JSON object")
                answer = extract(raw, form, language)

            json_response(
                self,
                {"ok": True, "width": width, "height": height, **answer},
            )
        except ValueError as exc:
            error_response(self, str(exc), 400)
        except RuntimeError as exc:
            error_response(self, str(exc), 503)
        except Exception as exc:  # pragma: no cover - defensive
            traceback.print_exc()
            error_response(self, f"inference failed: {exc}", 500)

    def _static(self, path: Path) -> None:
        try:
            target = path.resolve()
            target.relative_to(STATIC.resolve())
        except (ValueError, OSError):
            self._not_found()
            return
        if not target.is_file():
            self._not_found()
            return
        mime = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".svg": "image/svg+xml",
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".webp": "image/webp",
            ".ico": "image/x-icon",
        }.get(target.suffix.lower(), "application/octet-stream")
        body = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def _not_found(self) -> None:
        error_response(self, "not found", 404)


# ---------------------------------------------------------------------------
# entry point


def _ensure_runtime() -> None:
    """Re-exec with the bundled virtualenv when the caller used system Python."""
    venv_python = ROOT / "env" / "bin" / "python"
    if not venv_python.exists():
        return
    try:
        if Path(sys.executable).resolve() == venv_python.resolve():
            return
    except OSError:
        return
    try:
        import cactus  # noqa: F401
        import PIL  # noqa: F401
    except ImportError:
        os.execv(
            str(venv_python),
            [str(venv_python), str(Path(__file__).resolve()), *sys.argv[1:]],
        )


def main() -> None:
    _ensure_runtime()
    parser = argparse.ArgumentParser(description="Serve the Mirage Lens playground locally")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--open", action="store_true", help="open the page in the default browser")
    args = parser.parse_args()

    if not STATIC.is_dir():
        raise SystemExit(f"static files are missing: {STATIC}")

    thread = threading.Thread(target=load_model, name="mirage-loader", daemon=True)
    thread.start()

    try:
        server = ThreadingHTTPServer((args.host, args.port), Handler)
    except OSError as exc:
        if getattr(exc, "errno", None) in (48, 98):
            raise SystemExit(
                f"Port {args.port} is already in use. Open the running app or use --port {args.port + 1}."
            ) from None
        raise
    server.daemon_threads = True
    url = f"http://{args.host}:{args.port}"
    print(f"Mirage Lens listening on {url}", flush=True)
    if args.open:
        import webbrowser

        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Mirage Lens", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
