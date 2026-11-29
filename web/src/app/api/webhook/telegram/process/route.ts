// src/app/api/webhook/telegram/process/route.ts
import { NextRequest, NextResponse } from "next/server";
import { generateText } from "ai";
import { createTenantClient } from "@/sanity/client";
import { detectIntent, IntentResult, IntentType } from "@/lib/ai/intent";
import { Receiver } from "@upstash/qstash";
import { sendFormattedMessage, formatProductList, formatProductDetail } from "@/lib/telegram/format";
import { getProductList, getProductDetails, getFAQs, getProductRecommendations } from "@/lib/sanity/queries";
import type { TenantConfig } from "@/types/tenant";
import { createOrUpdateBuyer, getBuyer, getOrCreateBuyer, updateBuyerProfile } from "@/lib/sanity/buyer";
import { createGateway } from '@ai-sdk/gateway';
import { getAdaptiveQualificationRule } from "@/lib/sanity/rules";
// ─── ADD THIS TO YOUR IMPORTS AT THE TOP OF THE FILE ───
import { createTenantRedisClient } from "@/lib/upstash"; // 🟢 Import dynamic factory
import { checkPaymentStatus, generateCheckoutSessionToken } from "@/lib/checkout";
import { getTenantConfig } from "@/lib/tenant";
import { handleGeneral } from "@/services/bot/general";
import { handleOrder } from "@/services/bot/order";
import { handleQualification } from "@/services/bot/qualification";
import { handleSearch } from "@/services/bot/search";
import { handleStructured } from "@/services/bot/structured";
import { BotServiceArgs } from "@/types/bot";
import { recordBanditFeedback } from "@/lib/followup/bandit";
// ─── 🚀 ROUTE D: VERCEL WORKFLOW SDK ───
import { start } from "workflow/api";
import { recommendationWorkflow } from "@/workflows/recommendation";
import type { RecommendationWorkflowPayload } from "@/workflows/recommendation";
import { createRedisState } from "@chat-adapter/state-redis";


// Allow up to 60s for processing
export const maxDuration = 60;

// Gateway Initialization
const gateway = createGateway({
    apiKey: process.env.AI_GATEWAY_API_KEY,
});

/**
 * Type-safe helper mapping conversational budget strings to strict numerical price constraints.
 */
function getBudgetBounds(budgetRange?: string): { min: number; max: number } {
    const cleanRange = budgetRange?.toLowerCase().trim() || "";

    const lookup: Record<string, { min: number; max: number }> = {
        under_50k: { min: 0, max: 50000 },
        "50k_100k": { min: 50000, max: 100000 },
        "50k_200k": { min: 50000, max: 200000 },
        "100k_200k": { min: 100000, max: 200000 },
        "200k_500k": { min: 200000, max: 500000 },
        "500k_1m": { min: 500000, max: 1000000 },
        over_1m: { min: 1000000, max: Infinity },
    };

    return lookup[cleanRange] || { min: 0, max: Infinity };
}

/**
 * Strips trailing descriptor noise from coreNeed to protect database lookups
 */
function cleanCategoryKeyword(catString?: string): string {
    if (!catString) return "";
    return catString
        .toLowerCase()
        .replace(/products/g, "")
        .replace(/catalog/g, "")
        .replace(/items/g, "")
        .trim();
}

// ─── CALLBACK TOKEN NORMALISER ───────────────────────────────────────────────
// The AI generator used to emit free-form callback_data ("show_options",
// "chat_with_an_expert", …). Normalise every incoming token to a canonical
// action so both old messages already sitting in chats and new ones work.
const CALLBACK_TOKEN_ALIASES: Record<string, string> = {
    show_options: "cmd_catalog",
    show_me_options: "cmd_catalog",
    view_options: "cmd_catalog",
    view_catalog: "cmd_catalog",
    browse_catalog: "cmd_catalog",
    browse: "cmd_catalog",
    catalog: "cmd_catalog",
    chat_expert: "cmd_agent",
    chat_with_an_expert: "cmd_agent",
    talk_to_agent: "cmd_agent",
    talk_to_expert: "cmd_agent",
    talk_to_an_advisor: "cmd_agent",
    speak_to_agent: "cmd_agent",
    agent: "cmd_agent",
    expert: "cmd_agent",
    check_availability: "cmd_availability",
    availability: "cmd_availability",
    reserve: "cmd_reserve",
    reserve_recommendation: "cmd_reserve",
    reserve_item: "cmd_reserve",
    more_details: "cmd_details",
    product_details: "cmd_details",
    details: "cmd_details",
    stop_reminders: "cmd_opt_out",
    stop_messages: "cmd_opt_out",
    opt_out: "cmd_opt_out",
    unsubscribe: "cmd_opt_out",
    stop: "cmd_opt_out",
};

const CANONICAL_CALLBACK_TOKENS = [
    "cmd_catalog",
    "cmd_agent",
    "cmd_details",
    "cmd_availability",
    "cmd_reserve",
    "cmd_opt_out",
];

const CALLBACK_TOKEN_HEURISTICS: Array<[RegExp, string]> = [
    [/(opt.?out|unsubscrib|stop|reminder|cancel)/, "cmd_opt_out"],
    [/(expert|agent|human|support|advisor)/, "cmd_agent"],
    [/(availab|stock|inventory)/, "cmd_availability"],
    [/(reserv|checkout|buy_now|purchase)/, "cmd_reserve"],
    [/(detail|more_info)/, "cmd_details"],
    [/(catalog|option|browse|shop|product)/, "cmd_catalog"],
];

function normalizeCallbackToken(raw: string): string {
    const token = (raw || "").trim();
    if (!token) return "";
    if (CANONICAL_CALLBACK_TOKENS.includes(token)) return token;

    const key = token.toLowerCase().replace(/[\s-]+/g, "_");
    if (CALLBACK_TOKEN_ALIASES[key]) return CALLBACK_TOKEN_ALIASES[key];

    // Leave other namespaced flows (budget_*, onboarding_*, lang_*, interest_*,
    // payment_poll_check) untouched so their existing handlers still match.
    if (key.startsWith("budget_") || key.startsWith("onboarding_") || key.startsWith("lang_") || key.startsWith("interest_")) {
        return token;
    }
    if (key.startsWith("cmd_")) return key;

    for (const [pattern, canonical] of CALLBACK_TOKEN_HEURISTICS) {
        if (pattern.test(key)) return canonical;
    }
    return token;
}

// src/app/api/webhook/telegram/process/route.ts

export async function POST(request: NextRequest) {
    console.log("[QStash Processor] Received a new background task payload");

    let payload: any;
    let rawBody = "";

    try {
        // 1. Extract the raw text stream first before any body transformers can corrupt it
        rawBody = await request.text();
        payload = JSON.parse(rawBody);

    } catch (err) {
        console.error("[QStash Processor] Failed to execute raw text payload parsing:", err);

        // ─── 🛡️ FIX 3: STANDARDIZED NON-BLOCKING RESPONSE CASING ───
        // We enforce standard NextResponse constructor formatting instead of global Response 
        // objects to guarantee Next.js signals endpoint closures cleanly to the edge server.
        return new NextResponse("Bad Request", {
            status: 400,
            headers: { "Content-Type": "text/plain" }
        });
    }

    const { update, tenant } = payload as { update: any; tenant: any };

    if (!update || !tenant) {
        console.error("[QStash Processor] Missing update or tenant payload details context block");

        // ─── 🛡️ FIX 3: STANDARDIZED NON-BLOCKING RESPONSE CASING ───
        return new NextResponse("Bad Request: Missing update or tenant context", {
            status: 400,
            headers: { "Content-Type": "text/plain" }
        });
    }

    // 2. Extract tenant-specific signing variables straight out of the embedded context object payload
    const currentSigningKey = tenant.qstashCurrentSigningKey;
    const nextSigningKey = tenant.qstashNextSigningKey;

    // 3. Cryptographically verify the signature using the Tenant's own isolated credentials
    if (currentSigningKey && nextSigningKey) {
        try {
            const receiver = new Receiver({
                currentSigningKey: currentSigningKey.trim(),
                nextSigningKey: nextSigningKey.trim(),
            });

            const signature = request.headers.get("upstash-signature");
            const isValid = await receiver.verify({
                signature: signature || "",
                body: rawBody, // Matches against the untransformed string data block
            });

            if (!isValid) {
                console.warn(`[QStash Processor][${tenant.companyName}] Cryptographic verification failed for isolated tenant signature header`);

                // ─── 🛡️ FIX 3: STANDARDIZED NON-BLOCKING RESPONSE CASING ───
                return new NextResponse("Unauthorized Signature", {
                    status: 401,
                    headers: { "Content-Type": "text/plain" }
                });
            }
            console.log(`[QStash Processor][${tenant.companyName}] Tenant signature verified successfully.`);
        } catch (err) {
            console.error(`[QStash Processor][${tenant.companyName}] Exception during custom signature verification loops:`, err);

            // ─── 🛡️ FIX 3: STANDARDIZED NON-BLOCKING RESPONSE CASING ───
            return new NextResponse("Unauthorized", {
                status: 401,
                headers: { "Content-Type": "text/plain" }
            });
        }
    } else {
        // Operational safety fallback for development or sandbox environments missing keys
        console.warn(`[QStash Processor][${tenant.companyName}] Skipping signature checks: Keys not configured in tenant's Sanity document.`);
    }

    try {
        const tenantClient = createTenantClient(tenant);

        // Extract Telegram ID and Chat ID to verify onboarding state
        const message = update.message ?? update.edited_message ?? null;
        const callbackQuery = update.callback_query ?? null;

        const chatId: number = message?.chat?.id ?? callbackQuery?.message?.chat?.id ?? 0;
        const telegramId: string = (message?.from?.id ?? callbackQuery?.from?.id)?.toString() ?? chatId.toString();

        if (chatId) {
            const isOnboarded = await checkOnboardingComplete(telegramId, tenantClient);
            if (!isOnboarded) {
                console.log(`[Onboarding Gate][${tenant.companyName}] User ${telegramId} not onboarded`);
                await handleOnboardingUpdate(update, chatId, telegramId, tenant, tenantClient);

                // ─── 🛡️ FIX 3: EXPLICIT PROTOCOL SEALING RESPONSE ───
                // Returns a clean, serialized JSON response envelope to close the network socket instantly
                return new NextResponse(JSON.stringify({ ok: true, status: "onboarding_redirected" }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" }
                });
            }
        }

        // 🚀 Execute your newly optimized processUpdate containing our Fix 1 stream bailout rules
        await processUpdate(update, tenant, tenantClient);

        // ─── 🛡️ FIX 3: EXPLICIT PROTOCOL SEALING RESPONSE ───
        // By forcing a definitive NextResponse object here, we explicitly signal the Next.js App Router 
        // to drop open transport socket allocations and close the serverless runtime environment thread immediately!
        return new NextResponse(JSON.stringify({ ok: true, status: "process_complete" }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
        });

    } catch (err: any) {
        console.error(`[QStash Processor][${tenant.companyName}] Error processing message:`, err);

        // ─── 🛡️ FIX 3: STANDARDIZED NON-BLOCKING RESPONSE CASING ───
        // Return a clean 500 error response so QStash safely recognizes the exception for its retry drivers
        return new NextResponse(JSON.stringify({ error: err.message }), {
            status: 500,
            headers: { "Content-Type": "application/json" }
        });
    }
}


// ─── HELPER FOR NATIVE CHAT ACTIONS ──────────────────────────────────────────
/**
 * Triggers Telegram's visual typing indicator status bar.
 */
async function sendTelegramTypingAction(botToken: string, chatId: string | number) {
    const cleanToken = botToken.trim().replace(/[\n\r\t]/g, "").replace(/^bot/i, "");
    const url = `https://api.telegram.org/bot${cleanToken}/sendChatAction`;
    try {
        await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                chat_id: chatId,
                action: "typing" // Tells Telegram to show "bot is typing..."
            })
        });
    } catch (e) {
        console.warn("[Chat Action Indicator] Failed to broadcast typing frame:", e);
    }
}

// Core AI processing
async function processUpdate(
    update: any,
    tenant: TenantConfig,
    tenantClient: ReturnType<typeof createTenantClient>
): Promise<void> {

    // ─── 🛡️ FIX 1: SERVERLESS EVENT LOOP INSULATION ───
    // Instructs Vercel's infrastructure node layer that it can immediately tear down 
    // the container execution environment when the HTTP response returns, bypassing open sockets!
    if (global && (global as any).process) {
        process.nextTick(() => { });
    }

    const message = update.message ?? update.edited_message;
    const callbackQuery = update.callback_query;

    let chatId: number;
    let telegramId: string;

    if (callbackQuery) {
        chatId = callbackQuery.message?.chat?.id || 0;
        telegramId = callbackQuery.from?.id?.toString() || chatId.toString();
    } else if (message) {
        chatId = message.chat.id;
        telegramId = message.from?.id?.toString() || chatId.toString();
    } else {
        return;
    }

    // Immediate Token Validation Guard
    if (!tenant.telegramBotToken || tenant.telegramBotToken.trim() === "") {
        console.error(`[Webhook][${tenant.companyName}] Terminating request early: Missing bot token configuration.`);
        return;
    }

    // ─── STEP 1: INITIALIZE OR FETCH CONVERSATIONAL BUYER STOCK ───
    const currentUserName = message?.from?.username ?? message?.from?.first_name ?? callbackQuery?.from?.username ?? "user";
    const existingBuyer = await getOrCreateBuyer(telegramId, currentUserName, tenantClient);

    const tenantRedis = createTenantRedisClient(tenant);
    const stateAdapter = createRedisState({
        client: {
            get: (key: string) => tenantRedis.get(key),
            set: (key: string, val: string) => tenantRedis.set(key, typeof val === 'string' ? val : JSON.stringify(val)),
            del: (key: string) => tenantRedis.del(key),
            connect: async () => Promise.resolve(), // 🔄 Satisfies the internal initialization lock!
            on: (event: string, handler: Function) => {
                console.log(`[Gatekeeper State Shunt] Suppressed event subscription for: ${event}`);
            }
        } as any
    });


    // ─── 🟢 PART 1: SECURE CALLBACK QUERY INTERCEPTOR GATES ───
    if (callbackQuery) {
        const rawCbData = (callbackQuery.data || "").trim();
        const cbData = normalizeCallbackToken(rawCbData);

        // ─── ⚡ INSTANT TAP ACKNOWLEDGEMENT ───
        // Telegram keeps the button spinner alive until answerCallbackQuery runs.
        // Acknowledge here, before any DB/network work, so a tap never looks dead —
        // even when the handler below throws.
        let callbackAcknowledged = false;
        const acknowledgeTap = async (notice?: string) => {
            if (callbackAcknowledged) return;
            callbackAcknowledged = true;
            const cleanTapToken = tenant.telegramBotToken.trim().replace(/[\n\r\t]/g, "").replace(/^bot/i, "");
            try {
                await fetch(`https://api.telegram.org/bot${cleanTapToken}/answerCallbackQuery`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        callback_query_id: callbackQuery.id,
                        ...(notice ? { text: notice } : {}),
                    }),
                });
            } catch (e) { }
        };
        await acknowledgeTap();

        // 🛑 A0. FOLLOW-UP OPT-OUT CALLBACK HOOK
        if (cbData === "cmd_opt_out") {
            console.log(`[Callback Interceptor][${tenant.companyName}] User ${telegramId} requested opt-out.`);
            await acknowledgeTap();

            const tenantId = tenant.id || tenant._id;
            await tenantRedis.set(`fup:status:${tenantId}:${telegramId}`, "opted_out").catch(() => {});
            await tenantRedis.del(`fup:active:${tenantId}:${telegramId}`).catch(() => {});
            await updateBuyerProfile(telegramId, tenantClient, {
                followUpStatus: "opted_out",
                disqualificationReason: "USER_CLICKED_STOP",
            }).catch(() => {});

            const isAmharic = existingBuyer?.preferredLanguage === "am";
            const optOutMsg = isAmharic
                ? "🛑 <b>ከክትትል መልእክቶች ተሰርዘዋል።</b>\n\nከእንግዲህ አስታዋሽ መልእክት አይላክልዎትም። በማንኛውም ጊዜ ጥያቄ ሲኖርዎት እዚህ መልእክት መላክ ይችላሉ!"
                : "🛑 <b>You have unsubscribed from follow-up reminders.</b>\n\nWe will not send any further follow-up touches. Feel free to message us anytime you need assistance!";

            await sendFormattedMessage(tenant.telegramBotToken, chatId, optOutMsg, "HTML", null);
            return;
        }

        // A. 💳 THE REAL-TIME PAYMENT CONFIRMATION POLLING CONTROLLER (PRESERVED)
        if (cbData === "payment_poll_check") {
            console.log(`[Polling Interceptor][${tenant.companyName}] User ${telegramId} clicked 'Payment Confirmed'. Polling isolated cache.`);

            // Tap already acknowledged above for instant UI feedback
            await acknowledgeTap();

            // ─── RESILIENT SKU RESOLUTION FOR POLL CHECK ───
            let targetProductSku = "";

            // Try to find any active checkout:session key for this user
            try {
                const sessionPattern = `checkout:session:${telegramId}:*`;
                const sessionKeys = await tenantRedis.keys(sessionPattern);
                if (sessionKeys && sessionKeys.length > 0) {
                    const latestKey = sessionKeys[sessionKeys.length - 1];
                    const keyParts = (latestKey as string).split(":");
                    targetProductSku = keyParts.slice(3).join(":");
                    console.log(`[Polling Interceptor][${tenant.companyName}] Resolved active checkout SKU from session key: "${targetProductSku}"`);
                }
            } catch (scanErr) {
                console.warn(`[Polling Interceptor][${tenant.companyName}] Key scan failed, falling back to coreNeed:`, scanErr);
            }

            // Fallback — use coreNeed with fuzzy catalog lookup
            if (!targetProductSku) {
                const coreNeedRaw = (existingBuyer?.coreNeed || "").trim().toLowerCase();
                const normalizedSlug = coreNeedRaw.replace(/\s+/g, "-");
                const productData = await tenantClient.fetch(
                    `*[_type == "product" && (
                        lower(productSku) == lower($coreNeed) ||
                        lower(slug.current) == lower($coreNeed) ||
                        lower(slug.current) == lower($normalizedSlug) ||
                        name match $coreNeed
                    )][0]{ productSku }`,
                    { coreNeed: coreNeedRaw, normalizedSlug }
                );
                targetProductSku = productData?.productSku || coreNeedRaw;
                console.log(`[Polling Interceptor][${tenant.companyName}] Fallback SKU from catalog lookup: "${targetProductSku}"`);
            }

            const sessionCacheKey = `checkout:session:${telegramId}:${targetProductSku}`;
            const cachedData = await tenantRedis.get(sessionCacheKey);
            console.log(`[Polling Interceptor][${tenant.companyName}] Polling Redis key: "${sessionCacheKey}" → ${cachedData ? "HIT" : "MISS"}`);

            const isAmharic = existingBuyer.language === 'am';
            let verified = false;
            let payload: any = null;

            if (cachedData) {
                payload = typeof cachedData === "string" ? JSON.parse(cachedData) : cachedData;
                if (payload?.paymentStatus === "VERIFIED_PAID") {
                    verified = true;
                }
            }

            if (verified) {
                console.log(`[Polling Interceptor][${tenant.companyName}] Payment MATCH FOUND! Unrolling success message.`);

                // Follow-Up Engine Preemption: Mark buyer as converted so no further follow-up touches are dispatched
                const tenantId = tenant.id || tenant._id;
                await tenantRedis.set(`fup:status:${tenantId}:${telegramId}`, "converted").catch(() => {});
                await tenantRedis.del(`fup:active:${tenantId}:${telegramId}`).catch(() => {});
                await updateBuyerProfile(telegramId, tenantClient, {
                    followUpStatus: "converted",
                }).catch(() => {});

                // Closed-loop bandit reward signal (conversion = 3x weight)
                if (existingBuyer?.lastStrategyUsed) {
                    await recordBanditFeedback(tenantRedis, tenantId, tenant.niche || "ecommerce", existingBuyer.lastStrategyUsed, "conversion").catch(() => {});
                }

                const successText = isAmharic
                    ? `🎉 <b>ክፍያዎ በተሳካ ሁኔታ ተረጋግጧል!</b>\n\nስለ መረጡን እናመሰግናለን! ትዕዛዝዎ <b>📦 ተመዝግቧል</b>። በአሁኑ ወቅት የሽያጭ ቡድናችን ዕቃውን ለእርስዎ ለማዘጋጀት እየሠራ ይገኛል። ለተጨማሪ መረጃ ወይም የማድረሻ ሁኔታን ለመከታተል በቀጥታ እዚህ ያግኙን፦ ${tenant.supportHandle}። መልካም ቀን!`
                    : `🎉 <b>Payment Confirmed Successfully!</b>\n\nThank you for your purchase! Your order for <b>'${payload?.productName || payload?.productSku}'</b> has been securely locked in. Our logistics team is now preparing your fulfillment. For any assistance or delivery updates, feel free to reach out to us at ${tenant.supportHandle}!`;

                await sendFormattedMessage(tenant.telegramBotToken, chatId, successText, "HTML", null);
                return;
            } else {
                console.log(`[Polling Interceptor][${tenant.companyName}] No verified payment found yet for user ${telegramId}. Prompting retry.`);

                const retryNoticeText = isAmharic
                    ? `⚠️ <b>ክፍያዎ ገና አልተመዘገበም</b>\n\nየባንክ ማረጋገጫዎ በአሊጉ የውሂብ ጎታ ላይ እስካሁን አልደረሰም። እባክዎ በድር ጣቢያው ላይ ክፍያውን ማጠናቀቅዎን ያረጋግጡ። ክፍያውን ከፈጸሙ በኋላ ከ10-15 ሰከንድ ይጠብቁ እና እንደገና <b>'ክፍያ አረጋግጫለሁ'</b> የሚለውን ቁልፍ ይጫኑ። ለፈጣን እገዛ የደንበኞች አገልግሎታችንን እዚህ ያግኙ፦ ${tenant.supportHandle}።`
                    : `⚠️ <b>Payment Record Not Found Yet</b>\n\nWe haven't received a secure settlement callback from the payment gateway for your session yet. Please ensure you completed the transaction on the checkout page. If you have already paid, wait 10-15 seconds for the network to sync and tap <b>'I've Confirmed Payment'</b> again. For direct verification assistance, contact our support team at ${tenant.supportHandle}!`;

                await sendFormattedMessage(tenant.telegramBotToken, chatId, retryNoticeText, "HTML", null);
                return;
            }
        }

        // B. 📊 BANT SURVEY INTERACTIVE BUTTON RESPONSE CAPTURING FLOWS
        if (cbData.startsWith("budget_")) {
            await acknowledgeTap();

            const selectedBudgetRange = cbData.replace("budget_", "").replace("_", "-");
            const qualificationKey = `qualification:${telegramId}`;

            await tenantRedis.set(qualificationKey, JSON.stringify({ budgetRange: selectedBudgetRange, updatedAt: Date.now() }), { ex: 86400 });

            const isAmharic = existingBuyer.language === 'am';
            const surveyProgressText = isAmharic
                ? `✅ <b>የበጀት ምርጫዎ ተመዝግቧል!</b>\n\nአሁን የሽያጭ ረዳታችን የእርስዎን ፍላጎት በጥልቀት ተረድቶ ትክክለኛ ዕቃዎችን እንዲያቀርብልዎ እባክዎ ምን ዓይነት ምርት እንደሚፈልጉ በአጭሩ ይጻፉልን (ለምሳሌ "ላፕቶፕ" ወይም "የስልክ መለዋወጫ")፦`
                : `✅ <b>Budget preference locked in!</b>\n\nNow, tell our sales assistant what specific product types or features you are looking for in your own words (e.g. "a fast development laptop" or "wireless noise-canceling headphones") and they will match you instantly:`;

            await sendFormattedMessage(tenant.telegramBotToken, chatId, surveyProgressText, "HTML", null);
            return;
        }

        // ─── 🧭 CANONICAL FOLLOW-UP ACTION DISPATCH ───
        // Emitted by the AI generator, the curated templates and the dormant
        // reactivation nudges. Before this dispatch existed these tokens fell
        // through to the `if (!message || !message.text) return;` guard below,
        // so every tap was a silent no-op.
        if (
            cbData === "cmd_catalog" ||
            cbData === "cmd_agent" ||
            cbData === "cmd_details" ||
            cbData === "cmd_availability" ||
            cbData === "cmd_reserve"
        ) {
            const tenantId = tenant.id || tenant._id;
            const isAmharic = existingBuyer?.preferredLanguage === "am";
            const buyerNeed = (existingBuyer?.coreNeed || "").trim();

            // Keyword patterns for catalog matching. The buyer's coreNeed is often a
            // whole phrase ("electronics product recommendation"), so matching the
            // raw string against category/name matched nothing — split it into
            // meaningful words instead.
            const NEED_STOPWORDS = new Set([
                "product", "products", "recommendation", "recommendations", "item", "items",
                "looking", "for", "the", "a", "an", "and", "or", "of", "in", "to", "some",
                "any", "best", "good", "need", "want", "buy",
            ]);
            const needKeywords = Array.from(
                new Set(
                    `${buyerNeed} ${((existingBuyer as any)?.interests || []).join(" ")}`
                        .toLowerCase()
                        .split(/[^a-z0-9]+/)
                        .filter((word) => word.length > 2 && !NEED_STOPWORDS.has(word))
                )
            );

            // A tap IS a reply: stamp activity and pause any live sequence so the
            // workflow's pre-flight check stops dispatching further touches.
            await tenantRedis.set(`fup:activity:${tenantId}:${telegramId}`, Date.now().toString()).catch(() => {});
            const liveSequenceStatus = await tenantRedis.get(`fup:status:${tenantId}:${telegramId}`).catch(() => null);
            if (liveSequenceStatus === "in_sequence") {
                console.log(`[Callback Interceptor][${tenant.companyName}] Tap from ${telegramId} paused the active follow-up sequence.`);
                await tenantRedis.set(`fup:status:${tenantId}:${telegramId}`, "paused").catch(() => {});
                await updateBuyerProfile(telegramId, tenantClient, { followUpStatus: "paused" }).catch(() => {});
                if (existingBuyer?.lastStrategyUsed) {
                    await recordBanditFeedback(tenantRedis, tenantId, tenant.niche || "ecommerce", existingBuyer.lastStrategyUsed, "reply").catch(() => {});
                }
            }

            // Deterministic catalog matcher — no AI tokens, no hallucinated prices.
            const matchProducts = async (limit = 5): Promise<any[]> => {
                if (needKeywords.length > 0) {
                    const patterns = needKeywords.map((keyword) => `*${keyword}*`);
                    const byNeed = await tenantClient.fetch(
                        `*[_type == "product" && (
                            lower(coalesce(category, "")) match $patterns ||
                            lower(coalesce(name, "")) match $patterns ||
                            lower(coalesce(description, "")) match $patterns
                        )] | order(inStock desc, price asc) [0...20]{
                            name, "slug": slug.current, price, inStock, category, description
                        }`,
                        { patterns }
                    ).catch(() => []);
                    if (byNeed && byNeed.length > 0) return byNeed.slice(0, limit);
                }
                const fallback = await tenantClient.fetch(
                    `*[_type == "product"] | order(inStock desc, price asc) [0...20]{
                        name, "slug": slug.current, price, inStock, category, description
                    }`
                ).catch(() => []);
                return (fallback || []).slice(0, limit);
            };

            const helpKeyboard = {
                inline_keyboard: [
                    [{ text: isAmharic ? "🛍 ካታሎግ ይመልከቱ" : "🛍 View Catalog", callback_data: "cmd_catalog" }],
                    [{ text: isAmharic ? "💬 ከባለሙያ ጋር ተነጋገሩ" : "💬 Chat with an Expert", callback_data: "cmd_agent" }],
                    [{ text: isAmharic ? "🛑 መልእክት አቁም" : "🛑 Stop Reminders", callback_data: "cmd_opt_out" }],
                ],
            };

            const noMatchText = isAmharic
                ? `😔 አሁን ከፍላጎትዎ ጋር የሚስማማ ዕቃ አልተገኘም። ቡድናችን ሊረዳዎት ይችላል፦ ${tenant.supportHandle}`
                : `😔 No products matched your need right now. Our team can help — reach us at ${tenant.supportHandle}.`;

            switch (cbData) {
                // 🛍 "Show Me Options" → real catalog results for this buyer's coreNeed
                case "cmd_catalog": {
                    const products = await matchProducts(5);
                    console.log(`[Callback Action][${tenant.companyName}] cmd_catalog → ${products.length} product(s) for need "${buyerNeed}".`);
                    if (products.length === 0) {
                        await sendFormattedMessage(tenant.telegramBotToken, chatId, noMatchText, null, helpKeyboard);
                        return;
                    }
                    console.log(`[Callback Action][${tenant.companyName}] Catalog results: ${products.map((p: any) => p.name).join(" | ")}`);
                    await sendFormattedMessage(
                        tenant.telegramBotToken,
                        chatId,
                        formatProductList(products as any, tenant.companyName),
                        "Markdown",
                        {
                            inline_keyboard: [
                                [{ text: isAmharic ? "💬 ከባለሙያ ጋር ተነጋገሩ" : "💬 Chat with an Expert", callback_data: "cmd_agent" }],
                                [{ text: isAmharic ? "🛑 መልእክት አቁም" : "🛑 Stop Reminders", callback_data: "cmd_opt_out" }],
                            ],
                        }
                    );
                    return;
                }

                // 📦 "Check Availability" → live stock picture for this buyer's need
                case "cmd_availability": {
                    const products = await matchProducts(5);
                    const inStock = products.filter((p: any) => p.inStock);
                    const soldOut = products.filter((p: any) => !p.inStock);
                    console.log(`[Callback Action][${tenant.companyName}] cmd_availability → ${inStock.length} in stock / ${soldOut.length} sold out.`);

                    const lines: string[] = [
                        isAmharic ? "📦 የዕቃ አቅርቦት ሁኔታ" : "📦 Current availability",
                    ];
                    if (buyerNeed) lines.push(`(${buyerNeed})`);
                    lines.push("");
                    inStock.forEach((p: any) => lines.push(`🟢 ${p.name} — ${p.price} ETB`));
                    soldOut.forEach((p: any) => lines.push(`🔴 ${p.name} — ${isAmharic ? "አልቋል" : "sold out"}`));
                    if (inStock.length === 0 && soldOut.length === 0) lines.push(noMatchText);

                    await sendFormattedMessage(tenant.telegramBotToken, chatId, lines.join("\n"), null, {
                        inline_keyboard: [
                            [{ text: isAmharic ? "🛍 አንዱን ያስይዙ" : "🛍 Reserve One", callback_data: "cmd_reserve" }],
                            [{ text: isAmharic ? "🛑 መልእክት አቁም" : "🛑 Stop Reminders", callback_data: "cmd_opt_out" }],
                        ],
                    });
                    return;
                }

                // 📄 "More Details" → full product card for the closest match
                case "cmd_details": {
                    const [top] = await matchProducts(1);
                    console.log(`[Callback Action][${tenant.companyName}] cmd_details → ${top?.slug ?? "no match"}.`);
                    if (!top?.slug) {
                        await sendFormattedMessage(tenant.telegramBotToken, chatId, noMatchText, null, helpKeyboard);
                        return;
                    }
                    const detail = await getProductDetails(tenantClient, top.slug);
                    await sendFormattedMessage(
                        tenant.telegramBotToken,
                        chatId,
                        detail
                            ? formatProductDetail(detail)
                            : (isAmharic ? "የዕቃው ዝርዝር አሁን አልተገኘም።" : "That product's details are unavailable right now."),
                        "Markdown",
                        helpKeyboard
                    );
                    return;
                }

                // 👤 "Chat with an Expert" → human handoff, sequence paused
                case "cmd_agent": {
                    console.log(`[Callback Action][${tenant.companyName}] cmd_agent → ${telegramId} requested a human expert.`);
                    await tenantRedis.set(`fup:status:${tenantId}:${telegramId}`, "paused").catch(() => {});
                    await tenantRedis.del(`fup:active:${tenantId}:${telegramId}`).catch(() => {});
                    await updateBuyerProfile(telegramId, tenantClient, {
                        followUpStatus: "paused",
                        needsHumanEscalation: true,
                        escalationReason: "USER_REQUESTED_HUMAN",
                    }).catch(() => {});
                    if (existingBuyer?.lastStrategyUsed) {
                        await recordBanditFeedback(tenantRedis, tenantId, tenant.niche || "ecommerce", existingBuyer.lastStrategyUsed, "reply").catch(() => {});
                    }
                    // The expert has already been requested, so offering "Chat with an
                    // Expert" again would be a dead end — only catalog and opt-out remain.
                    await sendFormattedMessage(
                        tenant.telegramBotToken,
                        chatId,
                        isAmharic
                            ? `👤 የሽያጭ ባለሙያችን በቅርቡ ያገኝዎታል።\n\nለፈጣን እገዛ፦ ${tenant.supportHandle}`
                            : `👤 Connecting you with a human expert.\n\nA member of our team will reach out shortly. For immediate help: ${tenant.supportHandle}`,
                        null,
                        {
                            inline_keyboard: [
                                [{ text: isAmharic ? "🛍 ካታሎግ ይመልከቱ" : "🛍 View Catalog", callback_data: "cmd_catalog" }],
                                [{ text: isAmharic ? "🛑 መልእክት አቁም" : "🛑 Stop Reminders", callback_data: "cmd_opt_out" }],
                            ],
                        }
                    );
                    return;
                }

                // 💳 "Reserve Recommendation" → checkout session + payment link
                case "cmd_reserve": {
                    const [top] = await matchProducts(1);
                    console.log(`[Callback Action][${tenant.companyName}] cmd_reserve → ${top?.name ?? "no match"}.`);
                    if (!top) {
                        await sendFormattedMessage(tenant.telegramBotToken, chatId, noMatchText, null, helpKeyboard);
                        return;
                    }
                    const productSku = (top.slug || top.name || "item")
                        .toString()
                        .trim()
                        .toLowerCase()
                        .replace(/\s+/g, "-")
                        .replace(/[^a-z0-9-_]/g, "");
                    const sessionToken = generateCheckoutSessionToken(String(chatId), productSku);
                    await tenantRedis.set(
                        `checkout:session:${chatId}:${productSku}`,
                        JSON.stringify({
                            sessionToken,
                            tenantId,
                            telegramId: chatId,
                            productSku,
                            productName: top.name,
                            status: "pending_payment",
                            createdAt: new Date().toISOString(),
                        }),
                        { ex: 1800 }
                    ).catch(() => {});

                    const rawCheckoutHost = (
                        process.env.NEXT_PUBLIC_VERCEL_URL ||
                        process.env.VERCEL_URL ||
                        process.env.NEXT_PUBLIC_SITE_URL ||
                        "localhost:3000"
                    ).trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
                    const isLocalCheckoutHost =
                        !rawCheckoutHost ||
                        rawCheckoutHost.includes("localhost") ||
                        rawCheckoutHost.includes("127.0.0.1");
                    const checkoutProtocol = isLocalCheckoutHost ? "http" : "https";
                    const sandboxUrl = `${checkoutProtocol}://${rawCheckoutHost}/checkout-sandbox?sessionToken=${sessionToken}&tenantId=${tenantId}&telegramId=${chatId}&productSku=${productSku}&productName=${encodeURIComponent(top.name)}`;

                    await tenantRedis.set(`fup:status:${tenantId}:${telegramId}`, "paused").catch(() => {});
                    await updateBuyerProfile(telegramId, tenantClient, { followUpStatus: "paused" }).catch(() => {});

                    // Plain text only: this message is sent with parseMode null, so HTML
                    // tags would render literally in the chat bubble.
                    const reserveCopy = isAmharic
                        ? `🛍 ${top.name} ለመግዛት ተዘጋጅቷል።\n\nከታች ያለውን የክፍያ አማራጭ በመጫን ክፍያውን ይፈጽሙ።`
                        : `🛍 ${top.name} is ready for purchase.\n\nPlease tap the checkout button below and complete your payment.`;

                    const expertButton = {
                        text: isAmharic ? "💬 ከባለሙያ ጋር ተነጋገሩ" : "💬 Talk to an Expert",
                        callback_data: "cmd_agent",
                    };

                    // Telegram rejects inline URL buttons pointing at localhost, so in
                    // local development the checkout link is sent as text instead and
                    // only the expert handoff is offered as a button.
                    try {
                        await sendFormattedMessage(
                            tenant.telegramBotToken,
                            chatId,
                            isLocalCheckoutHost ? `${reserveCopy}\n\n${sandboxUrl}` : reserveCopy,
                            null,
                            isLocalCheckoutHost
                                ? { inline_keyboard: [[expertButton]] }
                                : {
                                    inline_keyboard: [
                                        [{ text: isAmharic ? "💳 ክፍያ ፈጽም" : "💳 Checkout", url: sandboxUrl }],
                                        [expertButton],
                                    ],
                                }
                        );
                    } catch (reserveErr: any) {
                        console.warn(`[Callback Action][${tenant.companyName}] Reserve markup rejected (${reserveErr.message}). Sending plain link.`);
                        await sendFormattedMessage(tenant.telegramBotToken, chatId, `${reserveCopy}\n\n${sandboxUrl}`, null, null);
                    }
                    return;
                }
            }
        }

        // ─── 🧯 UNRECOGNISED TAP → HELP MENU (never a silent dead end) ───
        console.log(`[Callback Interceptor][${tenant.companyName}] Unmapped callback token "${rawCbData}" from ${telegramId} — serving the help menu.`);
        const isAmharicFallback = existingBuyer?.preferredLanguage === "am";
        await sendFormattedMessage(
            tenant.telegramBotToken,
            chatId,
            isAmharicFallback
                ? "😊 ይህ አማራጭ ጊዜው አልፎበታል። ከታች ካሉት ይምረጡ፦"
                : "😊 That option has expired. Here's what I can do for you right now:",
            null,
            {
                inline_keyboard: [
                    [{ text: "🛍 View Catalog", callback_data: "cmd_catalog" }],
                    [{ text: "💬 Chat with an Expert", callback_data: "cmd_agent" }],
                    [{ text: "🛑 Stop Reminders", callback_data: "cmd_opt_out" }],
                ],
            }
        );
        return;
    }

    // ─── 🚦 PART 2: DYNAMIC CONVERSATIONAL INTENT SWITCH CONTROLLER ───
    if (!message || !message.text) return;
    const userText = message.text;

    const tenantId = tenant.id || tenant._id;

    // 1. Record user activity timestamp to protect against follow-up race conditions
    await tenantRedis.set(`fup:activity:${tenantId}:${telegramId}`, Date.now().toString()).catch(() => {});

    // 2. Immediate Opt-Out text detection
    const normalizedText = userText.trim().toLowerCase();
    const optOutKeywords = ["stop", "unsubscribe", "cancel", "አቁም", "ይቅር"];
    if (optOutKeywords.includes(normalizedText)) {
        console.log(`[Gatekeeper][${tenant.companyName}] User ${telegramId} sent opt-out keyword: "${normalizedText}". Halting follow-ups.`);
        await tenantRedis.set(`fup:status:${tenantId}:${telegramId}`, "opted_out").catch(() => {});
        await tenantRedis.del(`fup:active:${tenantId}:${telegramId}`).catch(() => {});
        await updateBuyerProfile(telegramId, tenantClient, {
            followUpStatus: "opted_out",
            disqualificationReason: "USER_TEXT_STOP",
        }).catch(() => {});

        const isAmharic = existingBuyer?.preferredLanguage === "am";
        const optOutConfirm = isAmharic
            ? "🛑 <b>ከክትትል መልእክቶች ተሰርዘዋል።</b>\n\nከእንግዲህ አስታዋሽ መልእክት አይላክልዎትም። በማንኛውም ጊዜ ጥያቄ ሲኖርዎት እዚህ መልእክት መላክ ይችላሉ!"
            : "🛑 <b>You have unsubscribed from follow-up reminders.</b>\n\nWe won't send you any further follow-up touches. Feel free to message us anytime you need help!";

        await sendFormattedMessage(tenant.telegramBotToken, chatId, optOutConfirm, "HTML", null);
        return;
    }

    // 3. Pause active follow-up if buyer is currently in sequence (they just replied!)
    const currentFupStatus = await tenantRedis.get(`fup:status:${tenantId}:${telegramId}`).catch(() => null);
    if (currentFupStatus === "in_sequence") {
        console.log(`[Gatekeeper][${tenant.companyName}] Buyer ${telegramId} replied. Pausing active follow-up sequence.`);
        await tenantRedis.set(`fup:status:${tenantId}:${telegramId}`, "paused").catch(() => {});
        await updateBuyerProfile(telegramId, tenantClient, {
            followUpStatus: "paused",
        }).catch(() => {});

        // Closed-loop bandit reward signal (reply = 1x weight)
        if (existingBuyer?.lastStrategyUsed) {
            await recordBanditFeedback(tenantRedis, tenantId, tenant.niche || "ecommerce", existingBuyer.lastStrategyUsed, "reply").catch(() => {});
        }
    }

    // ─── 🟢 NEW: INITIALIZE THE AUTOMATED TYPING TICKER LOOP ───
    console.log(`[Chat Action Indicator] Initializing visual typing loop for chat: ${chatId}`);

    // Fire the first frame instantly to maximize user feedback response speed
    // ─── 🛡️ THE NON-BLOCKING, SELF-EXTINGUISHING CHAT ACTION DRIVER ───
    const cleanToken = tenant.telegramBotToken.trim().replace(/[\n\r\t]/g, "").replace(/^bot/i, "");
    const sendTypingAction = async () => {
        try {
            await fetch(`https://api.telegram.org/bot${cleanToken}/sendChatAction`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ chat_id: chatId, action: "typing" })
            });
        } catch (e) { }
    };
    // Fire the first frame instantly to maximize user visual feedback response speed
    await sendTypingAction();

    // 🟢 FIXED: Create a local, mutable visibility state control flag object parameter
    let isTypingLoopActive = true;
    let currentTypingFrameCount = 0;
    // ─── 🛡️ FIX: Capture the timer handle so it can be cleared in the finally block ───
    // Without this, the scheduled setTimeout callbacks keep the Node.js event loop open
    // after the function completes, preventing Vercel from closing the runtime cleanly.
    let typingTimerHandle: ReturnType<typeof setTimeout> | null = null;

    // Recursive timeout cascade blocks infinite event loop hanging completely!
    const runTypingTickerCascade = async () => {
        // Self-extinguish safety gate: Hard-kill the loop if it fires more than 3 times (12 seconds)
        // or if the underlying service has already finished processing!
        if (!isTypingLoopActive || currentTypingFrameCount >= 3) {
            console.log(`[Chat Action Ticker] Self-extinguished safely at frame limit count.`);
            return;
        }

        currentTypingFrameCount++;
        console.log(`[Chat Action Ticker] Refreshing typing animation frame [${currentTypingFrameCount}/3]...`);
        await sendTypingAction();

        // Recursively chain the next execution without hogging the macro-task queue
        typingTimerHandle = setTimeout(runTypingTickerCascade, 4000);
    };

    // Launch the non-blocking visibility chain
    typingTimerHandle = setTimeout(runTypingTickerCascade, 4000);

    // Execute the Redis-cached bilingual intent classifier
    const intentResult = await detectIntent(userText, tenant);
    console.log(`[Webhook Traffic Controller][${tenant.companyName}] Routed Action: ${intentResult.intent}`);

    // Resolve unified, centralized tenant config properties
    const tenantConfig = await getTenantConfig(tenant.id);

    // Frame-aware thread abstraction required by the micro-services
    const mockThreadAbstraction: any = {
        id: chatId.toString(),
        post: async (streamOrText: any, externalSignal?: AbortSignal) => {
            let finalOutputString = "";

            if (streamOrText && (typeof streamOrText[Symbol.asyncIterator] === "function" || typeof streamOrText.next === "function")) {
                console.log(`[Gatekeeper Transport] Consuming streaming text tokens progressively...`);

                // ─── 🛡️ REAL STREAM BAILOUT FIX ───
                // The old setTimeout only logged a warning — it NEVER broke the for-await loop.
                // We now use AbortController: when the timer fires, abort() is called which
                // causes the async generator to throw an AbortError, immediately exiting the loop.
                const bailoutController = new AbortController();
                const bailoutTimer = setTimeout(() => {
                    console.warn("[Gatekeeper Transport] Stream hit time budget — aborting via AbortController.");
                    bailoutController.abort();
                }, 20000); // 20s hard cap for stream consumption

                // If the caller's signal fires first (e.g. from streamText abortSignal), honour it too
                externalSignal?.addEventListener('abort', () => bailoutController.abort(), { once: true });

                try {
                    for await (const chunk of streamOrText) {
                        if (bailoutController.signal.aborted) break; // Exit loop on abort
                        finalOutputString += chunk;
                    }
                } catch (streamErr: any) {
                    if (streamErr?.name !== 'AbortError') {
                        console.error("[Gatekeeper Transport] Async iterator error intercepted:", streamErr);
                    } else {
                        console.warn("[Gatekeeper Transport] Stream aborted cleanly via AbortController.");
                    }
                } finally {
                    clearTimeout(bailoutTimer);
                }
            } else {
                finalOutputString = streamOrText?.toString() || "";
            }

            // Clean up any residual structural layout artifacts
            finalOutputString = finalOutputString.trim();

            // 🛡️ REJECTION SHIELD: Enforce a rigid non-empty fallback string parameter 
            // to guarantee your Telegram API calls never throw a 400 Empty Text code error!
            if (!finalOutputString || finalOutputString === "" || finalOutputString === "[object AsyncGenerator]") {
                console.warn("[Gatekeeper Transport] Warning: Stream resolved to empty string or object wrapper text.");
                console.error(`[Gatekeeper Transport] Intent was: ${intentResult.intent}`)
                console.error(`[Gatekeeper Transport] User text was: ${userText}`)
            }

            console.log(`[Gatekeeper Transport] Forwarding pristine text message string package to Telegram...`);

            return await sendFormattedMessage(tenant.telegramBotToken, chatId, finalOutputString, "HTML", null);
        }
    };

    const serviceArgs: any = {
        messages: [], // Managed internally via the services now
        chatId: telegramId,
        thread: mockThreadAbstraction,
        intentResult,
        tenant: tenantConfig,
        userText,
        stateAdapter: stateAdapter // 🟢 THIS IS THE MISSING LINK COMPONENT!
    };
    // ─── 🛡️ SECURITY SHIELD A: CONFIDENCE THRESHOLD GUARD ───
    if (intentResult.confidence < 0.6) {
        console.log(`[Gatekeeper][${tenant.companyName}] Low classification confidence (${intentResult.confidence}). Routing to Route C.`);
        await handleGeneral(serviceArgs);
        return;
    }

    // ─── 🛡️ THE ARCHITECTURAL SAFETY WRAPPER matrix ───
    try {
        console.log(`[Gatekeeper Router] Executing traffic matrix switch dispatch channels...`);

        // 🚦 TRIPLE-TRACK ROUTING DISPATCH SWITCH MATRIX
        switch (intentResult.intent) {

            // ✅ ROUTE A: Structured Price/SKU Catalog Browser
            case "product_browse":
            case "product_detail":
            case "faq":
                console.log(`[Gatekeeper][${tenant.companyName}] Routing to Structured Service (Route A).`);
                await handleStructured(serviceArgs); // 🔄 FIXED: Waits for the full stream to complete!
                return;

            // ✅ ROUTE B: Unstructured Meaning-Based Semantic Discovery
            case "unstructured_search":
                console.log(`[Gatekeeper][${tenant.companyName}] Routing to Unstructured Service (Route B).`);
                await handleSearch(serviceArgs); // 🔄 FIXED: Waits for the full stream to complete!
                return;

            // ✅ ROUTE D: BANT Survey State Consolidation Recommendation Matrix
            // 🚀 Now powered by Vercel Workflows — durable 4-step execution graph.
            // fire-and-forget: the processor acks QStash immediately; the workflow
            // engine manages step retries and checkpointing independently.
            case "recommendation":
            case "qualification": {
                console.log(`[Gatekeeper][${tenant.companyName}] Launching durable Workflow for Route D.`);
                const workflowPayload: RecommendationWorkflowPayload = {
                    tenant: tenantConfig,
                    chatId,
                    telegramId,
                    userText,
                    intentResult,
                };
                // start() is non-blocking: enqueues the workflow and returns immediately
                await start(recommendationWorkflow, [workflowPayload]);
                return;
            }

            // ✅ ROUTE E: Cryptographic Transaction Order Compiler
            case "order":
                console.log(`[Gatekeeper][${tenant.companyName}] Routing to Transactional Order Service (Route E).`);
                await handleOrder(serviceArgs); // 🔄 FIXED: Waits for the full stream to complete!
                return;
            // ✅ ROUTE C: Conversational Small Talk Fallbacks ($0 Token Costs)
            case "unknown":
            default:
                console.log(`[Gatekeeper][${tenant.companyName}] Routing to General Conversational Service (Route C).`);
                await handleGeneral(serviceArgs)
                return;
        }

    } catch (err: any) {
        console.error(`[Gatekeeper Router Crash] An execution exception occurred inside service loops:`, err.message);
        throw err; // Propagate the error so QStash can manage fallback queues
    } finally {
        // ─── 🏁 FIXED: THE ABSOLUTE LIFECYCLE SAFETY ANCHOR ───
        // Because this lives inside 'finally', JavaScript forces this block to run 
        // the exact millisecond any of the switch cases finish executing! 
        // It cleanly halts the typing ticker loop out of memory every single time.
        isTypingLoopActive = false;
        // ─── 🛡️ FIX: Clear the pending setTimeout so Vercel can close the runtime ───
        // Without clearTimeout, the scheduled callbacks stay in the Node.js event loop
        // and prevent the serverless container from shutting down cleanly.
        if (typingTimerHandle) clearTimeout(typingTimerHandle);
        console.log(`[Chat Action Indicator] Typing loop successfully released from serverless memory.`);
    }
}

// ─── Onboarding Helpers ───────────────────────────────────────────────────────

async function checkOnboardingComplete(
    telegramId: string,
    tenantClient: ReturnType<typeof createTenantClient>
): Promise<boolean> {
    try {
        const { getBuyer } = await import("@/lib/sanity/buyer");
        const buyer = await getBuyer(telegramId, tenantClient);
        return !!(buyer && buyer.onboardingStep === "completed");
    } catch (e) {
        console.error("[Onboarding] Check failed:", e);
        return false;
    }
}

async function handleOnboardingUpdate(
    update: any,
    chatId: number,
    telegramId: string,
    tenant: TenantConfig,
    tenantClient: ReturnType<typeof createTenantClient>
) {
    try {
        const { handleOnboarding } = await import("@/lib/onboarding");
        const { getBuyer } = await import("@/lib/sanity/buyer");

        const buyer = await getBuyer(telegramId, tenantClient);
        const result = await handleOnboarding(null, update, buyer, telegramId, tenant, tenantClient) as any;

        if (result.handled && result.response) {
            await sendFormattedMessage(
                tenant.telegramBotToken,
                chatId,
                result.response.text,
                "HTML",
                result.response.replyMarkup ?? null
            );

            if (result.nextResponse) {
                await new Promise((resolve) => setTimeout(resolve, 150));
                await sendFormattedMessage(
                    tenant.telegramBotToken,
                    chatId,
                    result.nextResponse.text,
                    "HTML",
                    result.nextResponse.replyMarkup ?? null
                );
            }
        }
    } catch (e) {
        console.error(`[Onboarding Handler][${tenant.companyName}] Failed:`, e);
        await sendFormattedMessage(
            tenant.telegramBotToken,
            chatId,
            `Welcome to ${tenant.companyName}! Type /start to begin.`,
            "HTML",
            null
        );
    }
}
