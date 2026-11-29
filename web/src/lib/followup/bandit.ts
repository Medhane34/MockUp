// web/src/lib/followup/bandit.ts
import type { FollowUpStrategy } from "./types";
import type { FollowUpCapabilities } from "./tier";

export interface StrategyPerformance {
  strategy: FollowUpStrategy;
  impressions: number;
  replies: number;
  conversions: number;
  score: number;
}

// ─── NICHE-SPECIFIC HEURISTIC PRIORS (COLD-START RESILIENCE) ───────────────
const NICHE_PRIORS: Record<string, Record<FollowUpStrategy, number>> = {
  ecommerce: {
    INVENTORY_URGENCY: 1.4,
    SOCIAL_PROOF: 1.2,
    VALUE_ADD: 1.0,
    OBJECTION_RESOLVER: 1.1,
    GENTLE_BREAKUP: 0.9,
  },
  services: {
    VALUE_ADD: 1.4,
    OBJECTION_RESOLVER: 1.3,
    SOCIAL_PROOF: 1.1,
    INVENTORY_URGENCY: 0.8,
    GENTLE_BREAKUP: 0.9,
  },
  travel: {
    VALUE_ADD: 1.3,
    INVENTORY_URGENCY: 1.3,
    SOCIAL_PROOF: 1.2,
    OBJECTION_RESOLVER: 1.0,
    GENTLE_BREAKUP: 0.9,
  },
};

/**
 * ─── CONTEXTUAL MULTI-ARMED BANDIT (EPSILON-GREEDY) ───────────────────────
 * Selects strategies by balancing 80% Exploitation (highest converting)
 * with 20% Exploration (learning alternative paths).
 */
export async function selectAdaptiveStrategy(
  redis: any,
  tenantId: string,
  niche: string = "ecommerce",
  candidateStrategies: FollowUpStrategy[],
  epsilon: number = 0.2
): Promise<{ strategy: FollowUpStrategy; mode: "exploit" | "explore" }> {
  if (!candidateStrategies || candidateStrategies.length === 0) {
    return { strategy: "VALUE_ADD", mode: "exploit" };
  }

  // 1. Exploration phase (20% random exploration across candidate arms)
  const isExploring = Math.random() < epsilon;
  if (isExploring && candidateStrategies.length > 1) {
    const randomIndex = Math.floor(Math.random() * candidateStrategies.length);
    const chosen = candidateStrategies[randomIndex];
    console.log(`[Adaptive Bandit][${niche}] Exploring alternative strategy: ${chosen}`);
    return { strategy: chosen, mode: "explore" };
  }

  // 2. Exploitation phase (80% best-performing arm with niche prior weights)
  const nichePrior = NICHE_PRIORS[niche] || NICHE_PRIORS.ecommerce;
  let bestStrategy = candidateStrategies[0];
  let highestScore = -Infinity;

  for (const strategy of candidateStrategies) {
    try {
      const impKey = `fup:bandit:${tenantId}:${niche}:${strategy}:imp`;
      const repKey = `fup:bandit:${tenantId}:${niche}:${strategy}:rep`;
      const convKey = `fup:bandit:${tenantId}:${niche}:${strategy}:conv`;

      const [rawImp, rawRep, rawConv] = await Promise.all([
        redis.get(impKey).catch(() => 0),
        redis.get(repKey).catch(() => 0),
        redis.get(convKey).catch(() => 0),
      ]);

      const impressions = Number(rawImp) || 0;
      const replies = Number(rawRep) || 0;
      const conversions = Number(rawConv) || 0;

      // Empirical conversion formula: (Replies * 1 + Conversions * 3 + 1) / (Impressions + 2)
      // Laplace smoothing prevents zero division on cold start
      const empiricalRate = (replies * 1 + conversions * 3 + 1) / (impressions + 2);
      const priorMultiplier = nichePrior[strategy] || 1.0;
      const finalScore = empiricalRate * priorMultiplier;

      if (finalScore > highestScore) {
        highestScore = finalScore;
        bestStrategy = strategy;
      }
    } catch (e) {
      // Fallback to prior
      const fallbackScore = nichePrior[strategy] || 1.0;
      if (fallbackScore > highestScore) {
        highestScore = fallbackScore;
        bestStrategy = strategy;
      }
    }
  }

  console.log(
    `[Adaptive Bandit][${niche}] Exploiting top-performing strategy: ${bestStrategy} (Score: ${highestScore.toFixed(3)})`
  );
  return { strategy: bestStrategy, mode: "exploit" };
}

/**
 * Records impression telemetry when an adaptive strategy is dispatched.
 */
export async function recordBanditImpression(
  redis: any,
  tenantId: string,
  niche: string,
  strategy: FollowUpStrategy
): Promise<void> {
  const impKey = `fup:bandit:${tenantId}:${niche}:${strategy}:imp`;
  await redis.incr(impKey).catch(() => {});
}

/**
 * ─── CLOSED-LOOP FEEDBACK RECEIVER ────────────────────────────────────────
 * Invoked when an inbound reply or transaction conversion occurs.
 */
export async function recordBanditFeedback(
  redis: any,
  tenantId: string,
  niche: string,
  strategy: string,
  outcome: "reply" | "conversion"
): Promise<void> {
  const metricKey =
    outcome === "conversion"
      ? `fup:bandit:${tenantId}:${niche}:${strategy}:conv`
      : `fup:bandit:${tenantId}:${niche}:${strategy}:rep`;

  await redis.incr(metricKey).catch(() => {});
  console.log(`[Adaptive Bandit Feedback] Recorded ${outcome} for strategy "${strategy}" in niche "${niche}"`);
}
