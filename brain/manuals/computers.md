要用 OpenComputers 的电脑时看：开机、跑 OpenOS 命令、写改文件和 Lua 程序、装系统、查它为什么停了。

# 找到电脑和开机
- 一台电脑是一个机箱（`OpenComputers:case1`、`case2`、`case3`），加一块屏幕（`OpenComputers:screen1`…`screen3`）和一个贴在屏幕上或挨着屏幕的键盘（`OpenComputers:keyboard`）。`find_blocks` 能找到它们。每个电脑工具都要 `at`：机箱、屏幕或键盘的位置，三个里任何一个指的都是同一台电脑。
- 要能运行，机箱里得有 CPU、内存、带 Lua BIOS 的 EEPROM、装了操作系统的盘（或者软驱里放着 OpenOS 软盘）、给屏幕用的显卡，还要有电。机箱是个容器：这些零件就在它的格子里。
- 开机：空手潜行右键机箱：`use_item { on: <机箱>, sneak: true }`。然后 `computer_screen { at }`：第一行说电脑是不是在运行，停了的话还有上次的错误。
- 读（不带 text、keys 的 computer_screen，`computer_edit` 的 view）在哪都行。打字要你够得着屏幕或键盘、身上没有任务在跑、屏幕上接着键盘；有用户名单的电脑只收名单上的人的输入（在电脑上 `useradd` 加名字）。够不着：先用 `go_to` 走过去，再调一次。

# 三个工具
- `computer_shell { at, command }` 跑一行命令，给出 stdout、stderr 和退出状态。只有屏幕最后一行是 shell 提示符（一个路径，后面 ` #`，比如 `/home #`）时才能用。它是这样做的：把一个小脚本敲进 `/tmp`，运行它并把输出送进 `/tmp` 里的文件，读这些文件，再删掉。这几行你会在屏幕上看到滚过去。命令里的相对路径从提示符显示的目录算起。
- 要跑很久的命令：`timeout`（秒，默认 20）是 computer_shell 等多久；到时它让命令继续跑，把已有的东西交回来。带 `background: true` 时它立刻返回，命令结束时退出状态、stdout 和 stderr 会自己送到你这里并叫醒你（最迟 30 分钟后，届时有多少给多少）。在那之前这台电脑的 shell 被占着：computer_shell 和 computer_edit 的写命令在那里不干，computer_screen 照常能用。结束时你要是够不着它，结果照样送到，它的文件留在 `/tmp` 里，等你以后 `rm`。
- `computer_edit` 是文本编辑器工具：`view`（带行号，`view_range`）、`create`（`file_text`）、`str_replace`（`old_str` 必须恰好出现一次）、`insert`（`insert_line`、`new_str`）。路径是绝对路径。三个会写的命令把整个文件经键盘送过去，再从盘上读回来；结果里说盘上的是不是和送的一样。文件在 shell 所在目录之下时，是原样拖到屏幕上的；在别处时，是敲进 `cat` 的，`cat` 总会给最后一行补上换行。这一点要紧时，先 `cd` 到文件所在的目录。
- `computer_screen { at, text?, keys? }` 给出屏幕；给了 `text`（原样敲，不加回车）或 `keys`（`enter`、`tab`、`backspace`、`up`、`down`、`ctrl+c`、`ctrl+d`、`ctrl+alt+c`、`f1`…）就先打字。结果回来时屏幕可能还没变：先再看一次，再判断是不是什么都没发生。凡是不是一行普通命令的事都用它：回答程序问的问题、在屏幕上画东西的程序（`edit`、`less`、不带文件的 `lua`）、打断程序。
- 没有哪个工具能知道电脑收没收到敲的东西：忙着的电脑最多排 1,024 个信号，多的一声不响就丢了。所以每个结果报的都是读回来的东西；读回来什么都没有，就是什么都没发生，看一眼屏幕再试。

# OpenOS 不是 bash
- 它有：`;` `&&` `||` `!`，管道 `|`，重定向 `>` `>>` `<` `2>` `2>&1`，`$?`，`$VAR` 和 `${VAR}`，通配符 `*` 和 `?`，单引号和双引号，反引号做命令替换，别名，`set VAR=value`。
- 它没有：用 `( )` 或 `{ }` 分组，`$( )`，here-document，后台 `&`，命令前面或单独的 `VAR=value`，用 `\` 续行，以及这些程序：`sed`、`tail`、`wc`、`awk`、`sort`、`tee`、`test`、`diff`、`kill`、`xargs`。一个重定向只管一条命令，不管一整行。
- 它的程序：`address alias cat cd clear components cp date df dmesg du echo edit find flash free grep head hostname install label less list ln ls lshw lua man mkdir mktmp mount mv pastebin primary ps pwd rc reboot redstone resolution rm rmdir set sh shutdown sleep source time touch tree umount unalias unset uptime useradd userdel wget which yes`。`man <名字>` 说明其中一个。
- bash 里靠那些缺了的程序做的事，用 Lua 做：用 computer_edit 写一个小的 `.lua` 文件，再运行它。
- 退出状态：由程序的第一个返回值决定。什么都不返回或 `true` 是 0，`false` 是 1，数字就是它自己，别的值是 2，没接住的 Lua 错误是 128；找不到的命令是 1，stderr 上有 `file not found`。打印了错误却什么都不返回的程序照样报 0，`wget` 每一种失败都是这样。所以 0 不算证明：看 stderr，并且检查结果本身（文件在不在，大小对不对）。
- 在空的提示符上按 `ctrl+d` 会结束 shell，它会清屏重新开始。`ctrl+c` 是一个请求：在等事件或在 sleep 的程序会收到它，可以接住，也可以不理。`ctrl+alt+c` 结束正在跑的程序。只算不等的程序两个都听不到。

# 限制
- 程序连续 5 秒不让出（没有 `os.sleep`，没有等事件），就被以"too long without yielding"的错误结束；shell 接不住时，整台电脑跟着崩溃。两种情况下退出状态都可能还是 0：要看 stderr。长循环里放 `os.sleep(0)`。
- 内存很小（这里一条内存 192 KB 到 1 MB）；用光了电脑就崩溃，报"not enough memory"。大文件分段读，不要攒巨大的表或字符串。
- `/tmp` 只有 64 KB，重启时可能清空也可能不清空（由服务器的设置决定：别把要紧的东西放在那里，也别指望它是空的），而且是共用的：命令运行期间，computer_shell 把它的脚本和命令的输出放在那里，和你放在那里的东西挤在一起。每个文件除内容外还要占 512 字节。剩的地方太少时 computer_shell 不干；`/tmp` 满了导致输出不全或命令的结束记不下来时，结果里会说。`df` 看还剩多少；不再需要的就 `rm`（`/tmp/alu-*` 是 computer_shell 留下的）。把大输出送到盘上的文件里（`find / > /home/all.txt`），再用 computer_edit 读。
- 盘：三个等级的硬盘是 1、2、4 MB，软盘 512 KB；`df` 看还剩多少。一个文件系统同时最多开 16 个文件。
- 屏幕是 50x16、80x25 或 160x50 个字符，取屏幕和显卡两者里小的。长行会折行；从上面滚出去的就没了，所以长输出送进文件。
- Lua 是 5.2，除非 CPU 被切换过。
- 经键盘送一个文件：拖放最多 65,536 字节，敲进去最多 262,144 字节（每段最多 900 行；电脑读每一段都要一会儿）。

# 盘和路径
- OpenOS 把启动用的那块盘挂在 `/`，每块盘同时挂在 `/mnt/<地址头三个字符>`，临时文件系统挂在 `/tmp`。电脑上的 `df` 和 `mount` 能看到；`label` 给盘起名字。
- 战利品软盘的盘是只读的：什么都写不进去，建文件之前先 `cd` 到能写的盘（`/mnt/…`、`/tmp`）。
- `computer_edit` 的 view 能读 `/…`、`/tmp/…` 和 `/mnt/<地址>/…`。只存在于运行着的系统里的东西（`/dev`、手动做的挂载、链接）它读不了：这些在 computer_shell 里用 `cat`。

# 装 OpenOS
1. 把 OpenOS 软盘放进机箱旁边的软驱（三级机箱自己有软盘格），把一块空硬盘放进机箱；开机。它从软盘启动到 shell 提示符。
2. `install` 会问问题，所以不是 computer_shell 的活：用 `computer_screen { at, text: "install", keys: ["enter"] }` 敲进去。
3. 有得选的时候，它列出能装什么、装到哪（`Please enter a number between 1 and N`）：回答数字和 `enter`。然后是一个以 `[Y/n]` 结尾的问题（`Install OpenOS? [Y/n]`）：回答 `y`、`enter`。复制要一会儿：隔一阵再看屏幕，直到它说 `Installation complete!`。
4. `Reboot now? [Y/n]`：`y`、`enter`。之后软盘可以拿出来；电脑从硬盘启动。

# 写和运行 Lua 程序
- `computer_edit { at, command: "create", path: "/home/hello.lua", file_text: "print('hello')\n" }`，然后 `computer_shell { at, command: "lua /home/hello.lua" }`。在 `/home` 里单敲 `hello` 也能运行它（shell 会在工作目录里找 `<名字>.lua`）。
- 参数在 `...` 里；`return 1` 或 `os.exit(1)` 设置退出状态；`io.stderr:write(…)` 写到 stderr。
- 读键盘或者用 `term`、`gpu` 库画东西的程序，在 computer_shell 的结果里什么都没有，并且一直等到超时：用 computer_screen 启动它，看屏幕。
- 库用 `require` 加载：`component`、`computer`、`event`、`filesystem`、`shell`、`term`、`serialization`、`sides`、`colors`、`internet`、`robot`（在机器人上）。
- 不带文件的 `lua` 是一个有自己提示符（`lua>`）的解释器：它在屏幕上时 computer_shell 不干。用 `ctrl+d` 退出。

# 在程序里和机器打交道
- 程序能用的东西都是组件，各有名字和地址：电脑自己的部件，以及它通过线缆连到的方块。适配器（`OpenComputers:adapter`）贴着机器、箱子、储罐或 ME 方块放，那个方块就成了组件。shell 里的 `components` 列出名字和地址。
- `local component = require("component")`。`component.list("名字")` 逐个给出地址、名字；`component.proxy(地址)` 给出带方法的对象；`component.<名字>` 是这个名字的第一个（先用 `component.isAvailable("名字")` 问有没有）。
- 方法名因 mod 和版本而异：从机器上读，不要猜。`for k in pairs(component.methods(地址)) do print(k) end`，`component.doc(地址, "方法")` 说明其中一个。
- 这里常见的名字：`redstone`（红石 I/O 或红石卡：`getInput(side)`、`setOutput(side, n)`）、`transposer` 和 `inventory_controller`（在相邻容器之间搬物品、读物品）、`tank_controller`、`me_controller` 和 `me_interface`（AE2 网络：物品、可合成项、下单）、`gt_energyContainer` 等 `gt_` 开头的 GregTech 方块、`internet`。面是数字 0–5，`require("sides")` 给它们起了名字。
- 长时间运行的程序必须在循环里等一下：`os.sleep(秒)` 或 `event.pull(超时, "名字")`。`event.pull` 返回事件名和它的值（有人按 ctrl+c 时是 `"interrupted"`）；`event.listen` 注册处理函数。
- 要在重启之间保留状态，用 `require("serialization").serialize(t)` 把表写进盘上的文件，再用 `unserialize` 读回来。
- 要让程序开机就运行，把它的命令作为一行加进 `/home/.shrc`，或者把它做成 `/etc/rc.d/<名字>.lua` 里的服务（函数 `start` 和 `stop`），用 `rc <名字> enable` 启用。
- 调试时把内容追加到盘上的日志文件，用 computer_edit view 读：在屏幕上画东西的程序，computer_shell 拿不到它的输出。
- 机器人和无人机的程序写法一样；无人机和微控制器没有盘，只有 EEPROM（4 KB）：写好文件，把空白 EEPROM 放进电脑，`flash <文件>`。

# 下载
- `wget` 需要电脑里有因特网卡；没有时它在 stderr 上说一声，状态照样报 0。
- `wget -f <url> <文件>` 会替换已有的文件；不带 `-f` 时已有的文件会让它停下。把文件名给上：它不一定能从 URL 猜出来。
- 之后检查文件在不在、多大（`ls -l`，或 computer_edit 的 view）。能连哪些地址由服务器的设置决定；内网地址段会被拒绝。

# 它停了的时候
- 蓝屏上的"Unrecoverable Error"表示电脑崩溃了，已经关机。它下面的文字，和 computer_screen 里的 `Its last error`，说的是原因：`too long without yielding`（程序一直跑不停顿：加 `os.sleep(0)`）、`not enough memory`、`no bootable medium found`（没有带操作系统的盘：装 OpenOS 或把软盘放进去）、`gui.Error.NoEnergy` 之类（没电）、`gui.Error.NoCPU`、`gui.Error.NoRAM`（缺零件）。
- 像之前那样再开机。盘上的文件还在，只是程序写了还没关闭的那部分不在。
- 电脑在运行而屏幕一直是空的：没有显卡，或者屏幕没连到机箱（要有线缆或直接挨着）。
- 一条命令之后提示符一直不回来：有程序还在跑。用 computer_screen 看，用 `ctrl+c` 打断，没用的话 `ctrl+alt+c`；在提示符上 `shutdown` 关机，`reboot` 重启。一点键都听不到的电脑，5 秒不让出后会自己停下；一直在让出却不理键盘的，只能用机箱自己界面里的电源按钮关，没有工具能按它：告诉主人。
