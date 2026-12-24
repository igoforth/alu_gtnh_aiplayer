#!/usr/bin/env python3
"""A piece of one sheet, enlarged, on a loud background with the cell borders drawn in: for spotting spill-over.

  region.py PACKDATA OUT.png FIRST_ROW_NUMBER [COLS ROWS ZOOM]
"""
import sys
from PIL import Image, ImageDraw
from sheets import Sheets
pack, out, first = sys.argv[1], sys.argv[2], int(sys.argv[3])
cols, rows, zoom = (int(v) for v in (sys.argv[4:7] + ["16", "8", "3"][len(sys.argv) - 4:]))
sheets = Sheets(pack)
step = sheets.cell * zoom
piece = sheets.crop(first, cols, rows).resize((cols * step, rows * step), Image.NEAREST)
bg = Image.new("RGBA", piece.size, (255, 0, 255, 255))
bg.alpha_composite(piece)
d = ImageDraw.Draw(bg)
for c in range(cols + 1):
    d.line((c * step, 0, c * step, piece.size[1]), fill=(0, 255, 255, 255))
for r in range(rows + 1):
    d.line((0, r * step, piece.size[0], r * step), fill=(0, 255, 255, 255))
bg.convert("RGB").save(out)
print(out, bg.size)
