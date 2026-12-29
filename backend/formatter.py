"""Formatting helpers matching PowerToys Text Extractor modes.

Supports:
- ``default``: preserves lines and paragraph breaks between blocks
- ``single_line``: joins all recognized lines with a single space
- ``table``: groups horizontally aligned lines into rows and separates columns with tabs
"""

from __future__ import annotations

from .screen_ai import OcrLine


def format_ocr_lines(lines: list[OcrLine], mode: str = "default") -> str:
    """Format OCR lines according to the requested PowerToys-style mode."""
    non_empty = [ln for ln in lines if ln.text.strip()]
    if not non_empty:
        return ""

    if mode == "single_line":
        return " ".join(" ".join(ln.text.split()) for ln in non_empty)

    if mode == "table":
        return _format_as_table(non_empty)

    # Default mode: preserve line breaks, insert blank line between distinct blocks.
    parts: list[str] = []
    prev_block: int | None = None
    for ln in non_empty:
        if prev_block is not None and ln.block_id != prev_block:
            parts.append("")
        parts.append(ln.text.strip())
        prev_block = ln.block_id
    return "\n".join(parts)


def _format_as_table(lines: list[OcrLine]) -> str:
    """Cluster lines with overlapping vertical centers into tab-separated rows."""
    positioned: list[tuple[float, float, float, str]] = []
    for ln in lines:
        if ln.bounding_box and ln.bounding_box.height > 0:
            cy = ln.bounding_box.y + ln.bounding_box.height / 2.0
            h = ln.bounding_box.height
            x = ln.bounding_box.x
        else:
            cy, h, x = 0.0, 16.0, 0.0
        positioned.append((cy, h, x, ln.text.strip()))

    positioned.sort(key=lambda item: (item[0], item[2]))

    rows: list[list[tuple[float, float, float, str]]] = []
    for item in positioned:
        cy, h, _, _ = item
        if not rows:
            rows.append([item])
            continue
        last_row = rows[-1]
        avg_cy = sum(r[0] for r in last_row) / len(last_row)
        avg_h = sum(r[1] for r in last_row) / len(last_row)
        if abs(cy - avg_cy) <= max(6.0, avg_h * 0.6):
            last_row.append(item)
        else:
            rows.append([item])

    formatted_rows: list[str] = []
    for row in rows:
        row.sort(key=lambda item: item[2])
        formatted_rows.append("\t".join(item[3] for item in row))
    return "\n".join(formatted_rows)
