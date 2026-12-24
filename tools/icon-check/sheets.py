"""The exported icon sheets of a packdata directory, and the items they belong to."""
import json, os
from functools import cache, cached_property
from PIL import Image


class Sheets:
    def __init__(self, pack):
        self.pack = pack
        with open(os.path.join(pack, "icons", "icons.json"), encoding="utf8") as fh:
            self.info = json.load(fh)
        self.cell, self.columns = self.info["cell"], self.info["columns"]
        self.per_sheet = self.columns * self.info["rows"]
        self.sheet = cache(self.sheet)

    @cached_property
    def items(self):
        with open(os.path.join(self.pack, "items.jsonl"), encoding="utf8") as fh:
            return [json.loads(line) for line in fh]

    def sheet(self, s):
        return Image.open(os.path.join(self.pack, "icons", self.info["files"][s])).convert("RGBA")

    def crop(self, n, columns=1, rows=1):
        """The icon of row n, or a piece of its sheet that starts there."""
        x, y = n % self.per_sheet % self.columns * self.cell, n % self.per_sheet // self.columns * self.cell
        return self.sheet(n // self.per_sheet).crop((x, y, x + columns * self.cell, y + rows * self.cell))
