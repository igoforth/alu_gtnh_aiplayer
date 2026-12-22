// Made-up multiblock structure data (in the shape of structures.jsonl): a small machine with two tiers, one with many
// tiers, and two that share a name.
// Coordinates and amounts were counted by hand, and the tests' expectations follow the drawings here.

import fs from 'node:fs'
import path from 'node:path'

const M = 'gregtech:gt.blockmachines'
export const S = {
  centrifuge: { id: M, meta: 31080 },
  furnace: { id: M, meta: 1000 },
  copper: { id: 'gregtech:gt.blockcasings', meta: 10, name: '镀铜砖块' },
  bronzeGear: { id: 'gregtech:gt.blockcasings2', meta: 2, name: '青铜齿轮箱机械方块' },
  steel: { id: 'gregtech:gt.blockcasings2', meta: 0, name: '脱氧钢机械方块' },
  steelGear: { id: 'gregtech:gt.blockcasings2', meta: 3, name: '钢齿轮箱机械方块' },
  heatproof: { id: 'gregtech:gt.blockcasings', meta: 11, name: '隔热机械方块' },
  coil: (n: number) => ({ id: 'gregtech:gt.blockcasings5', meta: n, name: `${['白铜', '坎塔尔', '镍铬', '钨钢', '高速钢', '硅岩'][n]}线圈方块` }),
}

/**
 * The small centrifuge: 3×2×3, with the controller in the middle of the front of the bottom layer (facing south). The
 * two layers seen from above (north at the top):
 *   bottom y=0      top y=1
 *   C C C           C C C
 *   C G C           C . C        C casing (15)  G gearbox (1)  M controller  . empty
 *   C M C           C C C
 * T1 is bronze plated bricks + bronze gearbox, T2 solid steel machine casing + steel gearbox.
 */
const centrifuge = (tier: number, casing: { id: string; meta: number; name: string }, gear: { id: string; meta: number; name: string }, first: boolean) => ({
  ...S.centrifuge,
  name: '大型蒸汽离心机',
  tiers: [tier],
  maxTier: 2,
  size: [3, 2, 3],
  controller: [1, 0, 2],
  facing: 'south',
  blocks: [{ ...casing, n: 15 }, { ...gear, n: 1 }, { ...S.centrifuge, name: '大型蒸汽离心机', n: 1 }],
  palette: [{ id: 'minecraft:air', meta: 0 }, casing, gear, { ...S.centrifuge, name: '大型蒸汽离心机' }],
  runs: [1, 4, 2, 1, 1, 2, 3, 1, 1, 5, 0, 1, 1, 4],
  ...(first
    ? {
        info: ['机器类型: 离心机', '并行：8', '-----------------------------------------', '按住 [LSHIFT] 以显示结构指导'],
        structureInfo: ['大小: 3x3x2 (LxWxH)', '结构:', '控制器: 底层，正面中央', '1+ 蒸汽输入总线: 任意机械方块', '投影仪堆叠数量确定结构等级', '------------------------------', '使用多方块机器全息投影仪来查看或建造整体结构！'],
      }
    : {}),
})

/**
 * The blast furnace: one block wide, three high: controller, coil, heat proof machine casing. One tier for each of
 * six kinds of coil.
 */
const furnace = (tier: number) => ({
  ...S.furnace,
  name: '工业高炉',
  tiers: [tier],
  maxTier: 6,
  size: [1, 3, 1],
  controller: [0, 0, 0],
  facing: 'south',
  blocks: [{ ...S.furnace, name: '工业高炉', n: 1 }, { ...S.coil(tier - 1), n: 1 }, { ...S.heatproof, n: 1 }],
  palette: [{ id: 'minecraft:air', meta: 0 }, { ...S.furnace, name: '工业高炉' }, S.coil(tier - 1), S.heatproof],
  runs: [1, 1, 2, 1, 3, 1],
  ...(tier === 1 ? { info: ['机器类型: 高炉'], structureInfo: ['线圈决定炉温'] } : {}),
})

const lonely = (meta: number) => ({ id: M, meta, name: '工业离心机', tiers: [1], maxTier: 1, size: [1, 1, 1], controller: [0, 0, 0], facing: 'south', blocks: [{ id: M, meta, name: '工业离心机', n: 1 }], palette: [{ id: 'minecraft:air', meta: 0 }, { id: M, meta, name: '工业离心机' }], runs: [1, 1] })

export const STRUCTURE_ROWS: unknown[] = [centrifuge(1, S.copper, S.bronzeGear, true), centrifuge(2, S.steel, S.steelGear, false), ...[1, 2, 3, 4, 5, 6].map(furnace), lonely(790), lonely(31027)]

export function writeStructureFixture(dir: string, extraLines: string[] = []): void {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'structures.jsonl'), `${[...STRUCTURE_ROWS.map((r) => JSON.stringify(r)), ...extraLines].join('\n')}\n`)
}
