// web/src/lib/followup/generator.ts
import { generateObject } from "ai";
import { createGateway } from "@ai-sdk/gateway";
import { z } from "zod";
import type { TenantConfig } from "@/types/tenant";
import type { FollowUpStrategy, FollowUpMessagePayload } from "./types";
import { getCuratedTemplate } from "./templates";

const gateway = createGateway({
  apiKey: process.env.AI_GATEWAY_API_KEY,
});

const FollowUpSchema = z.object({
  messageText: z
    .string()
    .describe(
      "High-converting, concise conversational message for Telegram. Under 280 characters. Friendly, direct, with a clear question or call to action."
    ),
  actionButtons: z
    .array(
      z.object({
        label: z.string().describe("Short button text, e.g. '🛍 View Options' or '💬 Talk to Agent'"),
        callbackData: z
          .enum([
            "cmd_catalog",
            "cmd_agent",
            "cmd_details",
            "cmd_availability",
            "cmd_reserve",
            "cmd_opt_out",
          ])
          .describe(
            "Exact Telegram callback token. Never invent a new token. cmd_catalog = browse options, cmd_agent = talk to a human, cmd_details = product detail, cmd_availability = check stock, cmd_reserve = reserve/checkout, cmd_opt_out = stop reminders."
          ),
      })
    )
    .max(3)
    .describe("1 to 3 interactive inline keyboard buttons"),
  reasoning: z.string().describe("Short internal rationale for why this copy fits the strategy"),
});

/**
 * ─── AI-POWERED PERSONALIZED MESSAGE GENERATOR ────────────────────────────
 * Generates dynamic, context-grounded follow-up messages tailored to the buyer's
 * specific coreNeed, budgetRange, preferred language, and active strategy.
 */
export async function generateAiFollowUpMessage(
  tenant: TenantConfig,
  buyer: {
    firstName?: string;
    username?: string;
    coreNeed?: string;
    budgetRange?: string;
    leadScore?: number;
    preferredLanguage?: string;
    qualificationNotes?: string;
  },
  strategy: FollowUpStrategy,
  touchNumber: number,
  allowBilingual: boolean = false
): Promise<FollowUpMessagePayload> {
  const isAmharic = buyer.preferredLanguage === "am" && allowBilingual;
  const buyerName = buyer.firstName || (buyer.username ? `@${buyer.username}` : "there");
  const coreNeed = buyer.coreNeed && buyer.coreNeed !== "Catalog Exploration"
    ? buyer.coreNeed
    : "our catalog items";

  const strategyDirectives: Record<FollowUpStrategy, string> = {
    VALUE_ADD: "Share a concise, genuinely helpful insight, recommendation, or prompt about their item interest. Offer to help narrow down choices.",
    INVENTORY_URGENCY: "Mention active stock or demand for their category. Ask if they want you to check current availability or reserve one.",
    OBJECTION_RESOLVER: `Address their price point (${buyer.budgetRange || "budget"}) or quality concerns constructively. Suggest matching alternatives.`,
    SOCIAL_PROOF: "Mention customer satisfaction, reliability, or top-rated popularity for this category without sounding promotional.",
    GENTLE_BREAKUP: "Politely acknowledge that now might not be the best time. Express that we won't follow up again, but are always here if needed.",
  };

  const systemPrompt = `You are a professional, empathetic conversational sales advisor for "${tenant.companyName}".
Your goal is maintaining a healthy, helpful relationship with a prospective buyer.

RULES:
1. Strategy: ${strategy} (${strategyDirectives[strategy]})
2. Tone: Helpful, respectful, never pushy, zero clickbait.
3. Length: Strictly under 280 characters.
4. Language: ${isAmharic ? "STRICTLY write in natural Amharic script (አማርኛ). Avoid robotic translations." : "English"}.
5. Price Guardrail: Do NOT invent fake prices, discounts, or vouchers.
6. Buttons: Provide 2 or 3 buttons and ALWAYS include an opt-out button labelled 'Stop Reminders' / 'አቁም' with callbackData "cmd_opt_out".
7. callbackData MUST be exactly one of: cmd_catalog, cmd_agent, cmd_details, cmd_availability, cmd_reserve, cmd_opt_out. Match the token to the button's real action — never invent a token, and never reuse one token for two different actions.`;

  const userPrompt = `Buyer Profile:
- Name: ${buyerName}
- Specific Interest / Need: ${coreNeed}
- Budget Range: ${buyer.budgetRange || "Not specified"}
- Touch Number: ${touchNumber}
- Strategy: ${strategy}

Generate the follow-up message object now.`;

  try {
    const { object } = await generateObject({
      model: gateway("google/gemini-2.5-flash"),
      schema: FollowUpSchema,
      system: systemPrompt,
      prompt: userPrompt,
      maxRetries: 2,
    });

    const inlineKeyboard = object.actionButtons.map((btn) => [
      { text: btn.label, callback_data: btn.callbackData },
    ]);

    // Ensure there is always a clean opt-out button attached
    const hasOptOut = object.actionButtons.some((b) => b.callbackData === "cmd_opt_out");
    if (!hasOptOut) {
      inlineKeyboard.push([
        { text: isAmharic ? "🛑 አቁም" : "🛑 Stop Reminders", callback_data: "cmd_opt_out" },
      ]);
    }

    console.log(
      `[AI Generator][${tenant.companyName}] Generated ${strategy} message for ${buyerName}: "${object.messageText.slice(0, 50)}..."`
    );

    return {
      text: object.messageText,
      strategy,
      replyMarkup: { inline_keyboard: inlineKeyboard },
    };
  } catch (err: any) {
    console.warn(
      `[AI Generator][${tenant.companyName}] AI generation failed (${err.message}). Falling back to curated template.`
    );
    // Bulletproof fallback: Curated template
    return getCuratedTemplate(tenant, buyer, strategy, touchNumber);
  }
}
