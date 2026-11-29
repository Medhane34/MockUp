// web/src/lib/followup/escalation.ts
import type { TenantConfig } from "@/types/tenant";
import { updateBuyerProfile } from "@/lib/sanity/buyer";
import { sendFormattedMessage } from "@/lib/telegram/format";

export interface EscalationCheckResult {
  shouldEscalate: boolean;
  reason?: string;
}

/**
 * ─── HUMAN-IN-THE-LOOP (HITL) ESCALATION EVALUATOR ────────────────────────
 * For Premium tenants: Evaluates whether an unreplied high-score lead should
 * be handed off to a human sales rep instead of receiving an automated bot touch.
 */
export async function evaluateHumanEscalation(
  tenant: TenantConfig,
  buyer: {
    telegramId: string;
    firstName?: string;
    username?: string;
    leadScore?: number;
    coreNeed?: string;
    budgetRange?: string;
    followUpTouchCount?: number;
  },
  touchNumber: number,
  tenantClient?: any
): Promise<EscalationCheckResult> {
  const score = buyer.leadScore ?? 0;
  const isHighValueLead = score >= 85;

  // Escalation condition: High value lead reaching touch 2 or 3 with silence
  if (isHighValueLead && touchNumber >= 2) {
    const reason = `High-intent buyer (${score} pts) unreplied after Touch ${touchNumber}. Handing off to human sales representative.`;

    console.log(
      `[HITL Escalator][${tenant.companyName}] 🚨 Escalating buyer ${buyer.telegramId} to human sales: "${reason}"`
    );

    if (tenantClient) {
      await updateBuyerProfile(buyer.telegramId, tenantClient, {
        needsHumanEscalation: true,
        escalationReason: reason,
        followUpStatus: "paused",
      }).catch((e: any) =>
        console.warn(`[HITL Escalator] Failed to flag buyer in Sanity: ${e.message}`)
      );
    }

    return { shouldEscalate: true, reason };
  }

  return { shouldEscalate: false };
}
