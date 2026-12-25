#!/usr/bin/env python3
"""Minimal NBT and Anvil region reading and writing (stdlib only), for building test worlds offline.

Tags are plain Python values wrapped where the type would be ambiguous: Byte, Short, Int, Long, Float, Double,
ByteArray, IntArray, String (str), List (a Python list with an element type), Compound (dict).
"""
import gzip
import io
import struct
import time
import zlib


class _Num:
    __slots__ = ("v",)

    def __init__(self, v):
        self.v = v

    def __repr__(self):
        return f"{type(self).__name__}({self.v!r})"

    def __eq__(self, other):
        return type(self) is type(other) and self.v == other.v


class Byte(_Num): pass
class Short(_Num): pass
class Int(_Num): pass
class Long(_Num): pass
class Float(_Num): pass
class Double(_Num): pass


class ByteArray(bytearray): pass


class IntArray(list): pass


class List(list):
    """A list tag; `kind` is the element tag id (10 compound, 8 string, ...)."""

    def __init__(self, items=(), kind=None):
        super().__init__(items)
        self.kind = kind


# Tag ids; the first six are numbers of one format each.
TAG = {Byte: 1, Short: 2, Int: 3, Long: 4, Float: 5, Double: 6, ByteArray: 7, str: 8, List: 9, dict: 10, IntArray: 11}
NUMBER = {TAG[t]: (t, fmt) for t, fmt in ((Byte, ">b"), (Short, ">h"), (Int, ">i"), (Long, ">q"), (Float, ">f"), (Double, ">d"))}


def _kind(v):
    kind = 10 if isinstance(v, dict) else TAG.get(type(v))
    if kind is None:
        raise TypeError(f"not an NBT value: {v!r}")
    return kind


def _take(buf, fmt):
    return struct.unpack(fmt, buf.read(struct.calcsize(fmt)))


def _text(buf):
    return buf.read(*_take(buf, ">H")).decode("utf-8", "surrogatepass")


def _encoded(text):
    b = text.encode("utf-8", "surrogatepass")
    return struct.pack(">H", len(b)) + b


def _compound(buf):
    out = {}
    while kind := _take(buf, ">b")[0]:
        name = _text(buf)
        out[name] = _read(buf, kind)
    return out


def _list(buf):
    kind, n = _take(buf, ">bi")
    return List([_read(buf, kind) for _ in range(n)], kind)


READ = {
    7: lambda buf: ByteArray(buf.read(*_take(buf, ">i"))),
    8: _text,
    9: _list,
    10: _compound,
    11: lambda buf: IntArray(_take(buf, ">%di" % _take(buf, ">i"))),
    **{kind: lambda buf, t=t, fmt=fmt: t(*_take(buf, fmt)) for kind, (t, fmt) in NUMBER.items()},
}


def _read(buf, kind):
    if kind not in READ:
        raise ValueError(f"unknown tag {kind}")
    return READ[kind](buf)


def _write(buf, v):
    kind = _kind(v)
    if kind in NUMBER:
        buf.write(struct.pack(NUMBER[kind][1], v.v))
    elif kind == 7:
        buf.write(struct.pack(">i", len(v)) + bytes(v))
    elif kind == 8:
        buf.write(_encoded(v))
    elif kind == 9:
        k = v.kind if v.kind is not None else (_kind(v[0]) if v else 1)
        buf.write(struct.pack(">bi", k, len(v)))
        for x in v:
            _write(buf, x)
    elif kind == 10:
        for name, x in v.items():
            buf.write(struct.pack(">b", _kind(x)) + _encoded(name))
            _write(buf, x)
        buf.write(b"\x00")
    elif kind == 11:
        buf.write(struct.pack(f">i{len(v)}i", len(v), *v))


def loads(data):
    """A root compound from uncompressed bytes."""
    buf = io.BytesIO(data)
    assert _take(buf, ">b") == (10,), "root is not a compound"
    buf.read(*_take(buf, ">H"))
    return _read(buf, 10)


def dumps(root, name=""):
    buf = io.BytesIO()
    buf.write(b"\x0a" + _encoded(name))
    _write(buf, root)
    return buf.getvalue()


def read_file(path):
    """level.dat and the like: gzip-compressed."""
    with open(path, "rb") as fh:
        data = fh.read()
    return loads(gzip.decompress(data) if data[:2] == b"\x1f\x8b" else data)


def write_file(path, root, name=""):
    with open(path, "wb") as fh:
        fh.write(gzip.compress(dumps(root, name)))


def read_region(path):
    """{(local x, local z): chunk root} of a region file."""
    with open(path, "rb") as fh:
        data = fh.read()
    out = {}
    for i in range(1024):
        (loc,) = struct.unpack_from(">I", data, 4 * i)
        if loc == 0:
            continue
        off = (loc >> 8) * 4096
        n, comp = struct.unpack_from(">IB", data, off)
        raw = data[off + 5: off + 4 + n]
        out[(i % 32, i // 32)] = loads(zlib.decompress(raw) if comp == 2 else gzip.decompress(raw))
    return out


def write_region(path, chunks):
    """Writes a whole region file from {(local x, local z): chunk root}."""
    header = bytearray(8192)
    body = bytearray()
    sector = 2
    now = int(time.time())
    for (x, z), root in sorted(chunks.items()):
        raw = zlib.compress(dumps(root))
        blob = struct.pack(">IB", len(raw) + 1, 2) + raw
        blob += b"\x00" * (-len(blob) % 4096)
        n = len(blob) // 4096
        i = x + 32 * z
        struct.pack_into(">I", header, 4 * i, (sector << 8) | n)
        struct.pack_into(">I", header, 4096 + 4 * i, now)
        body += blob
        sector += n
    with open(path, "wb") as fh:
        fh.write(header + body)
