#!/usr/bin/env python3
"""Persistent JSON-line OCR daemon and CLI for gnome-ocr-tool.

When run with no arguments (or ``--serve``), reads newline-delimited JSON requests
from stdin and writes one JSON response per line to stdout. The ScreenAI model is
loaded lazily on the first OCR request and kept warm in memory for instant
subsequent captures.

Protocol:
  Request:  {"id": 1, "cmd": "ping"}
  Response: {"id": 1, "ok": true, "ready": true, "model_dir": "..."}

  Request:  {
              "id": 2,
              "cmd": "ocr",
              "image_path": "/tmp/gnome-ocr-capture.png",
              "crop": {"x": 100, "y": 200, "width": 400, "height": 150},
              "stage_size": {"width": 1920, "height": 1080},
              "mode": "default"
            }
  Response: {
              "id": 2,
              "ok": true,
              "text": "...",
              "crop_px": {"x": ..., "y": ..., "width": ..., "height": ...},
              "lines": [
                {
                  "text": "...",
                  "block_id": 0,
                  "bbox": {"x": ..., "y": ..., "width": ..., "height": ...},
                  "words": [
                    {"text": "...", "bbox": {"x": ..., "y": ..., "width": ..., "height": ...}}
                  ]
                }
              ]
            }
"""

from __future__ import annotations

import argparse
import json
import sys
import traceback
from pathlib import Path
from typing import Any

from PIL import Image

from .formatter import format_ocr_lines
from .screen_ai import ScreenAIEngine, find_c_compiler, find_screen_ai_dir
from .setup_screen_ai import copy_screen_ai_from_browser, print_status


class OcrDaemon:
    """Handles JSON-line OCR commands with a warm ScreenAI engine instance."""

    def __init__(self, model_dir: str | Path | None = None, light_mode: bool = False) -> None:
        self._model_dir = model_dir
        self._light_mode = light_mode
        self._engine: ScreenAIEngine | None = None

    def _get_engine(self) -> ScreenAIEngine:
        if self._engine is None:
            self._engine = ScreenAIEngine(
                model_dir=self._model_dir,
                light_mode=self._light_mode,
            )
        return self._engine

    def handle_request(self, req: dict[str, Any]) -> dict[str, Any]:
        req_id = req.get("id")
        cmd = req.get("cmd")

        try:
            if cmd == "ping":
                try:
                    found = str(find_screen_ai_dir(self._model_dir))
                except FileNotFoundError:
                    found = None
                return {
                    "id": req_id,
                    "ok": True,
                    "loaded": self._engine is not None,
                    "model_dir": found,
                    "compiler": find_c_compiler(),
                }

            if cmd == "warmup":
                engine = self._get_engine()
                return {
                    "id": req_id,
                    "ok": True,
                    "model_dir": str(engine.model_dir),
                    "version": list(engine.version),
                }

            if cmd == "ocr":
                return self._handle_ocr(req_id, req)

            if cmd == "quit":
                return {"id": req_id, "ok": True, "bye": True}

            return {"id": req_id, "ok": False, "error": f"Unknown command: {cmd}"}
        except Exception as exc:
            return {
                "id": req_id,
                "ok": False,
                "error": str(exc),
                "traceback": traceback.format_exc(limit=3),
            }

    def _handle_ocr(self, req_id: Any, req: dict[str, Any]) -> dict[str, Any]:
        image_path = req.get("image_path")
        if not image_path:
            raise ValueError("Missing required field 'image_path'")

        img_file = Path(image_path)
        if not img_file.exists():
            raise FileNotFoundError(f"Image not found: {img_file}")

        mode = str(req.get("mode") or "default")
        crop = req.get("crop")
        stage_size = req.get("stage_size")

        with Image.open(img_file) as raw_img:
            img = raw_img.convert("RGBA")

        img_w, img_h = img.size
        sx = 1.0
        sy = 1.0
        if stage_size and stage_size.get("width") and stage_size.get("height"):
            sx = img_w / float(stage_size["width"])
            sy = img_h / float(stage_size["height"])

        if crop:
            cx = max(0, min(img_w - 1, int(round(float(crop["x"]) * sx))))
            cy = max(0, min(img_h - 1, int(round(float(crop["y"]) * sy))))
            cw = max(1, int(round(float(crop["width"]) * sx)))
            ch = max(1, int(round(float(crop["height"]) * sy)))
            cx2 = min(img_w, cx + cw)
            cy2 = min(img_h, cy + ch)
            work_img = img.crop((cx, cy, cx2, cy2))
            crop_px = {"x": cx, "y": cy, "width": cx2 - cx, "height": cy2 - cy}
        else:
            work_img = img
            crop_px = {"x": 0, "y": 0, "width": img_w, "height": img_h}

        engine = self._get_engine()
        result = engine.ocr_image(work_img)
        formatted_text = format_ocr_lines(result.lines, mode=mode)

        # Convert bounding boxes to stage coordinates (relative to the crop region)
        # so the GNOME Shell overlay can place word highlights with pixel accuracy.
        inv_sx = 1.0 / sx
        inv_sy = 1.0 / sy
        origin_stage_x = crop_px["x"] * inv_sx
        origin_stage_y = crop_px["y"] * inv_sy

        lines_out: list[dict[str, Any]] = []
        for ln in result.lines:
            words_out = []
            for wd in ln.words:
                if not wd.text.strip():
                    continue
                bb = wd.bounding_box
                words_out.append(
                    {
                        "text": wd.text,
                        "bbox": {
                            "x": round(origin_stage_x + bb.x * inv_sx, 2),
                            "y": round(origin_stage_y + bb.y * inv_sy, 2),
                            "width": round(bb.width * inv_sx, 2),
                            "height": round(bb.height * inv_sy, 2),
                        },
                    }
                )

            line_bbox = None
            if ln.bounding_box:
                lb = ln.bounding_box
                line_bbox = {
                    "x": round(origin_stage_x + lb.x * inv_sx, 2),
                    "y": round(origin_stage_y + lb.y * inv_sy, 2),
                    "width": round(lb.width * inv_sx, 2),
                    "height": round(lb.height * inv_sy, 2),
                }

            lines_out.append(
                {
                    "text": ln.text,
                    "block_id": ln.block_id,
                    "bbox": line_bbox,
                    "words": words_out,
                }
            )

        return {
            "id": req_id,
            "ok": True,
            "text": formatted_text,
            "mode": mode,
            "crop_px": crop_px,
            "lines": lines_out,
        }


def serve_stdio(model_dir: str | Path | None = None, light_mode: bool = False) -> int:
    daemon = OcrDaemon(model_dir=model_dir, light_mode=light_mode)
    # Keep a dedicated reference to stdout because ScreenAI only redirects stderr.
    out = sys.stdout

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as exc:
            resp = {"id": None, "ok": False, "error": f"Invalid JSON: {exc}"}
        else:
            resp = daemon.handle_request(req)

        out.write(json.dumps(resp, ensure_ascii=False) + "\n")
        out.flush()
        if resp.get("bye"):
            break
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Chrome ScreenAI OCR daemon for gnome-ocr-tool.")
    parser.add_argument("--serve", action="store_true", help="Run as stdin/stdout JSON-line daemon (default)")
    parser.add_argument("--status", action="store_true", help="Check ScreenAI setup status")
    parser.add_argument("--setup", action="store_true", help="Copy ScreenAI from Chrome/Chromium and build stubs")
    parser.add_argument("--ocr", type=Path, help="Run one-shot OCR on an image file")
    parser.add_argument(
        "--mode",
        choices=("default", "single_line", "table"),
        default="default",
        help="Text formatting mode for --ocr",
    )
    parser.add_argument("--json", action="store_true", help="Output JSON for --ocr")
    parser.add_argument("--model-dir", type=Path, help="Explicit ScreenAI directory")
    parser.add_argument("--light-mode", action="store_true", help="Enable ScreenAI light OCR mode")
    args = parser.parse_args(argv)

    if args.status:
        return print_status()

    if args.setup:
        try:
            copy_screen_ai_from_browser(args.model_dir)
            return 0
        except Exception as exc:
            print(f"Setup failed: {exc}", file=sys.stderr)
            return 1

    if args.ocr:
        daemon = OcrDaemon(model_dir=args.model_dir, light_mode=args.light_mode)
        resp = daemon.handle_request(
            {"id": 1, "cmd": "ocr", "image_path": str(args.ocr), "mode": args.mode}
        )
        if args.json:
            print(json.dumps(resp, indent=2, ensure_ascii=False))
        elif resp.get("ok"):
            print(resp.get("text", ""))
        else:
            print(f"OCR failed: {resp.get('error')}", file=sys.stderr)
            return 1
        return 0 if resp.get("ok") else 1

    return serve_stdio(model_dir=args.model_dir, light_mode=args.light_mode)


if __name__ == "__main__":
    raise SystemExit(main())
