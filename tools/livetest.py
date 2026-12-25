"""What the scripts that check the body on the test instance (testserver/) share: a bot to command there, the
instance's own settings, and a report of checks. Everything goes to 127.0.0.1."""
import contextlib
import itertools
import json
import time
from pathlib import Path

from bridge import ROOT, local_env
from rcon import Rcon

SERVER = Path(ROOT) / "testserver"
TOKEN_FILE = SERVER / "config/aiplayer/bridge-token.txt"


def test_port(kind, default=None):
    """The port tools/local.env (or the environment) gives the test instance: kind is GAME, RCON or BRIDGE."""
    return int(local_env(f"AIPLAYER_TEST_{kind}_PORT") or default)


def rcon_password():
    return (SERVER / ".rcon-password").read_text().strip()


def server_settings():
    """The instance's server.properties and the mod's aiplayer.json, to refuse any server but the intended one."""
    lines = (SERVER / "server.properties").read_text().splitlines()
    props = dict(line.split("=", 1) for line in lines if "=" in line and not line.startswith("#"))
    return props, json.loads((SERVER / "config/aiplayer/aiplayer.json").read_text())


def wait_for(probe, seconds, poll=0.2):
    """Asks until the answer is truthy, and returns it; the last answer when the time is up."""
    deadline = time.monotonic() + seconds
    while not (answer := probe()) and time.monotonic() < deadline:
        time.sleep(poll)
    return answer


def pos(p):
    return dict(zip("xyz", p))


def at(found, p):
    """The one of these containers that stands at p."""
    return next((c for c in found if (c["x"], c["y"], c["z"]) == p), None)


def summary(task):
    """What matters of a finished task."""
    return task and {k: task[k] for k in ("type", "state", "result", "error") if task.get(k) is not None}


class Body:
    """A bot on the test instance: bridge calls in its name, tasks run to their end, and RCON to arrange its world."""

    def __init__(self, name, bridge, rcon_port, tries=1):
        self.name, self.bridge = name, bridge
        self.rcon_port, self.password = rcon_port, rcon_password()
        self.tries = tries

    def rc(self, command):
        # An arena can be some nine hundred commands, each its own connection; the server now and then drops one. Only
        # connecting is tried again: a command whose answer was lost may have run, and a second `give` would double it.
        for left in reversed(range(self.tries)):
            try:
                rcon = Rcon("127.0.0.1", self.rcon_port, self.password)
                break
            except OSError:
                if not left:
                    raise
                time.sleep(0.5)
        with contextlib.closing(rcon):
            return rcon.cmd(command)

    def ask(self, method, **params):
        """A call that is not about this bot."""
        return self.bridge.call(method, params)

    def call(self, method, **params):
        return self.ask(method, **{"bot": self.name, **params})

    def ensure_online(self, **where):
        try:
            online = self.call("bot.status").get("online")
        except RuntimeError:  # no such bot yet
            online = False
        if not online:
            self.ask("bot.spawn", name=self.name, **where)

    def run(self, spec, seconds=60, poll=0.5):
        """Runs one task to its end; TimeoutError when it takes longer."""
        self.call("task.start", task=spec)
        return self.bridge.wait_task(self.name, seconds, poll)

    def task(self, spec, seconds=60):
        """The same, and a task that takes longer is cancelled and reported as timed out."""
        try:
            return self.run(spec, seconds)
        except TimeoutError:
            active = self.call("task.list")["active"]
            self.call("task.cancel")
            return {"state": "timeout", "type": spec["type"], "active": active}

    def containers(self, center, radius=8, **more):
        return self.ask("world.containers", **pos(center), radius=radius, kinds=2000, **more)["containers"]


class Builder(Rcon):
    """Many setblock commands over one RCON connection: building a test fixture block by block."""

    def __init__(self):
        super().__init__("127.0.0.1", test_port("RCON", 25576), rcon_password())

    def put(self, x, y, z, block, meta=0):
        return self.cmd(f"setblock {x} {y} {z} {block} {meta}")

    def box(self, xs, ys, zs, block, meta=0):
        for x, z, y in itertools.product(xs, zs, ys):
            self.put(x, y, z, block, meta)


class Report:
    """Named checks, printed as they are made and written to a JSON file with whatever else was kept."""

    def __init__(self, out, detail_chars):
        self.out, self.detail_chars = out, detail_chars
        self.data = {"steps": []}
        self.failures = []

    def keep(self, key, value):
        self.data[key] = value
        return value

    def check(self, name, ok, detail):
        self.data["steps"].append({"name": name, "ok": bool(ok), "detail": detail})
        print(f"ok   {name}" if ok else f"FAIL {name}  {json.dumps(detail, ensure_ascii=False)[:self.detail_chars]}", flush=True)
        if not ok:
            self.failures.append(name)

    def write(self):
        self.data["failures"] = self.failures
        with open(self.out, "w", encoding="utf-8") as fh:
            json.dump(self.data, fh, ensure_ascii=False, indent=1)
        steps = len(self.data["steps"])
        print(f"{steps - len(self.failures)} of {steps} checks passed; report in {self.out}", flush=True)
