// web/src/lib/followup/strategy.ts
import type { FollowUpStrategy } from "./types";
import type { FollowUpCapabilities } from "./tier";

export interface StrategyContext {
  leadScore?: number;
  coreNeed?: string;
  budgetRange?: string;
  qualificationNotes?: string;
  interests?: string[];
  touchNumber: number;
}

/**
 * ─── INTELLIGENT STRATEGY SELECTOR ────────────────────────────────────────
 * Evaluates buyer signals and available tenant strategies to pick the
 * highest-probability follow-up strategy for this specific touchpoint.
 */
export function selectFollowUpStrategy(
  context: StrategyContext,
  capabilities: FollowUpCapabilities
): FollowUpStrategy {
  const { touchNumber, budgetRange, leadScore = 50 } = context;
  const available = capabilities.availableStrategies;

  // Final touch is always a gentle break-up to prevent communication fatigue
  if (touchNumber >= capabilities.maxTouches) {
    return available.includes("GENTLE_BREAKUP") ? "GENTLE_BREAKUP" : "VALUE_ADD";
  }

  // Touch 1: Value-Add or Objection Resolver
  if (touchNumber === 1) {
    return available.includes("VALUE_ADD") ? "VALUE_ADD" : "INVENTORY_URGENCY";
  }

  // Touch 2: Contextual Decision
  if (touchNumber === 2) {
    // If budget concerns or price limits were detected, resolve objection
    if (budgetRange && available.includes("OBJECTION_RESOLVER")) {
      return "OBJECTION_RESOLVER";
    }

    // High lead score -> Urgency / Stock availability
    if (leadScore >= 75 && available.includes("INVENTORY_URGENCY")) {
      return "INVENTORY_URGENCY";
    }

    // Default to Inventory Urgency or Social Proof
    if (available.includes("INVENTORY_URGENCY")) return "INVENTORY_URGENCY";
    if (available.includes("SOCIAL_PROOF")) return "SOCIAL_PROOF";
  }

  // Touch 3 (for Medium / Premium):
  if (touchNumber === 3) {
    if (available.includes("SOCIAL_PROOF")) return "SOCIAL_PROOF";
    if (available.includes("GENTLE_BREAKUP")) return "GENTLE_BREAKUP";
  }

  return "VALUE_ADD";
}
