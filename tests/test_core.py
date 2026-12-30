"""Unit tests for the cross-platform ScreenLens core (protobuf, formatter, daemon)."""

from __future__ import annotations

import json
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock

from PIL import Image

from core.daemon import OcrDaemon
from core.formatter import format_ocr_lines
from core.screen_ai import BoundingBox, OcrLine, OcrPageResult, OcrWord, parse_visual_annotation


def _encode_varint(value: int) -> bytes:
    if value < 0:
        value &= 0xFFFFFFFF
    out = bytearray()
    while True:
        b = value & 0x7F
        value >>= 7
        if value:
            out.append(b | 0x80)
        else:
            out.append(b)
            break
    return bytes(out)


def _encode_field_varint(field_num: int, value: int) -> bytes:
    return _encode_varint((field_num << 3) | 0) + _encode_varint(value)


def _encode_field_bytes(field_num: int, payload: bytes) -> bytes:
    return _encode_varint((field_num << 3) | 2) + _encode_varint(len(payload)) + payload


def _encode_field_float(field_num: int, value: float) -> bytes:
    return _encode_varint((field_num << 3) | 5) + struct.pack("<f", value)


def _encode_rect(x: int, y: int, w: int, h: int, angle: float = 0.0) -> bytes:
    data = (
        _encode_field_varint(1, x)
        + _encode_field_varint(2, y)
        + _encode_field_varint(3, w)
        + _encode_field_varint(4, h)
    )
    if angle:
        data += _encode_field_float(5, angle)
    return data


class TestProtobufDecoder(unittest.TestCase):
    def test_parse_visual_annotation_words_and_lines(self) -> None:
        word1 = (
            _encode_field_bytes(2, _encode_rect(10, 20, 40, 14))
            + _encode_field_bytes(3, b"Hello")
            + _encode_field_float(15, 0.98)
        )
        word2 = (
            _encode_field_bytes(2, _encode_rect(56, 20, 44, 14))
            + _encode_field_bytes(3, b"world")
            + _encode_field_float(15, 0.95)
        )
        line = (
            _encode_field_bytes(1, word1)
            + _encode_field_bytes(1, word2)
            + _encode_field_bytes(2, _encode_rect(10, 20, 90, 14))
            + _encode_field_bytes(3, b"Hello world")
            + _encode_field_varint(5, 2)
        )
        annotation = _encode_field_bytes(2, line)

        lines = parse_visual_annotation(annotation)
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0].text, "Hello world")
        self.assertEqual(lines[0].block_id, 2)
        self.assertEqual(len(lines[0].words), 2)
        self.assertEqual(lines[0].words[0].text, "Hello")
        self.assertEqual(lines[0].words[0].bounding_box.x, 10.0)
        self.assertEqual(lines[0].words[1].text, "world")
        self.assertEqual(lines[0].words[1].bounding_box.width, 44.0)


class TestFormatter(unittest.TestCase):
    def setUp(self) -> None:
        self.lines = [
            OcrLine(text="Name", block_id=0, bounding_box=BoundingBox(10, 10, 40, 16)),
            OcrLine(text="Score", block_id=0, bounding_box=BoundingBox(120, 12, 45, 16)),
            OcrLine(text="Alice", block_id=1, bounding_box=BoundingBox(10, 40, 40, 16)),
            OcrLine(text="99", block_id=1, bounding_box=BoundingBox(120, 41, 20, 16)),
        ]

    def test_default_mode_preserves_block_breaks(self) -> None:
        self.assertEqual(format_ocr_lines(self.lines, mode="default"), "Name\nScore\n\nAlice\n99")

    def test_single_line_mode(self) -> None:
        self.assertEqual(format_ocr_lines(self.lines, mode="single_line"), "Name Score Alice 99")

    def test_table_mode_groups_rows_with_tabs(self) -> None:
        self.assertEqual(format_ocr_lines(self.lines, mode="table"), "Name\tScore\nAlice\t99")


class TestOcrDaemonProtocol(unittest.TestCase):
    def test_ping_and_hidpi_crop_mapping(self) -> None:
        daemon = OcrDaemon()
        ping = daemon.handle_request({"id": 1, "cmd": "ping"})
        self.assertTrue(ping["ok"])
        self.assertEqual(ping["id"], 1)
        self.assertIn("platform", ping)

        mock_engine = MagicMock()
        mock_engine.ocr_image.return_value = OcrPageResult(
            width=200,
            height=100,
            lines=[
                OcrLine(
                    text="OCR test",
                    block_id=0,
                    bounding_box=BoundingBox(20, 30, 120, 24),
                    words=[
                        OcrWord(text="OCR", bounding_box=BoundingBox(20, 30, 50, 24)),
                        OcrWord(text="test", bounding_box=BoundingBox(80, 30, 60, 24)),
                    ],
                )
            ],
        )
        daemon._engine = mock_engine

        with tempfile.TemporaryDirectory() as tmp:
            img_path = Path(tmp) / "screen.png"
            Image.new("RGB", (2000, 1000), color=(255, 255, 255)).save(img_path)

            resp = daemon.handle_request(
                {
                    "id": 2,
                    "cmd": "ocr",
                    "image_path": str(img_path),
                    "stage_size": {"width": 1000, "height": 500},
                    "crop": {"x": 100, "y": 50, "width": 100, "height": 50},
                    "mode": "default",
                }
            )

        self.assertTrue(resp["ok"])
        self.assertEqual(resp["text"], "OCR test")
        self.assertEqual(resp["crop_px"], {"x": 200, "y": 100, "width": 200, "height": 100})
        w0 = resp["lines"][0]["words"][0]
        self.assertEqual(w0["text"], "OCR")
        self.assertEqual(w0["bbox"], {"x": 110.0, "y": 65.0, "width": 25.0, "height": 12.0})
        json.dumps(resp)


if __name__ == "__main__":
    unittest.main()
