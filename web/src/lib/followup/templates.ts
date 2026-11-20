// web/src/lib/followup/templates.ts
import type { TenantConfig } from "@/types/tenant";
import type { FollowUpStrategy, FollowUpMessagePayload } from "./types";

/**
 * ─── PHASE 1 CURATED TEMPLATE ENGINE ──────────────────────────────────────
 * Deterministic, zero-cost, brand-safe follow-up copy parameterized with
 * the buyer's name, coreNeed, companyName, and preferred language (EN/AM).
 */
export function getCuratedTemplate(
  tenant: TenantConfig,
  buyer: {
    firstName?: string;
    username?: string;
    coreNeed?: string;
    preferredLanguage?: string;
  },
  strategy: FollowUpStrategy,
  touchNumber: number
): FollowUpMessagePayload {
  const isAmharic = buyer.preferredLanguage === "am";
  const name = buyer.firstName || (buyer.username ? `@${buyer.username}` : (isAmharic ? "ውድ ደንበኛ" : "there"));
  const need = buyer.coreNeed && buyer.coreNeed !== "Catalog Exploration" 
    ? buyer.coreNeed 
    : (isAmharic ? "ምርቶቻችን" : "our catalog items");
  const company = tenant.companyName || "Aligoo Store";
  const support = tenant.supportHandle || "@support";

  // ─── TOUCH 1: VALUE-ADD / HELPFUL CHECK-IN ───
  if (touchNumber === 1 || strategy === "VALUE_ADD") {
    if (isAmharic) {
      return {
        text: `ሰላም ${name}! 👋\n\nስለ *${need}* ጥያቄ እንደነበረዎት አስታውሰናል። ተጨማሪ መረጃ ወይም እርዳታ ይፈልጋሉ?\n\nበማንኛውም ጊዜ ሊያናግሩን ይችላሉ!`,
        strategy: "VALUE_ADD",
        replyMarkup: {
          inline_keyboard: [
            [{ text: "🛍 ካታሎግ ይመልከቱ", callback_data: "cmd_catalog" }],
            [{ text: "💬 እርዳታ ያግኙ", callback_data: "cmd_agent" }],
            [{ text: "🛑 መልእክት አቁም", callback_data: "cmd_opt_out" }],
          ],
        },
      };
    }

    return {
      text: `Hi ${name}! 👋\n\nJust checking in regarding your interest in *${need}* at *${company}*.\n\nDid you have any questions or need recommendations tailored to your budget?`,
      strategy: "VALUE_ADD",
      replyMarkup: {
        inline_keyboard: [
          [{ text: "🛍 View Catalog", callback_data: "cmd_catalog" }],
          [{ text: "💬 Talk to Support", callback_data: "cmd_agent" }],
          [{ text: "🛑 Stop Messages", callback_data: "cmd_opt_out" }],
        ],
      },
    };
  }

  // ─── OBJECTION RESOLVER ───
  if (strategy === "OBJECTION_RESOLVER") {
    if (isAmharic) {
      return {
        text: `ሰላም ${name}!\n\nስለ *${need}* ዋጋ ወይም ተጨማሪ ዝርዝር የሚያሳስብዎት ነገር አለ? ለእርስዎ የሚስማማውን አማራጭ እንድንፈልግልዎት በቀጥታ እዚህ ሊያናግሩን ይችላሉ።`,
        strategy: "OBJECTION_RESOLVER",
        replyMarkup: {
          inline_keyboard: [
            [{ text: "💬 ከሽያጭ ባለሙያ ጋር ተነጋገሩ", callback_data: "cmd_agent" }],
            [{ text: "🛍 ሌሎች አማራጮችን ይመልከቱ", callback_data: "cmd_catalog" }],
            [{ text: "🛑 መልእክት አቁም", callback_data: "cmd_opt_out" }],
          ],
        },
      };
    }

    return {
      text: `Hi ${name}!\n\nRegarding *${need}* at *${company}*, did you have any questions about pricing, warranty, or delivery? We're here to help find the best fit for your budget.`,
      strategy: "OBJECTION_RESOLVER",
      replyMarkup: {
        inline_keyboard: [
          [{ text: "💬 Talk to an Advisor", callback_data: "cmd_agent" }],
          [{ text: "🛍 Explore Alternatives", callback_data: "cmd_catalog" }],
          [{ text: "🛑 Stop Messages", callback_data: "cmd_opt_out" }],
        ],
      },
    };
  }

  // ─── SOCIAL PROOF ───
  if (strategy === "SOCIAL_PROOF") {
    if (isAmharic) {
      return {
        text: `ሰላም ${name}! 🌟\n\nብዙ ደንበኞቻችን *${need}* ከ*${company}* ገዝተው ደስተኞች ናቸው። ምን ያህሉ ዋጋ ለእርስዎ ምቹ ሊሆን ይችላል?`,
        strategy: "SOCIAL_PROOF",
        replyMarkup: {
          inline_keyboard: [
            [{ text: "🛍 ሌሎች ምርቶችን ይመልከቱ", callback_data: "cmd_catalog" }],
            [{ text: "💬 ከባለሙያ ጋር ተነጋገሩ", callback_data: "cmd_agent" }],
            [{ text: "🛑 መልእክት አቁም", callback_data: "cmd_opt_out" }],
          ],
        },
      };
    }

    return {
      text: `Hi ${name}! 🌟\n\nMany of our customers love *${need}* from *${company}* — it's one of our most recommended items. Would you like to see what others say, or explore current options?`,
      strategy: "SOCIAL_PROOF",
      replyMarkup: {
        inline_keyboard: [
          [{ text: "🛍 Explore Options", callback_data: "cmd_catalog" }],
          [{ text: "💬 Talk to an Advisor", callback_data: "cmd_agent" }],
          [{ text: "🛑 Stop Messages", callback_data: "cmd_opt_out" }],
        ],
      },
    };
  }

  // ─── TOUCH 2: INVENTORY / CATALOG RE-ENGAGEMENT ───
  if (touchNumber === 2 || strategy === "INVENTORY_URGENCY") {
    if (isAmharic) {
      return {
        text: `ሰላም ${name}!\n\nስለ *${need}* ያነጋገሩን ምርት አሁንም በክምችት አለን። ዋጋውን ወይም ዝርዝር መረጃውን እንደገና ማየት ይፈልጋሉ?\n\nእርዳታ ከፈለጉ በቀጥታ እዚህ ይመልሱልን።`,
        strategy: "INVENTORY_URGENCY",
        replyMarkup: {
          inline_keyboard: [
            [{ text: "📦 ዝርዝር ይመልከቱ", callback_data: "cmd_details" }],
            [{ text: "💬 አወያይ ያግኙ", callback_data: "cmd_agent" }],
            [{ text: "🛑 መልእክት አቁም", callback_data: "cmd_opt_out" }],
          ],
        },
      };
    }

    return {
      text: `Hi ${name}!\n\nWe still have options available for *${need}* at *${company}*.\n\nWould you like me to check live availability or reserve an item for you? If you need anything else, feel free to reply directly here!`,
      strategy: "INVENTORY_URGENCY",
      replyMarkup: {
        inline_keyboard: [
          [{ text: "📦 Check Options", callback_data: "cmd_details" }],
          [{ text: "💬 Connect with Sales", callback_data: "cmd_agent" }],
          [{ text: "🛑 Stop Messages", callback_data: "cmd_opt_out" }],
        ],
      },
    };
  }

  // ─── TOUCH 3: GENTLE BREAK-UP (RESPECT ATTENTION) ───
  if (isAmharic) {
    return {
      text: `ሰላም ${name}፣\n\nጊዜው ምቹ እንዳልሆነ ተረድተናል። ተጨማሪ መልእክት በመላክ አንረብሽዎትም! 🙏\n\nበማንኛውም ጊዜ አዲስ ፍለጋ ለመጀመር ቦቱን ማነጋገር ይችላሉ። መልካም ቀን!`,
      strategy: "GENTLE_BREAKUP",
      replyMarkup: {
        inline_keyboard: [
          [{ text: "🔄 አዲስ ፍለጋ ጀምር", callback_data: "cmd_restart" }],
        ],
      },
    };
  }

  return {
    text: `Hi ${name},\n\nIt looks like the timing might not be right right now, and that's completely okay! We won't send any more follow-up reminders. 🙏\n\nIf you ever need anything in the future, simply send a message anytime. Have a great day!`,
    strategy: "GENTLE_BREAKUP",
    replyMarkup: {
      inline_keyboard: [
        [{ text: "🔄 Start New Search", callback_data: "cmd_restart" }],
      ],
    },
  };
}
