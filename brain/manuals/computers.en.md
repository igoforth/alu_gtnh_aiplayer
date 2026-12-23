Read this when you are about to use an OpenComputers computer: switch it on, run OpenOS commands, write or edit files and Lua programs, install the system, or find out why it stopped.

# Finding one and switching it on
- A computer is a case (`OpenComputers:case1`, `case2`, `case3`) with a screen (`OpenComputers:screen1`…`screen3`) and a keyboard (`OpenComputers:keyboard`) placed on or beside the screen. `find_blocks` finds them. Every computer tool takes `at`: the position of the case, of the screen or of the keyboard; any of the three leads to the same computer.
- To run, the case needs a CPU, memory, an EEPROM with the Lua BIOS, a disk with an operating system on it (or the OpenOS floppy in a disk drive), a graphics card for the screen, and power. The case is a container: these parts sit in its slots.
- Switching on: sneak and right-click the case with an empty hand: `use_item { on: <case>, sneak: true }`. Then `computer_screen { at }`: its first line says whether the computer runs and, if it stopped, the last error.
- Reading (computer_screen without text or keys, `computer_edit` view) works from anywhere. Typing needs you within reach of the screen or the keyboard, with no task running, and a keyboard attached to the screen; a computer with a list of users takes input only from them (`useradd` on the computer adds a name). Out of reach: walk there with `go_to`, then call again.

# The three tools
- `computer_shell { at, command }` runs a command line and gives stdout, stderr and the exit status. It works only when the last line on the screen is the shell prompt (a path, then ` #`, e.g. `/home #`). How it does it: it types a small script into `/tmp`, runs it with output sent to files in `/tmp`, reads those files and removes them. You see those lines scroll by on the screen. A relative path in the command starts from the directory the prompt shows.
- A command that takes long: `timeout` (seconds, default 20) is how long computer_shell waits before it leaves the command running and returns what there is. With `background: true` it returns at once, and when the command ends its exit status, stdout and stderr come to you by themselves and wake you (after 30 minutes at the latest, with what there is by then). Until then that computer's shell is taken: computer_shell and the writing commands of computer_edit refuse there, computer_screen still works. If you are out of reach when it ends, the outcome still comes, and its files stay in `/tmp` for you to `rm` later.
- `computer_edit` is a text editor tool: `view` (numbered lines, `view_range`), `create` (`file_text`), `str_replace` (`old_str` must occur exactly once), `insert` (`insert_line`, `new_str`). Paths are absolute. The three that write send the whole file through the keyboard and then read it back from the disk; the result says whether what is on the disk matches. A file below the directory the shell is in is dropped onto the screen exactly as it is; a file elsewhere is typed into `cat`, which always ends the last line with a line break. `cd` to the file's directory first when that matters.
- `computer_screen { at, text?, keys? }` shows the screen and types when you give `text` (as it is, without Enter) or `keys` (`enter`, `tab`, `backspace`, `up`, `down`, `ctrl+c`, `ctrl+d`, `ctrl+alt+c`, `f1`…). The screen may not have changed yet when the result comes back: look again before deciding nothing happened. Use it for whatever is not a plain command: answering a question a program asks, a program that draws on the screen (`edit`, `less`, `lua` without a file), interrupting.
- No tool can tell whether the computer took what was typed: a busy computer queues at most 1,024 signals and drops the rest without a word. So every result reports what was read back, and when that is nothing, nothing happened; look at the screen and try again.

# OpenOS is not bash
- It has: `;` `&&` `||` `!`, pipes `|`, redirects `>` `>>` `<` `2>` `2>&1`, `$?`, `$VAR` and `${VAR}`, globs `*` and `?`, single and double quotes, backticks for command substitution, aliases, `set VAR=value`.
- It lacks: grouping with `( )` or `{ }`, `$( )`, here-documents, background `&`, `VAR=value` before a command or as an assignment, line continuation with `\`, and the programs `sed`, `tail`, `wc`, `awk`, `sort`, `tee`, `test`, `diff`, `kill`, `xargs`. A redirect binds to one command, not to a whole line.
- Its programs: `address alias cat cd clear components cp date df dmesg du echo edit find flash free grep head hostname install label less list ln ls lshw lua man mkdir mktmp mount mv pastebin primary ps pwd rc reboot redstone resolution rm rmdir set sh shutdown sleep source time touch tree umount unalias unset uptime useradd userdel wget which yes`. `man <name>` describes one.
- What bash would do with one of the missing programs, do in Lua: write a small `.lua` file with computer_edit and run it.
- Exit status: a program's first return value decides it. Nothing or `true` is 0, `false` is 1, a number is itself, any other value is 2, an uncaught Lua error is 128; a command that is not found is 1, with `file not found` on stderr. A program that returns nothing after printing its error still reports 0, and `wget` does that for every failure. So 0 is not proof: read stderr, and check the result itself (does the file exist, is it the right size).
- `ctrl+d` at an empty prompt ends the shell, which starts again with a cleared screen. `ctrl+c` is a request: a program that waits for events or sleeps receives it, and may catch or ignore it. `ctrl+alt+c` ends the running program. A program that computes without ever waiting hears neither.

# Limits
- A program that runs 5 seconds without yielding (no `os.sleep`, no waiting for an event) is ended with the error "too long without yielding"; when the shell cannot catch it, the whole computer crashes with it. Either way the exit status may still read 0: read stderr. Put `os.sleep(0)` into long loops.
- Memory is small (192 KB to 1 MB a module here); running out crashes the computer with "not enough memory". Read big files in pieces, and do not build huge tables or strings.
- `/tmp` holds 64 KB, may or may not be emptied at a restart (the server's settings decide: keep nothing there that matters, and do not count on it being empty), and is shared: computer_shell keeps its script and the command's output there while the command runs, beside whatever you put there. Every file costs 512 bytes besides its content. computer_shell refuses when too little is free, and says so when output was cut or the end of a command could not be recorded because `/tmp` ran full. `df` shows what is free; `rm` what is no longer needed (`/tmp/alu-*` are leftovers of computer_shell). Send big output to a file on the disk (`find / > /home/all.txt`) and read it with computer_edit.
- Disks: 1, 2 or 4 MB for the three tiers of hard drive, 512 KB for a floppy; `df` shows what is free. A file system takes at most 16 open files at a time.
- Screens are 50x16, 80x25 or 160x50 characters, the smaller of what the screen and the graphics card can do. A long line wraps; what scrolls off the top is gone, so send long output to a file.
- Lua is 5.2 unless the CPU was switched.
- One file through the keyboard: at most 65,536 bytes when dropped, 262,144 bytes when typed (in parts of up to 900 lines; the computer takes a while to read each).

# Disks and paths
- OpenOS mounts the disk it booted from at `/`, every disk also under `/mnt/<first three characters of its address>`, and the temporary file system at `/tmp`. `df` and `mount` on the computer show it; `label` names a disk.
- The disk of a loot floppy is read-only: nothing can be written to it, and `cd` to a writable disk (`/mnt/…`, `/tmp`) before creating files.
- `computer_edit` view reads `/…`, `/tmp/…` and `/mnt/<address>/…`. What exists only inside the running system (`/dev`, a mount made by hand, a link) it cannot read: use `cat` in computer_shell for those.

# Installing OpenOS
1. Put the OpenOS floppy into a disk drive next to the case (a tier 3 case has a floppy slot of its own) and an empty hard drive into the case; switch the computer on. It boots from the floppy to a shell prompt.
2. `install` asks questions, so it is not a job for computer_shell: type it with `computer_screen { at, text: "install", keys: ["enter"] }`.
3. It lists what can be installed and where, when there is a choice (`Please enter a number between 1 and N`): answer with the number and `enter`. Then a question ending in `[Y/n]` (`Install OpenOS? [Y/n]`): answer `y`, `enter`. Copying takes a while: look at the screen again until it says `Installation complete!`.
4. `Reboot now? [Y/n]`: `y`, `enter`. The floppy can come out afterwards; the computer boots from the hard drive.

# Writing and running a Lua program
- `computer_edit { at, command: "create", path: "/home/hello.lua", file_text: "print('hello')\n" }`, then `computer_shell { at, command: "lua /home/hello.lua" }`. From `/home`, `hello` alone runs it too (the shell looks for `<name>.lua` in the working directory).
- Arguments arrive in `...`; `return 1` or `os.exit(1)` sets the exit status; `io.stderr:write(…)` goes to stderr.
- A program that reads the keyboard or draws with the `term` or `gpu` library shows nothing in computer_shell's result and waits until the timeout: start it with computer_screen and watch the screen.
- Libraries are loaded with `require`: `component`, `computer`, `event`, `filesystem`, `shell`, `term`, `serialization`, `sides`, `colors`, `internet`, `robot` (on a robot).
- `lua` without a file is an interpreter with its own prompt (`lua>`): computer_shell refuses while it is on the screen. Leave it with `ctrl+d`.

# Talking to machines from a program
- Everything a program can use is a component with a name and an address: the computer's own parts, and blocks it reaches through cable. An Adapter (`OpenComputers:adapter`) placed against a machine, chest, tank or ME block makes that block a component. `components` in the shell lists names and addresses.
- `local component = require("component")`. `component.list("name")` iterates address, name; `component.proxy(address)` gives an object with the methods; `component.<name>` is the first one of that name (`component.isAvailable("name")` to ask first).
- Method names differ between mods and versions: read them from the machine, do not guess. `for k in pairs(component.methods(address)) do print(k) end`, and `component.doc(address, "method")` describes one.
- Common names here: `redstone` (Redstone I/O or card: `getInput(side)`, `setOutput(side, n)`), `transposer` and `inventory_controller` (move and read items between adjacent inventories), `tank_controller`, `me_controller` and `me_interface` (an AE2 network: items, craftables, requests), `gt_energyContainer` and other `gt_` names for GregTech blocks, `internet`. Sides are numbers 0–5, `require("sides")` names them.
- A program that runs for long must wait somewhere in its loop: `os.sleep(seconds)` or `event.pull(timeout, "name")`. `event.pull` returns the event name and its values (`"interrupted"` when someone presses ctrl+c); `event.listen` registers a handler.
- To keep state across restarts, write a table with `require("serialization").serialize(t)` to a file on the disk and read it back with `unserialize`.
- To start a program at boot, add its command as a line in `/home/.shrc`, or make it a service in `/etc/rc.d/<name>.lua` (functions `start` and `stop`) and enable it with `rc <name> enable`.
- For debugging, append lines to a log file on the disk and read it with computer_edit view: a program that draws on the screen hides its output from computer_shell.
- A robot's or drone's program is written the same way; a drone and a microcontroller have no disk, only an EEPROM (4 KB): write the file, put a blank EEPROM in the computer and `flash <file>`.

# Downloading
- `wget` needs an internet card in the computer; without one it says so on stderr and still reports status 0.
- `wget -f <url> <file>` replaces an existing file; without `-f` an existing file stops it. Give the file name: it cannot always guess one from the URL.
- Afterwards check that the file is there and what size it is (`ls -l`, or computer_edit view). The server's settings decide which addresses may be reached; private network ranges are refused.

# When it stops
- "Unrecoverable Error" on a blue screen means the computer crashed and is off. The text under it, and `Its last error` in computer_screen, say why: `too long without yielding` (a program ran without pausing: add `os.sleep(0)`), `not enough memory`, `no bootable medium found` (no disk with an operating system: install OpenOS or put the floppy in), `gui.Error.NoEnergy` or the like (no power), `gui.Error.NoCPU`, `gui.Error.NoRAM` (parts missing).
- Switch it on again as before. Files on disks stay, except what a program had written but not yet closed.
- A screen that stays blank on a running computer: no graphics card, or the screen is not connected to the case (a cable or direct contact is needed).
- A prompt that never comes back after a command: a program is still running. Look with computer_screen, interrupt with `ctrl+c`, and if that does nothing `ctrl+alt+c`; `shutdown` at a prompt switches the computer off and `reboot` restarts it. A computer that hears no key at all stops by itself after 5 seconds without yielding; one that keeps yielding and ignores the keyboard can only be switched off with the power button in the case's own screen, which no tool presses: tell your owner.
