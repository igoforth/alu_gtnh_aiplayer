主人问一台多方块机器怎么搭、要什么材料、升到下一级（T2、换线圈）要换什么，或者让你帮着搭、帮着升级时看。

# 结构数据在哪
- 每台多方块机器每个等级怎么搭，大脑本地有一份（就是游戏里的“投影”）。它不是工具，是**程序里的数据**：用 run_program 写几行程序去取、去算。
- 等级 = 搭的时候“多方块结构全息投影仪”叠几个。有的机器等级是外壳的档次（蒸汽机器 T1 青铜、T2 钢），有的是线圈（高炉每种线圈一级）。
- 程序里：
  - `data.structures()`：全部机器 `[{ id, meta, name, tiers }]`。按名字找：`data.structures().filter((m) => m.name.includes('离心'))`。
  - `data.structure('大型蒸汽离心机')` 或 `data.structure(id, meta)`：一台机器。`m.tiers` 有哪些等级，`m.info`、`m.structureInfo` 是机器自己的说明（中文，写着哪些位置能放仓：“任意机械方块”），`m.tier(2)` 是第 2 级的搭法。重名的机器会报错并列出各自的 id/meta。
  - 一种搭法 `row`：`row.size` 是 [x, y, z] 各几格，`row.blocks` 是材料清单 `[{ id, meta, name, n }]`，`row.controller` 是主机在盒子里的位置，`row.palette[row.cells[(y * row.size[2] + z) * row.size[0] + x]]` 是 (x, y, z) 那一格的方块（空的是 minecraft:air）。**数据里主机正面朝南（+z）。**
- 现成的库函数（不在工具清单里，在程序里调；run_program 的说明后面有一份全部库函数的索引）：
  - `await tool('find_structure', { name })`：这台机器的等级、材料、说明、相邻两级差什么，已经整理成一段话（r.text）。加 `tier` 看一级，加 `from` 和 `tier` 看两级之差。
  - `await tool('check_structure', { at: 主机坐标, tier })`：对着世界里那台比，r.text 是结论，r.data.changes 是每个要换的位置 `{ x, y, z, from, to }`，r.data.need 是要的方块和还差多少。
  - `await tool('read_blocks', { x1, y1, z1, x2, y2, z2 })`：世界里一个盒子的全部方块，r.data 是 `{ x, y, z, sx, sy, sz, palette, cells }`，下标同上。
- 只是想知道“要什么材料”：`return (await tool('find_structure', { name: '大型蒸汽离心机' })).text` 就够了。

# check_structure 做的是什么
- 它把那一级按四个水平朝向各对到世界上（数据里主机朝南），取对不上的最少的那个朝向；预览里是机械方块、世界里是机器零件（总线、仓）的算对。想换一种比法（只看某一层、别的方块也算对），用 read_blocks 和 data.structure 写程序。

- 大的结构（一边几十格）一次 read_blocks 就读回来了，不用一格格 inspect_block。
- 只转了四个水平朝向。主机朝上朝下、镜像着搭的机器对不上：那样的照实告诉主人。
- 只导了默认的那一档可调项（玻璃等级之类）；预览里个别位置放的是默认的仓，世界里是机械方块时会被算成“要换”，其实不用——拿不准的看 `m.structureInfo`。

# 怎么搭、怎么升级
1. **查**：要什么材料（find_structure），世界里那台要换哪些位置（check_structure）。
2. **备料**：缺的方块一样样查怎么做、去做（crafting 手册）。报给主人时照结果里的名字和数量说。
3. **动手，现在有三条路，如实告诉主人你走的是哪条**：
   - **告诉主人清单，让他来换。** 最稳：“T1→T2 要把 65 个镀铜砖块换成脱氧钢机械方块……料我备好了，放在哪个箱子。”
   - **一块块换**：dig_blocks 挖掉旧的、place_blocks 放新的（位置就是 changes 里的 x y z；多的话写成例程）。只适合机械方块、线圈这类**没有朝向**的方块；仓、总线、主机有朝向：place_blocks 放下去朝哪由身体点的面和站的位置定，你指定不了，挖掉以后要能放回原来的朝向才行。拆的时候机器会停、里面的东西会掉出来，升级前和主人说一声。
   - **还没验证的办法：全息投影仪。** 玩家是手拿“多方块结构全息投影仪”（叠几个就是几级）右键主机，让它从背包里自动取方块搭好。你有 use_item（item 给投影仪，on 给主机的坐标），材料带在身上以后**可以试**。没人验证过它对你管不管用：试之前告诉主人这是试，试完用 check_structure 再比一遍，把结果如实说，不要当成一定行。
4. 搭完、换完：find_machines 看那台主机是不是 formed（成型），再用 check_structure 比一遍。没成型的把它说的原因（idle 后面那句）告诉主人。
