照图纸（Schematica 的 .schematic 文件）盖建筑之前看。

# 准备
- 图纸存在服务器上：list_designs（kind 给 "blueprints"）列出它们，名字就是文件名去掉 .schematic。没有的那张由主人上传。自己画图纸见 design 手册。
- 图纸不旋转、不镜像。x y z 是图纸最小角落（x、y、z 都最小）放在世界的哪里，和 Schematica 里显示的原点一致。放在哪由主人说了算。

# 现场和图纸对比
- 库函数 check_blueprint（参数和 build_blueprint 一样）什么都不动，告诉你：已经对上多少、要放哪些材料（各要多少、你身上有多少）、哪些得由人来放、有什么挡着、按你给的 clear 会挖掉什么。用 run_program 调：`return (await tool("check_blueprint", { name: "cabin", x: 30, y: 65, z: 30, clear: ["natural"] })).text`。
- 结果开头写着 INCOMPLETE 的，有格子所在的区块没加载，数字不完整：到工地再查一次。

# clear：图纸占位的清障
- 不给 clear，占位上的原方块留着，被挡住的位置跳过。dig（挖路走过去）与 clear 分开。
- "natural"：泥土、草方块、沙子、沙砾、雪、树叶这类天然地形。"plants"：花、灌木、树叶、作物这些长出来的东西。
- 除此之外的方块（原木、石头、旧建材……）按 id 给；挖掉就没了。check_blueprint 写着一份 clear 清单会挖掉什么。
- clear 不挖带数据的方块（箱子、机器）、液体、基岩。要把挡路的挪开：dig_blocks 点名挖（里面的东西会掉出来），或者用手推车整个搬（containers 手册）。

# 它放什么、不放什么
- build_blueprint 放普通建筑方块，也放朝向由放法决定的方块（楼梯、原木、上下半台阶、火把、梯子）：身体照图纸里那一格的 meta，自己找站位和点的面让它朝对。材料表里这种方块写着 placed with [物品]：要取、要数的是那种物品（朝南的楼梯就是普通的楼梯物品）。
- 带内容或设置的方块（箱子、抽屉、机器、管道）、门和告示牌这类由专门物品放的、身体预料不到放法的，不会放：结果里算在 byHand（得由人放，why 写着为什么）。
- 朝向的方块也可能这一格放不出来（要点的邻格还空着、找不到那样朝向的站位），结果的 skipped 里写着原因。周围盖好了再跑一遍就能放上。
- 材料先从背包拿，再去 supply 给的容器取（箱子、抽屉都行）。材料不齐时，能放的都放完，任务以 no_material 结束；missing 列出每种还缺多少。
- dropoff 收清掉的东西；建筑材料留在身上。

# 施工站位
- dig / climb / maxDrop 和地形施工工具相同（terrain 手册），补料、卸货和收尾走路时也一样；clear 指定的清障仍照做。

# 大图纸
- build_blueprint 的一次任务最多覆盖 64×64 列：这是身体一次任务的上限，不是图纸的上限。更大的图纸，x1,x2 和 z1,z2 圈出一块不超过 64×64 的，y1,y2 圈出哪几层，用世界坐标，成对给；几块可以排队（queue: true），也可以由例程来跑。
- 任务先从上往下挖掉允许挖的挡路方块，再像玩家那样放：站在哪儿，就把够得着、旁边有方块可点的都放了，先放低的，然后走到能够着剩下的里面最近最低的那些的地方。站在地上能砌四五格高的墙；更高的要有地方站（现有的楼板、梯子、楼梯，或者带填充方块给 climb:true）。它可能把你围在屋里：最后位置看任务结果。
- 用同样的参数再执行会接着做：已经对的格子不动。

# 看懂结果
- 任务结束时（成功或失败），结果里的 now 是此刻世界和图纸的对比：done 已经对上、toPlace 还空着你能放、byHand 得由人放、blocked 被别的方块占着、extra 图纸上是空的位置却有方块。后面列着还要放的材料、得由人放的、还挡着的各是什么。
- toPlace 是 0 才算盖完；byHand 和 blocked 是留给人的。
- 结果里有 needsClimbingBlocks：找到了需要垫脚的路线而身上没有填料。带上泥土或圆石并给 climb:true，或者站在已有的东西上。
- skipped 里的 unreachable 是找不到路站到够得着的地方的格子；not tried: no way was found to any of the 72 nearest and lowest cells before these 是连着 3 次寻路都找不到路之后、剩下没去试的格子。换个地方站（go_to 到屋顶或那些格子旁边），或者带填充方块给 climb:true，下一次跑就够得着。
- 垫脚、collectionSweeps 和在 dropoff 卸货，见 terrain 手册的“看懂结果”；以前的任务留下的垫脚不动，除非它正好占着图纸要用的格子。

# 图纸里有什么
- 库函数 read_blueprint 给出一张图纸的材料表（每种方块多少个、哪些得由人放）和每一格是什么，不用知道它放在哪：run_program 里 `return (await tool("read_blueprint", { name: "cabin" })).text`。加 draft: true 读你自己的草稿。
- 在程序里，r.data 的说明见 programs 手册的 read_blueprint；格子超过 262144 个的图纸用 from、to（图纸里面的两个角，从 0 数）一块块读。
- 想看它长什么样：view_draft 加 blueprint: true（字符画，加 picture 画成图；pictures 手册）。
- 材料表里同一个 id、不同 meta 的方块（chisel:nucrete/7、/3、/11）多半是凿子同一组的花纹：一种能凿成另一种。find_recipes 查那个方块会说它在哪一组，见 crafting 手册的“凿子的花纹”。

# 示例程序

## 例子：算一张图纸的材料，对一遍身上和仓库
```js
const name = "cabin"                                // 图纸名（list_designs 里的）
const bp = (await tool("read_blueprint", { name })).data
const mine = (await tool("get_status")).data.inventory
const lines = []
for (let i = 0; i < bp.materials.length; i += 24) {  // find_in_containers 一次最多查 24 样
  const part = bp.materials.slice(i, i + 24)
  const items = part.map((m) => m.item ?? { id: m.id, meta: m.meta })   // 放它用的物品和方块不同名时在 m.item 里
  const stock = (await tool("find_in_containers", { items })).data.items
  part.forEach((m, n) => {
    if (m.byHand) return lines.push(`${m.count}× ${m.name}：得主人自己放（${m.byHand}）`)
    const carried = mine.filter((it) => it.id === items[n].id && (it.meta ?? 0) === (items[n].meta ?? 0)).reduce((sum, it) => sum + it.count, 0)
    const short = Math.max(0, m.count - carried - stock[n].total)
    lines.push(`${m.count}× ${m.name}：身上 ${carried}，仓库 ${stock[n].total}，${short > 0 ? "还差 " + short : "够了"}`)
  })
}
return lines.join("\n")
```

## 例子：不知道原点时，拿图纸和现场比，找它放在哪
图纸不旋转、不镜像，所以只要找“最低角在哪”。知道大概在哪（主人站的地方、他指的方块）就行：
```js
const name = "cabin"
const near = { x: 30, y: 66, z: 30 }                // 大概在哪
const bp = (await tool("read_blueprint", { name })).data
if (!bp.cells) return "图纸太大，一次读不完格子：用 from、to 取它的一角来比"
// 图纸里有方块的格子，匀着取一批当样本
const filled = []
for (let y = 0; y < bp.sy; y++) for (let z = 0; z < bp.sz; z++) for (let x = 0; x < bp.sx; x++) {
  const p = bp.palette[bp.cells[(y * bp.sz + z) * bp.sx + x]]
  if (p.id !== "minecraft:air") filled.push({ x, y, z, key: p.id + "/" + p.meta })
}
const step = Math.max(1, Math.floor(filled.length / 150))
const sample = filled.filter((_, i) => i % step === 0)
// 现场：以 near 为中心读一个盒子（每边最多 64）
const r = 31
const w = (await tool("read_blocks", { x1: near.x - r, y1: Math.max(0, near.y - r), z1: near.z - r, x2: near.x + r, y2: Math.min(255, near.y + r), z2: near.z + r })).data
const keys = w.palette.map((p) => p.id + "/" + p.meta)
// 图纸的最低角放在盒子里的每一个位置都试一遍，数样本对上几格
let best = { hits: -1 }
for (let oy = 0; oy + bp.sy <= w.sy; oy++) for (let oz = 0; oz + bp.sz <= w.sz; oz++) for (let ox = 0; ox + bp.sx <= w.sx; ox++) {
  let hits = 0
  for (const c of sample) if (keys[w.cells[((oy + c.y) * w.sz + oz + c.z) * w.sx + ox + c.x]] === c.key) hits++
  if (hits > best.hits) best = { hits, x: w.x + ox, y: w.y + oy, z: w.z + oz }
}
return `对得最上的位置：最低角在 (${best.x}, ${best.y}, ${best.z})，样本 ${sample.length} 格里对上 ${best.hits} 格`
```
对上的格数明显少于样本数，说明那里只盖了一部分、或者根本不是这张图纸：这时得到的位置只是个猜测。拿到原点以后，check_blueprint 能把整张图纸和现场再对一遍。
