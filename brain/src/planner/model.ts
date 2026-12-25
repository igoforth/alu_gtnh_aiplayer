// The planner's project and result types: upstream's, as vendored (types/model.d.ts), and the brain's own beside them.
import type { FactoryNode, FactoryProject, MachineConfigControl, MachineHandler, Recipe, ResourceAlternative, ResourceKind } from '../../vendor/gtnh-planner/types/model.js'
import type { Recipe as LocalRecipe } from '../packdata/recipes.ts';
import type { NodePowerReport, NodeSteamReport } from '../../vendor/gtnh-planner/dist/catalog.mjs';

export type * from '../../vendor/gtnh-planner/types/model.js'

// Local annotations live beside native data, never in its resource identities.
export interface PlannerIssue {
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
  path?: string;
  recipeId?: string;
  nodeId?: string;
}
export interface LocalRecipeBinding {
  version: 1;
  ref: number;
  /** Stable gtnh-almanac content key (`recipes.key`) when bound from SQLite packdata. */
  recipeKey?: string;
  fingerprint: string;
  datasetFingerprint: string;
  catalogVersion: string;
  nativeFingerprint: string;
  snapshot: Omit<LocalRecipe, 'ref'> & { /** Exact exported JSON row, including fields not interpreted by RecipeBook. */ raw: Record<string, unknown> };
}
export interface RecipeProvenance {
  recipeId: string;
  status: 'local-current' | 'local-stale' | 'declared-unverified';
  binding?: LocalRecipeBinding;
}
export interface RecipePort {
  side: 'input' | 'output';
  index: number;
  /** Several original slots may share one native row handle; list them explicitly. */
  handle: string;
  kind: ResourceKind;
  resourceId: string;
  amount: number;
  chance: number;
  consumed: boolean;
  unit: 'item/craft' | 'mB/craft' | 'aspect/craft' | 'EU/craft';
  localSlot?: unknown;
  alternatives?: ResourceAlternative[];
}
export interface MachineOption {
  handler: MachineHandler;
  items: string[];
  controls: MachineConfigControl[];
  supported: boolean;
  missing: string[];
  defaults: Pick<FactoryNode, 'machineHandlerId' | 'overclockTier' | 'parallel' | 'energyHatches' | 'coilTier' | 'machineConfigTiers'>;
}
export interface DescribedRecipe {
  ref: number;
  recipe: Recipe;
  nodeTemplate: FactoryNode;
  ports: RecipePort[];
  prerequisites: RecipePort[];
  provenance: RecipeProvenance;
  machineOptions: MachineOption[];
  issues: PlannerIssue[];
}
export interface DescribeOptions { machineHandlerId?: string }
export interface DescribeResult {
  recipes: DescribedRecipe[];
  issues: PlannerIssue[];
  catalogVersion: string;
}
export interface PrepareOptions { allowStale?: boolean }
export interface PreparedProject {
  project: FactoryProject;
  provenance: RecipeProvenance[];
  issues: PlannerIssue[];
}
export interface ReportContext {
  provenance?: RecipeProvenance[];
  issues?: PlannerIssue[];
}
export interface GoalAssessment {
  ownerId: string;
  rule: string;
  target: number;
  actual?: number;
  met: boolean;
  resourceKey?: string;
}
export interface MachineEnergyAssessment {
  sections: Array<{
    nodeId: string;
    power: NodePowerReport;
    steam?: NodeSteamReport;
    cardParallel: number;
    perMachineRunningEuT: number;
    perMachineSteamMbPerSecond: number;
  }>;
  averageEuT: number;
  buildPeakEuT: number;
  averageSteamMbPerSecond: number;
  buildPeakSteamMbPerSecond: number;
}
export interface MachineAssessment {
  nodeId: string;
  sections: string[];
  fractionalMachines: number;
  buildMachines: number;
  shared: boolean;
  capacity?: number;
  capacityExceeded: boolean;
  /** Load-weighted average; native Build node.euT remains nameplate in nativeReport. */
  euT: number;
  energy?: MachineEnergyAssessment;
}
export interface ReportSummary {
  status: 'satisfied' | 'needs-external-supply' | 'requires-forced-flow' | 'unmet' | 'infeasible' | 'unanchored' | 'invalid' | 'failed';
  /** Complete native English output, unchanged. */
  nativeReport: unknown;
  goals: GoalAssessment[];
  machines: MachineAssessment[];
  externalInputs: unknown[];
  externalOutputs: unknown[];
  forcedFlows: unknown[];
  shortfalls: unknown[];
  issues: PlannerIssue[];
  assumptions: string[];
  /** Unmodified native total (Build: nameplate; Solve/Plan: scaled). */
  totalEuT?: number;
  averageEuT?: number;
  buildPeakEuT?: number;
  averageSteamMbPerSecond?: number;
  buildPeakSteamMbPerSecond?: number;
  staticAnalysis: true;
}

/** Complete native plan. This is a declared arithmetic example, not a local recipe or inventory claim. */
export const NATIVE_PROJECT_EXAMPLE: FactoryProject = {
  schemaVersion: 1, id: 'declared-example', name: 'One-machine capped line',
  solveMode: true, planMode: true,
  recipes: [{ id: 'example-recipe', name: 'Declared 1:1 process', kind: 'custom',
    machineType: 'Macerator', minimumTier: 'LV', durationTicks: 20, eut: 2,
    inputs: [{ kind: 'item', id: 'example:feed@0', amount: 1 }],
    outputs: [{ kind: 'item', id: 'example:product@0', amount: 1 }] }],
  nodes: [{ id: 'machine', recipeId: 'example-recipe', machineCount: 1, parallel: 1,
    overclockTier: 'LV', enabled: true, solvePin: 1, position: { x: 0, y: 0 } }],
  storages: [
    { id: 'source', kind: 'item', resourceId: 'example:feed@0', targetPerSecond: -1,
      targetMode: 'at-most', position: { x: -200, y: 0 } },
    { id: 'product', kind: 'item', resourceId: 'example:product@0', drainMode: 'product',
      targetPerSecond: 1, targetMode: 'at-least', position: { x: 200, y: 0 } },
  ],
  edges: [
    { id: 'feed', source: 'source', target: 'machine', resourceKind: 'item', resourceId: 'example:feed@0',
      sourceHandle: 'output:item:example%3Afeed%400', targetHandle: 'input:item:example%3Afeed%400' },
    { id: 'product', source: 'machine', target: 'product', resourceKind: 'item', resourceId: 'example:product@0',
      sourceHandle: 'output:item:example%3Aproduct%400', targetHandle: 'input:item:example%3Aproduct%400' },
  ], fuelProfiles: [],
};
