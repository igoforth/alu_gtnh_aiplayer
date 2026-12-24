#!/usr/bin/env python3
"""Numbers about tooltips.jsonl: how big, how long, which lines come up most, which depend on who looks.

  tools/tooltip-check/stats.py [--out DIR] [--top N]
"""
import collections
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def opt(flag, default):
    argv = sys.argv[1:]
    return argv[argv.index(flag) + 1] if flag in argv else default


out = opt("--out", os.path.join(ROOT, "brain", "packdata"))
top = int(opt("--top", "50"))
path = os.path.join(out, "tooltips.jsonl")
rows = [json.loads(l) for l in open(path, encoding="utf8")]
names = {}
for l in open(os.path.join(out, "items.jsonl"), encoding="utf8"):
    o = json.loads(l)
    names[(o["id"], o["meta"])] = o.get("name", "")
total_items = len(names)
KINDS = ("tip", "shift", "ctrl")


def mod(o):
    return o["id"].split(":")[0]


def lines(o, *kinds):
    return [line for kind in kinds or KINDS for line in o.get(kind, [])]


def label(o):
    return "%s/%d %s" % (o["id"], o["meta"], names.get((o["id"], o["meta"]), ""))


print("file: %s, %.1f MB, %d lines of it" % (path, os.path.getsize(path) / 1e6, len(rows)))
print("items in items.jsonl: %d; with a tooltip: %d (%.0f%%); with another one for Shift: %d; for Ctrl: %d"
      % (total_items, len(rows), 100.0 * len(rows) / total_items, sum("shift" in o for o in rows), sum("ctrl" in o for o in rows)))
print("lines: %d in tip, %d in shift, %d in ctrl" % tuple(sum(len(lines(o, kind)) for o in rows) for kind in KINDS))
sizes = sorted(len(o["tip"]) for o in rows)
print("lines of tip per item: median %d, 90%% have at most %d, 99%% at most %d" % (sizes[len(sizes) // 2], sizes[int(len(sizes) * 0.9)], sizes[int(len(sizes) * 0.99)]))
for kind in KINDS:
    o = max(rows, key=lambda o: len(lines(o, kind)))
    print("longest %s: %d lines, %s" % (kind, len(lines(o, kind)), label(o)))
o = max(rows, key=lambda o: len("".join(lines(o))))
print("most text: %d characters, %s" % (len("".join(lines(o))), label(o)))

# How many items a line is on (once per item, whichever of the three lists it is in).
on = collections.Counter()
where = {}
mods_of = collections.defaultdict(collections.Counter)
for o in rows:
    for l in dict.fromkeys(filter(None, lines(o))):
        on[l] += 1
        where.setdefault(l, (o["id"], o["meta"]))
        mods_of[l][mod(o)] += 1
print("\ndistinct lines: %d" % len(on))
print("\nthe %d lines that are on the most items (items, line, mods it is mostly on):" % top)
for l, n in on.most_common(top):
    m = ", ".join("%s %d" % kv for kv in mods_of[l].most_common(3))
    print("%6d  %-60s  [%s]" % (n, l, m))

print("\nby mod: items with a tooltip")
c = collections.Counter(mod(o) for o in rows)
print(", ".join("%s %d" % kv for kv in c.most_common(25)))

# Lines that say something about the one who looks or about this one stack rather than about the kind of item.
watch = [
    ("eaten before / food history", r"食用任何食物|食物恢复的饥饿值|尚未食用|已食用|吃过"),
    ("a key that is not bound here (shows as NONE)", r"NONE"),
    ("research, knowledge, scanning", r"未研究|需要研究|未解锁|尚未解锁|未扫描|未知的|未鉴定|未分析|<未知|unknown|not researched"),
    ("owner, binding, linking", r"所有者|拥有者|绑定|未链接|未连接|Owner|未绑定"),
    ("charge or contents of this one stack", r"^(充能|已存储能量|电量|能量)[:：]|^\d[\d,\.]* ?/ ?[\d,\.]+ ?[kMG]? ?(EU|RF|AE|J|字节|类型)|/ ?[\d,\.]+[kMG]? (EU|RF)\b"),
    ("experience or level of this one tool", r"经验[:：] ?\d|工具等级|备受摧残"),
    ("guide hint", r"长按 \[G\] 打开指南"),
    ("asks for a key", r"按住|Hold |按下 |<按住"),
]
print("\nlines that depend on who looks at them or on the one stack (items, pattern; examples):")
for about, pattern in watch:
    rx = re.compile(pattern, re.I)
    hits = [(l, n) for l, n in on.items() if rx.search(l)]
    items = {(o["id"], o["meta"]) for o in rows if any(map(rx.search, lines(o)))}
    hits.sort(key=lambda x: -x[1])
    print("%6d items  %s  (%d distinct lines)" % (len(items), about, len(hits)))
    for l, n in hits[:6]:
        print("          %5d  %s   <- %s/%d" % (n, l[:90], where[l][0], where[l][1]))
