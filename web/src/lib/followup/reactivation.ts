// web/src/lib/followup/reactivation.ts
import type { TenantConfig } from "@/types/tenant";
import { updateBuyerProfile } from "@/lib/sanity/buyer";
import { sendFormattedMessage } from "@/lib/telegram/format";
import type { FollowUpMessagePayload } from "./types";

export interface ReactivationEligibilityResult {
  eligible: boolean;
  reason?: string;
}

/**
 * ─── DORMANT STOCK REACTIVATION ENGINE ────────────────────────────────────
 * Systems Thinking Stock Recovery: Periodically nurtures inactive leads
 * when new inventory arrives or budget cycles reset (e.g. after 30 days).
 */
export function checkDormantReactivationEligibility(buyer: {
  followUpStatus?: string;
  lastFollowUpSentAt?: string;
  dormantReactivationCount?: number;
}): ReactivationEligibilityResult {
  if (buyer.followUpStatus !== "exhausted") {
    return { eligible: false, reason: "Buyer is not in Dormant (Exhausted) stock" };
  }

  const reactivationCount = buyer.dormantReactivationCount ?? 0;
  if (reactivationCount >= 2) {
    return { eligible: false, reason: "Max dormant reactivations reached (2)" };
  }

  if (buyer.lastFollowUpSentAt) {
    const elapsedDays =
      (Date.now() - new Date(buyer.lastFollowUpSentAt).getTime()) / (1000 * 60 * 60 * 24);
    if (elapsedDays < 30) {
      return { eligible: false, reason: `Cool-down active (${elapsedDays.toFixed(1)}/30 days elapsed)` };
    }
  }

  return { eligible: true };
}

/**
 * Generates low-pressure, fresh-arrival reactivation copy.
 */
export function getDormantReactivationMessage(
  tenant: TenantConfig,
  buyer: {
    firstName?: string;
    username?: string;
    coreNeed?: string;
    preferredLanguage?: string;
  }
): FollowUpMessagePayload {
  const isAmharic = buyer.preferredLanguage === "am";
  const name = buyer.firstName || (buyer.username ? `@${buyer.username}` : (isAmharic ? "ውድ ደንበኛ" : "there"));
  const need = buyer.coreNeed && buyer.coreNeed !== "Catalog Exploration"
    ? buyer.coreNeed
    : (isAmharic ? "የተለያዩ ምርቶች" : "new arrivals");

  if (isAmharic) {
    return {
      text: `ሰላም ${name}! 👋\n\nስለ *${need}* አዳዲስ ምርቶች እና አማራጮች ወደ ሱቃችን ገብተዋል። በድጋሚ ማየት ወይም ዋጋቸውን መፈተሽ ይፈልጋሉ?\n\nበማንኛውም ጊዜ በቀጥታ እዚህ ሊያናግሩን ይችላሉ!`,
      strategy: "VALUE_ADD",
      replyMarkup: {
        inline_keyboard: [
          [{ text: "🛍 አዳዲስ ምርቶችን ይመልከቱ", callback_data: "cmd_catalog" }],
          [{ text: "💬 አወያይ ያግኙ", callback_data: "cmd_agent" }],
          [{ text: "🛑 መልእክት አቁም", callback_data: "cmd_opt_out" }],
        ],
      },
    };
  }

  return {
    text: `Hi ${name}! 👋\n\nIt's been a little while since we last spoke. We just added new options and fresh arrivals for *${need}* at *${tenant.companyName}*.\n\nWould you like to take a quick look? If not, no worries at all!`,
    strategy: "VALUE_ADD",
    replyMarkup: {
      inline_keyboard: [
        [{ text: "🛍 Browse New Arrivals", callback_data: "cmd_catalog" }],
        [{ text: "💬 Talk to an Advisor", callback_data: "cmd_agent" }],
        [{ text: "🛑 Stop Reminders", callback_data: "cmd_opt_out" }],
      ],
    },
  };
}
