import { GENERATED_ENTITIES } from "./clash-entities";
import { UpgradeType } from "./types";

export interface EntityInfo {
  name: string;
  category: UpgradeType;
}

// Export `data` id → name + category. The bulk comes from game data via
// `pnpm entities:sync` (lib/clash-entities.ts); overrides win for anything the
// dump gets wrong or doesn't have yet. Unknown ids fall back to resolveEntity().
export const ENTITY_OVERRIDES: Record<number, EntityInfo> = {};

export const CLASH_ENTITIES: Record<number, EntityInfo> = {
  ...GENERATED_ENTITIES,
  ...ENTITY_OVERRIDES,
};

/**
 * Resolves entity name and category from numeric ID or fallback heuristics.
 */
export function resolveEntity(
  dataId: number,
  fallbackName?: string,
  sectionHint?: string
): EntityInfo {
  if (CLASH_ENTITIES[dataId]) {
    return CLASH_ENTITIES[dataId];
  }

  const isBuilderBase = sectionHint?.endsWith("2");

  if (sectionHint === "heroes" || sectionHint === "heroes2") {
    return {
      name: fallbackName || `Hero (#${dataId})`,
      category: isBuilderBase ? "BUILDER_BASE" : "BUILDER",
    };
  }

  if (sectionHint === "pets") {
    return {
      name: fallbackName || `Pet (#${dataId})`,
      category: "PET_HOUSE",
    };
  }

  if (sectionHint === "spells" || sectionHint === "units" || sectionHint === "siege_machines") {
    return {
      name: fallbackName || `Research (#${dataId})`,
      category: "LABORATORY",
    };
  }

  if (sectionHint === "units2") {
    return {
      name: fallbackName || `Star Lab Research (#${dataId})`,
      category: "BUILDER_BASE",
    };
  }

  return {
    name: fallbackName || `Structure (#${dataId})`,
    category: isBuilderBase ? "BUILDER_BASE" : "BUILDER",
  };
}
