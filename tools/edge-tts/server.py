"""本地 OpenAI 兼容 TTS 服务，后端为 edge-tts（微软 Edge 神经语音，无需下载模型）。

用法：python tools/edge-tts/server.py [--port 5050]
接口：POST /v1/audio/speech  {"model":"tts-1","input":"文本","voice":"zh-CN-XiaoxiaoNeural","speed":1.0}
      GET  /v1/models
      GET  /health
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import edge_tts

DEFAULT_VOICE = "zh-CN-XiaoxiaoNeural"


async def _synth(text: str, voice: str, speed: float) -> bytes:
    pct = max(-50, min(100, round((speed - 1.0) * 100)))
    rate = f"{pct:+d}%"
    comm = edge_tts.Communicate(text, voice, rate=rate)
    chunks: list[bytes] = []
    async for chunk in comm.stream():
        if chunk.get("type") == "audio":
            chunks.append(chunk["data"])
    return b"".join(chunks)


def synthesize(text: str, voice: str, speed: float) -> bytes:
    return asyncio.run(_synth(text, voice, speed))


class Handler(BaseHTTPRequestHandler):
    server_version = "EdgeTTSProxy/1.0"

    def log_message(self, fmt: str, *args) -> None:
        sys.stdout.write("[tts] " + (fmt % args) + "\n")
        sys.stdout.flush()

    def _json(self, status: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.rstrip("/") in ("/health", "/v1/health"):
            self._json(200, {"status": "ok", "provider": "edge-tts", "defaultVoice": DEFAULT_VOICE})
        elif self.path.split("?")[0].rstrip("/") in ("/v1/models", "/models"):
            self._json(
                200,
                {
                    "object": "list",
                    "data": [{"id": "tts-1", "object": "model", "owned_by": "edge-tts"}],
                },
            )
        else:
            self._json(404, {"error": {"message": "not found"}})

    def do_POST(self) -> None:  # noqa: N802
        if self.path.split("?")[0].rstrip("/") != "/v1/audio/speech":
            self._json(404, {"error": {"message": "not found"}})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            text = str(payload.get("input") or "").strip()
            if not text:
                self._json(400, {"error": {"message": "input is required"}})
                return
            voice = str(payload.get("voice") or DEFAULT_VOICE)
            try:
                speed = float(payload.get("speed") or 1.0)
            except (TypeError, ValueError):
                speed = 1.0
            audio = synthesize(text, voice, speed)
            if not audio:
                self._json(502, {"error": {"message": "edge-tts returned no audio"}})
                return
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(len(audio)))
            self.end_headers()
            self.wfile.write(audio)
            sys.stdout.write(f"[tts] {len(audio)} bytes voice={voice} text={text[:24]!r}\n")
            sys.stdout.flush()
        except Exception as exc:  # noqa: BLE001
            self._json(500, {"error": {"message": f"edge-tts failed: {exc}"}})


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5050)
    args = parser.parse_args()
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    sys.stdout.write(f"[tts] edge-tts OpenAI-compatible server on http://{args.host}:{args.port}\n")
    sys.stdout.flush()
    httpd.serve_forever()


if __name__ == "__main__":
    main()
