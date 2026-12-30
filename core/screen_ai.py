"""Cross-platform ctypes interface to Chrome's ScreenAI OCR library.

Supports:
- Linux   (``libchromescreenai.so`` + compiled ``_chromium_stubs.so``)
- macOS   (``libchromescreenai.so``)
- Windows (``chrome_screen_ai.dll``)

Adapted from sergiocorreia/clv-locro (MIT License, Copyright (c) 2026 Sergio Correia).
Calls Chrome's ScreenAI binary directly without launching a browser window and decodes
the returned ``chrome_screen_ai.VisualAnnotation`` protobuf into structured lines,
words, and pixel bounding boxes.
"""

from __future__ import annotations

import ctypes
import logging
import os
import shutil
import struct
import subprocess
import sys
from collections import defaultdict
from dataclasses import asdict, dataclass, field
from pathlib import Path

from PIL import Image

log = logging.getLogger(__name__)

if sys.platform == "win32":
    LIB_NAME = "chrome_screen_ai.dll"
elif sys.platform in ("linux", "darwin"):
    LIB_NAME = "libchromescreenai.so"
else:
    raise RuntimeError(f"Unsupported platform for ScreenAI: {sys.platform}")

_STUBS_NAME = "_chromium_stubs.so"

# On Linux, libchromescreenai.so references 4 Chromium-internal symbols that are
# never invoked during OCR, but the dynamic linker requires them to be defined.
_STUBS_SOURCE = """\
#include <stddef.h>
void *unsupported_gzopen(const char *path, const char *mode) { return NULL; }
int unsupported_gzread(void *file, void *buf, unsigned len) { return 0; }
int unsupported_gzclose(void *file) { return 0; }
void _ZN12threadlogger21EnableThreadedLoggingEi(int x) {}
"""

_stubs_loaded = False
_native_suppressed = False
_model_dir: Path | None = None
_file_cache: dict[str, bytes] = {}


# ---------------------------------------------------------------------------
# Data models
# ---------------------------------------------------------------------------


@dataclass
class BoundingBox:
    x: float
    y: float
    width: float
    height: float
    angle: float = 0.0


@dataclass
class OcrWord:
    text: str
    bounding_box: BoundingBox
    confidence: float | None = None


@dataclass
class OcrLine:
    text: str
    words: list[OcrWord] = field(default_factory=list)
    bounding_box: BoundingBox | None = None
    block_id: int = 0
    paragraph_id: int = 0


@dataclass
class OcrPageResult:
    width: int
    height: int
    lines: list[OcrLine] = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)


# ---------------------------------------------------------------------------
# Cross-platform path discovery
# ---------------------------------------------------------------------------


def default_data_dir() -> Path:
    """Return the platform-standard data directory for ScreenLens ScreenAI models."""
    home = Path.home()
    if sys.platform == "win32":
        local = os.environ.get("LOCALAPPDATA")
        base = Path(local) if local else home / "AppData" / "Local"
        return base / "ScreenLens" / "screen_ai"
    if sys.platform == "darwin":
        return home / "Library" / "Application Support" / "ScreenLens" / "screen_ai"
    xdg = os.environ.get("XDG_DATA_HOME")
    base = Path(xdg) if xdg else home / ".local" / "share"
    return base / "screenlens" / "screen_ai"


def candidate_component_bases() -> list[Path]:
    """Return candidate directories where ScreenAI may already exist on this OS."""
    home = Path.home()
    if sys.platform == "win32":
        local = Path(os.environ.get("LOCALAPPDATA") or (home / "AppData" / "Local"))
        return [
            default_data_dir(),
            local / "locro",
            local / "Google" / "Chrome" / "User Data" / "screen_ai",
            local / "Google" / "Chrome Beta" / "User Data" / "screen_ai",
            local / "Google" / "Chrome SxS" / "User Data" / "screen_ai",
            local / "Chromium" / "User Data" / "screen_ai",
            local / "BraveSoftware" / "Brave-Browser" / "User Data" / "screen_ai",
            local / "Microsoft" / "Edge" / "User Data" / "screen_ai",
        ]

    if sys.platform == "darwin":
        app_support = home / "Library" / "Application Support"
        return [
            default_data_dir(),
            app_support / "locro",
            app_support / "Google" / "Chrome" / "screen_ai",
            app_support / "Google" / "Chrome Beta" / "screen_ai",
            app_support / "Google" / "Chrome Canary" / "screen_ai",
            app_support / "Chromium" / "screen_ai",
            app_support / "BraveSoftware" / "Brave-Browser" / "screen_ai",
            app_support / "Microsoft Edge" / "screen_ai",
        ]

    # Linux
    xdg = Path(os.environ["XDG_DATA_HOME"]) if os.environ.get("XDG_DATA_HOME") else home / ".local" / "share"
    return [
        default_data_dir(),
        xdg / "gnome-ocr-tool" / "screen_ai",
        xdg / "locro",
        home / ".config" / "google-chrome" / "screen_ai",
        home / ".config" / "google-chrome-beta" / "screen_ai",
        home / ".config" / "google-chrome-unstable" / "screen_ai",
        home / ".config" / "chromium" / "screen_ai",
        home / ".config" / "BraveSoftware" / "Brave-Browser" / "screen_ai",
        home / ".var" / "app" / "com.google.Chrome" / "config" / "google-chrome" / "screen_ai",
        home / ".var" / "app" / "org.chromium.Chromium" / "config" / "chromium" / "screen_ai",
        home / ".var" / "app" / "com.brave.Browser" / "config" / "BraveSoftware" / "Brave-Browser" / "screen_ai",
    ]


def find_screen_ai_dir(explicit_dir: str | Path | None = None) -> Path:
    """Locate the newest version directory containing the ScreenAI shared library."""
    env_dir = os.environ.get("SCREENLENS_SCREEN_AI_DIR") or os.environ.get("GNOME_OCR_SCREEN_AI_DIR")
    for candidate in (explicit_dir, env_dir):
        if not candidate:
            continue
        p = Path(candidate).expanduser()
        if (p / LIB_NAME).exists():
            return p
        if p.is_dir():
            for child in sorted(p.iterdir(), reverse=True):
                if child.is_dir() and (child / LIB_NAME).exists():
                    return child

    for base in candidate_component_bases():
        if not base.exists():
            continue
        if (base / LIB_NAME).exists():
            return base
        for child in sorted(base.iterdir(), reverse=True):
            if child.is_dir() and (child / LIB_NAME).exists():
                return child

    raise FileNotFoundError(
        f"Chrome ScreenAI library ({LIB_NAME}) not found.\n"
        "To set it up:\n"
        "  1. Open Google Chrome or Chromium and visit chrome://components\n"
        "  2. Find 'Screen AI' and click 'Check for update'\n"
        "  3. Run: python3 -m core.setup_screen_ai"
    )


# ---------------------------------------------------------------------------
# Linux Chromium stubs & native stderr suppression
# ---------------------------------------------------------------------------


def find_c_compiler() -> str | None:
    if sys.platform != "linux":
        return None
    for compiler in ("cc", "gcc", "clang"):
        found = shutil.which(compiler)
        if found:
            return found
    return None


def ensure_chromium_stubs(model_dir: Path) -> Path | None:
    """Compile (once) and preload the Chromium stub shared library on Linux."""
    global _stubs_loaded
    if sys.platform != "linux":
        return None

    stubs_dir = default_data_dir()
    stubs_dir.mkdir(parents=True, exist_ok=True)

    stubs_path = model_dir / _STUBS_NAME
    if not stubs_path.exists():
        stubs_path = stubs_dir / _STUBS_NAME

    if not stubs_path.exists():
        compiler = find_c_compiler()
        if not compiler:
            raise RuntimeError(
                "A C compiler (gcc or clang) is required once on Linux to build "
                f"{_STUBS_NAME} for {LIB_NAME}. "
                "Install gcc (e.g. 'sudo dnf install gcc' or 'sudo apt install gcc') "
                "and run setup again."
            )
        log.info("Compiling Chromium stubs with %s -> %s", compiler, stubs_path)
        subprocess.run(
            [compiler, "-shared", "-fPIC", "-o", str(stubs_path), "-x", "c", "-"],
            input=_STUBS_SOURCE.encode("utf-8"),
            check=True,
        )

    if not _stubs_loaded:
        ctypes.CDLL(str(stubs_path), mode=os.RTLD_LAZY | ctypes.RTLD_GLOBAL)
        _stubs_loaded = True
    return stubs_path


def _suppress_native_stderr() -> None:
    """Redirect native fd 2 to /dev/null while keeping Python logging on stderr."""
    global _native_suppressed
    if _native_suppressed:
        return
    _native_suppressed = True

    for var in ("GLOG_minloglevel", "TF_CPP_MIN_LOG_LEVEL", "ABSL_MIN_LOG_LEVEL"):
        os.environ.setdefault(var, "3")

    sys.stderr.flush()
    try:
        if sys.platform == "win32":
            ctypes.cdll.msvcrt.fflush(None)
        else:
            ctypes.CDLL(None).fflush(None)
    except Exception:
        pass

    try:
        saved_err = os.dup(2)
        devnull_fd = os.open(os.devnull, os.O_WRONLY)
        os.dup2(devnull_fd, 2)
        os.close(devnull_fd)

        real_stderr = os.fdopen(saved_err, "w", closefd=False)
        for handler in logging.root.handlers:
            if isinstance(handler, logging.StreamHandler) and handler.stream is sys.stderr:
                handler.stream = real_stderr
        sys.stderr = real_stderr
    except OSError:
        pass


# ---------------------------------------------------------------------------
# Model file callbacks
# ---------------------------------------------------------------------------

_GetFileSizeFn = ctypes.CFUNCTYPE(ctypes.c_uint32, ctypes.c_char_p)
_GetFileContentFn = ctypes.CFUNCTYPE(None, ctypes.c_char_p, ctypes.c_uint32, ctypes.c_void_p)


def _read_model_file(relative_path: str) -> bytes:
    if relative_path in _file_cache:
        return _file_cache[relative_path]
    assert _model_dir is not None
    full_path = _model_dir / relative_path
    if not full_path.exists():
        log.warning("ScreenAI model file not found: %s", full_path)
        return b""
    data = full_path.read_bytes()
    _file_cache[relative_path] = data
    return data


@_GetFileSizeFn
def _get_file_size_cb(path: ctypes.c_char_p) -> int:
    s = path.decode("utf-8") if isinstance(path, bytes) else path
    return len(_read_model_file(s))


@_GetFileContentFn
def _get_file_content_cb(path: ctypes.c_char_p, buf_size: int, buf: ctypes.c_void_p) -> None:
    s = path.decode("utf-8") if isinstance(path, bytes) else path
    data = _read_model_file(s)
    n = min(len(data), buf_size)
    ctypes.memmove(buf, data[:n], n)


# ---------------------------------------------------------------------------
# SkBitmap struct layout (64-bit)
# ---------------------------------------------------------------------------

_kBGRA_8888 = 6
_kPremul = 2


class _SkImageInfo(ctypes.Structure):
    _fields_ = [
        ("fColorSpace", ctypes.c_void_p),
        ("fColorType", ctypes.c_int32),
        ("fAlphaType", ctypes.c_int32),
        ("fWidth", ctypes.c_int32),
        ("fHeight", ctypes.c_int32),
    ]


class _SkPixmap(ctypes.Structure):
    _fields_ = [
        ("fPixels", ctypes.c_void_p),
        ("fRowBytes", ctypes.c_size_t),
        ("fInfo", _SkImageInfo),
    ]


class _SkBitmap(ctypes.Structure):
    _fields_ = [
        ("fPixelRef", ctypes.c_void_p),
        ("fPixmap", _SkPixmap),
        ("fFlags", ctypes.c_uint8),
    ]


class _FakeSkPixelRef(ctypes.Structure):
    _fields_ = [
        ("vtable_ptr", ctypes.c_void_p),
        ("refcount", ctypes.c_int32),
        ("_pad", ctypes.c_int32),
        ("fWidth", ctypes.c_int32),
        ("fHeight", ctypes.c_int32),
        ("fPixels", ctypes.c_void_p),
        ("fRowBytes", ctypes.c_size_t),
        ("_extra", ctypes.c_uint8 * 64),
    ]


_FAKE_VTABLE = (ctypes.c_void_p * 16)()


def _make_bitmap(bgra_pixels: bytes, width: int, height: int) -> _SkBitmap:
    row_bytes = width * 4
    pixel_buf = ctypes.create_string_buffer(bgra_pixels, len(bgra_pixels))
    addr = ctypes.addressof(pixel_buf)

    info = _SkImageInfo(
        fColorSpace=0,
        fColorType=_kBGRA_8888,
        fAlphaType=_kPremul,
        fWidth=width,
        fHeight=height,
    )
    pixmap = _SkPixmap(fPixels=addr, fRowBytes=row_bytes, fInfo=info)
    pxref = _FakeSkPixelRef(
        vtable_ptr=ctypes.addressof(_FAKE_VTABLE),
        refcount=1,
        fWidth=width,
        fHeight=height,
        fPixels=addr,
        fRowBytes=row_bytes,
    )
    bm = _SkBitmap(fPixelRef=ctypes.addressof(pxref), fPixmap=pixmap, fFlags=0)
    bm._prevent_gc = (pixel_buf, pxref)
    return bm


# ---------------------------------------------------------------------------
# Protobuf wire-format decoder for chrome_screen_ai.VisualAnnotation
# ---------------------------------------------------------------------------


def _decode_varint(data: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        b = data[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7


def _decode_raw(data: bytes) -> list[tuple[int, int, object]]:
    pos = 0
    items: list[tuple[int, int, object]] = []
    while pos < len(data):
        try:
            tag, pos = _decode_varint(data, pos)
        except (IndexError, ValueError):
            break
        fn, wt = tag >> 3, tag & 7
        if wt == 0:
            val, pos = _decode_varint(data, pos)
        elif wt == 1:
            val = struct.unpack("<d", data[pos : pos + 8])[0]
            pos += 8
        elif wt == 2:
            length, pos = _decode_varint(data, pos)
            val = data[pos : pos + length]
            pos += length
        elif wt == 5:
            val = struct.unpack("<f", data[pos : pos + 4])[0]
            pos += 4
        else:
            break
        items.append((fn, wt, val))
    return items


def _to_signed_int32(val: int) -> int:
    val &= 0xFFFFFFFF
    return val - 0x100000000 if val >= 0x80000000 else val


def _parse_rect(data: bytes) -> BoundingBox:
    x = y = w = h = 0
    angle = 0.0
    for fn, wt, val in _decode_raw(data):
        if fn == 1 and wt == 0:
            x = _to_signed_int32(int(val))
        elif fn == 2 and wt == 0:
            y = _to_signed_int32(int(val))
        elif fn == 3 and wt == 0:
            w = _to_signed_int32(int(val))
        elif fn == 4 and wt == 0:
            h = _to_signed_int32(int(val))
        elif fn == 5 and wt == 5:
            angle = float(val)
    return BoundingBox(x=float(x), y=float(y), width=float(w), height=float(h), angle=angle)


def _parse_word(data: bytes) -> OcrWord:
    text = ""
    bbox = BoundingBox(0.0, 0.0, 0.0, 0.0)
    confidence: float | None = None
    for fn, wt, val in _decode_raw(data):
        if fn == 2 and wt == 2:
            bbox = _parse_rect(bytes(val))
        elif fn == 3 and wt == 2:
            text = bytes(val).decode("utf-8", errors="replace")
        elif fn == 15 and wt == 5:
            confidence = float(val)
    return OcrWord(text=text, bounding_box=bbox, confidence=confidence)


def _parse_line(data: bytes) -> OcrLine:
    words: list[OcrWord] = []
    bbox: BoundingBox | None = None
    text = ""
    block_id = 0
    paragraph_id = 0
    for fn, wt, val in _decode_raw(data):
        if fn == 1 and wt == 2:
            words.append(_parse_word(bytes(val)))
        elif fn == 2 and wt == 2:
            bbox = _parse_rect(bytes(val))
        elif fn == 3 and wt == 2:
            text = bytes(val).decode("utf-8", errors="replace")
        elif fn == 5 and wt == 0:
            block_id = int(val)
        elif fn == 11 and wt == 0:
            paragraph_id = int(val)
    return OcrLine(
        text=text,
        words=words,
        bounding_box=bbox,
        block_id=block_id,
        paragraph_id=paragraph_id,
    )


def parse_visual_annotation(data: bytes) -> list[OcrLine]:
    """Parse a serialized ``chrome_screen_ai.VisualAnnotation`` protobuf."""
    return [_parse_line(bytes(val)) for fn, wt, val in _decode_raw(data) if fn == 2 and wt == 2]


# ---------------------------------------------------------------------------
# High-level ScreenAI OCR engine
# ---------------------------------------------------------------------------


class ScreenAIEngine:
    """Persistent wrapper around Chrome's ScreenAI shared library."""

    def __init__(
        self,
        model_dir: str | Path | None = None,
        *,
        light_mode: bool = False,
        verbose: bool = False,
    ) -> None:
        global _model_dir
        resolved = find_screen_ai_dir(model_dir)
        _model_dir = resolved
        self.model_dir = resolved

        lib_path = resolved / LIB_NAME
        ensure_chromium_stubs(resolved)

        if not verbose:
            _suppress_native_stderr()

        self._dll = ctypes.CDLL(str(lib_path))
        self._bind()

        if light_mode:
            self._dll.SetOCRLightMode(True)

        self._dll.SetFileContentFunctions(_get_file_size_cb, _get_file_content_cb)
        if not self._dll.InitOCRUsingCallback():
            raise RuntimeError(f"Failed to initialize ScreenAI OCR pipeline from {resolved}")

        self._max_dim = int(self._dll.GetMaxImageDimension()) or 4096

    def _bind(self) -> None:
        d = self._dll
        d.GetLibraryVersion.argtypes = [ctypes.POINTER(ctypes.c_uint32)] * 2
        d.GetLibraryVersion.restype = None
        d.SetFileContentFunctions.argtypes = [_GetFileSizeFn, _GetFileContentFn]
        d.SetFileContentFunctions.restype = None
        d.InitOCRUsingCallback.argtypes = []
        d.InitOCRUsingCallback.restype = ctypes.c_bool
        d.SetOCRLightMode.argtypes = [ctypes.c_bool]
        d.SetOCRLightMode.restype = None
        d.GetMaxImageDimension.argtypes = []
        d.GetMaxImageDimension.restype = ctypes.c_uint32
        d.PerformOCR.argtypes = [
            ctypes.POINTER(_SkBitmap),
            ctypes.POINTER(ctypes.c_uint32),
        ]
        d.PerformOCR.restype = ctypes.c_void_p
        d.FreeLibraryAllocatedCharArray.argtypes = [ctypes.c_void_p]
        d.FreeLibraryAllocatedCharArray.restype = None

    @property
    def version(self) -> tuple[int, int]:
        major, minor = ctypes.c_uint32(), ctypes.c_uint32()
        self._dll.GetLibraryVersion(ctypes.byref(major), ctypes.byref(minor))
        return int(major.value), int(minor.value)

    def ocr_image(self, img: Image.Image) -> OcrPageResult:
        """Run OCR on a PIL Image, scaling coordinates back to original image pixels."""
        orig_w, orig_h = img.size
        scale = 1.0
        work = img
        if max(orig_w, orig_h) > self._max_dim:
            scale = self._max_dim / max(orig_w, orig_h)
            work = img.resize(
                (max(1, int(orig_w * scale)), max(1, int(orig_h * scale))),
                Image.LANCZOS,
            )

        work = work.convert("RGBA")
        w, h = work.size
        bgra = work.tobytes("raw", "BGRA")

        bm = _make_bitmap(bgra, w, h)
        out_len = ctypes.c_uint32(0)
        ptr = self._dll.PerformOCR(ctypes.byref(bm), ctypes.byref(out_len))
        if not ptr:
            return OcrPageResult(width=orig_w, height=orig_h, lines=[])

        try:
            raw = ctypes.string_at(ptr, out_len.value)
        finally:
            self._dll.FreeLibraryAllocatedCharArray(ptr)

        lines = parse_visual_annotation(raw)

        inv_scale = 1.0 / scale
        if inv_scale != 1.0:
            for ln in lines:
                if ln.bounding_box:
                    ln.bounding_box.x *= inv_scale
                    ln.bounding_box.y *= inv_scale
                    ln.bounding_box.width *= inv_scale
                    ln.bounding_box.height *= inv_scale
                for wd in ln.words:
                    wd.bounding_box.x *= inv_scale
                    wd.bounding_box.y *= inv_scale
                    wd.bounding_box.width *= inv_scale
                    wd.bounding_box.height *= inv_scale

        for ln in lines:
            if not ln.words and ln.text.strip() and ln.bounding_box:
                ln.words = [OcrWord(text=ln.text.strip(), bounding_box=ln.bounding_box)]

        blocks_map: dict[int, list[OcrLine]] = defaultdict(list)
        for ln in lines:
            blocks_map[ln.block_id].append(ln)
        ordered: list[OcrLine] = []
        for block_id in sorted(blocks_map):
            block_lines = blocks_map[block_id]
            block_lines.sort(
                key=lambda l: (
                    l.bounding_box.y if l.bounding_box else 0.0,
                    l.bounding_box.x if l.bounding_box else 0.0,
                )
            )
            ordered.extend(block_lines)

        return OcrPageResult(width=orig_w, height=orig_h, lines=ordered)
