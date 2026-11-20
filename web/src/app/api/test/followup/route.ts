// web/src/app/api/test/followup/route.ts
import { NextRequest, NextResponse } from "next/server";
import { getFollowUpCapabilities } from "@/lib/followup/tier";
import {
  executePreFlightGate,
  recordAttentionTouch,
  checkAttentionBudget,
} from "@/lib/followup/safety";
import { getCuratedTemplate } from "@/lib/followup/templates";
import { calculateFollowUpDelayHours } from "@/lib/followup/timing";
import { selectFollowUpStrategy } from "@/lib/followup/strategy";
import { generateAiFollowUpMessage } from "@/lib/followup/generator";
import { verifyPaymentStatusDeep } from "@/lib/followup/payment";
import {
  selectAdaptiveStrategy,
  recordBanditFeedback,
  recordBanditImpression,
} from "@/lib/followup/bandit";
import { evaluateHumanEscalation } from "@/lib/followup/escalation";
import {
  checkDormantReactivationEligibility,
  getDormantReactivationMessage,
} from "@/lib/followup/reactivation";
import type { TenantConfig } from "@/types/tenant";

// Mock In-Memory Redis client to simulate Upstash Redis in sandbox tests
class MockRedis {
  private store = new Map<string, any>();

  async get(key: string) {
    return this.store.get(key) ?? null;
  }
  async set(key: string, val: any, opts?: any) {
    this.store.set(key, val);
    return "OK";
  }
  async del(key: string) {
    this.store.delete(key);
    return 1;
  }
  async incr(key: string) {
    const val = (this.store.get(key) ?? 0) + 1;
    this.store.set(key, val);
    return val;
  }
  async expire(key: string, seconds: number) {
    return 1;
  }
  async keys(pattern: string) {
    const regex = new RegExp("^" + pattern.replace(/\*/g, ".*") + "$");
    const matched: string[] = [];
    for (const k of this.store.keys()) {
      if (regex.test(k)) matched.push(k);
    }
    return matched;
  }
}

export async function GET(request: NextRequest) {
  const results: Record<string, any> = {};

  // Mock Tenant with Basic Tier
  const mockBasicTenant: TenantConfig = {
    _id: "tenant-demo-1",
    id: "tenant-demo-1",
    companyName: "Aligoo Shoes",
    subdomain: "aligoo-shoes",
    niche: "ecommerce",
    supportHandle: "@aligoo_support",
    telegramBotToken: "mock_token",
    telegramWebhookSecret: "mock_secret",
    projectId: "demo-proj",
    dataset: "production",
    sanityApiToken: "mock_token",
    redisUrl: "mock_url",
    redisToken: "mock_token",
    qstashToken: "mock_token",
    qstashTopicId: "mock_topic",
    qstashCurrentSigningKey: "mock_key",
    qstashNextSigningKey: "mock_key",
    contextSlug: "sales-agent",
    globalContextFilter: '_type in ["product"]',
    dailyMessageLimit: 1000,
    monthlyAiTokenLimit: 1000000,
    currentMonthTokens: 0,
    monthlyAiCostLimit: 100,
    maxMemoryLimit: 5,
    status: "active",
    enableInsightsDashboard: true,
    followUpTier: "basic",
  };

  // Mock Tenant with Medium Tier (Intelligent)
  const mockMediumTenant: TenantConfig = {
    ...mockBasicTenant,
    _id: "tenant-demo-2",
    id: "tenant-demo-2",
    followUpTier: "medium",
    followUpCustomBudget: 3,
  };

  // Mock Tenant with Premium Tier (Adaptive & HITL)
  const mockPremiumTenant: TenantConfig = {
    ...mockMediumTenant,
    _id: "tenant-demo-3",
    id: "tenant-demo-3",
    followUpTier: "premium",
    followUpCustomBudget: 4,
    niche: "ecommerce",
  };

  const redis = new MockRedis();
  const testTelegramId = "987654321";
  const tenantId = mockBasicTenant.id;

  // ─── CHECKPOINT 1: TIER RESOLUTION & INITIALIZATION ───
  const basicCaps = getFollowUpCapabilities(mockBasicTenant);
  const mediumCaps = getFollowUpCapabilities(mockMediumTenant);
  const premiumCaps = getFollowUpCapabilities(mockPremiumTenant);

  results["checkpoint_1_tier_capabilities"] = {
    basic: {
      tier: basicCaps.tier,
      maxTouches: basicCaps.maxTouches,
      allowAiGeneration: basicCaps.allowAiGeneration,
      dynamicIntervals: basicCaps.dynamicIntervals,
    },
    medium: {
      tier: mediumCaps.tier,
      maxTouches: mediumCaps.maxTouches,
      allowAiGeneration: mediumCaps.allowAiGeneration,
      dynamicIntervals: mediumCaps.dynamicIntervals,
    },
    premium: {
      tier: premiumCaps.tier,
      maxTouches: premiumCaps.maxTouches,
      humanEscalationAlert: premiumCaps.humanEscalationAlert,
      bilingualAi: premiumCaps.bilingualAi,
    },
    pass:
      basicCaps.tier === "basic" &&
      !basicCaps.allowAiGeneration &&
      mediumCaps.tier === "medium" &&
      mediumCaps.allowAiGeneration &&
      mediumCaps.dynamicIntervals &&
      premiumCaps.tier === "premium" &&
      premiumCaps.humanEscalationAlert,
  };

  // Simulate user qualification state
  const mockBuyer = {
    telegramId: testTelegramId,
    firstName: "Abebe",
    coreNeed: "Running Shoes",
    leadScore: 100,
    qualificationStage: "fully_qualified",
    followUpStatus: "in_sequence",
    preferredLanguage: "en",
    budgetRange: "UNDER_50K",
  };

  // ─── CHECKPOINT 2: PRE-FLIGHT SAFETY GATE (PASS & SEND TOUCH 1) ───
  const fiveHoursAgo = Date.now() - 5 * 60 * 60 * 1000;
  await redis.set(`fup:activity:${tenantId}:${testTelegramId}`, fiveHoursAgo);
  await redis.set(`fup:status:${tenantId}:${testTelegramId}`, "in_sequence");

  const preFlight1 = await executePreFlightGate(redis, mockBasicTenant, testTelegramId, mockBuyer, 1, {
    bypassQuietHours: true,
  });
  const templateTouch1 = getCuratedTemplate(mockBasicTenant, mockBuyer, "VALUE_ADD", 1);
  await recordAttentionTouch(redis, tenantId, testTelegramId);
  const budgetAfterTouch1 = await checkAttentionBudget(redis, tenantId, testTelegramId, basicCaps.weeklyAttentionBudget);

  results["checkpoint_2_touch1_dispatch"] = {
    gateResult: preFlight1,
    templateGenerated: {
      strategy: templateTouch1.strategy,
      hasText: templateTouch1.text.includes("Running Shoes"),
      hasButtons: Boolean(templateTouch1.replyMarkup?.inline_keyboard?.length),
    },
    attentionTokensUsed: budgetAfterTouch1.currentCount,
    pass: preFlight1.canSend && templateTouch1.strategy === "VALUE_ADD" && budgetAfterTouch1.currentCount === 1,
  };

  // ─── CHECKPOINT 3: EVENT-DRIVEN PREEMPTION (USER REPLIES) ───
  const tenMinutesAgo = Date.now() - 10 * 60 * 1000;
  await redis.set(`fup:activity:${tenantId}:${testTelegramId}`, tenMinutesAgo);
  await redis.set(`fup:status:${tenantId}:${testTelegramId}`, "paused");

  const preFlightAfterReply = await executePreFlightGate(redis, mockBasicTenant, testTelegramId, mockBuyer, 2);
  results["checkpoint_3_reply_pause_preemption"] = {
    statusInRedis: await redis.get(`fup:status:${tenantId}:${testTelegramId}`),
    gateResult: preFlightAfterReply,
    safelyHalted: !preFlightAfterReply.canSend,
    reason: preFlightAfterReply.reason,
    pass:
      !preFlightAfterReply.canSend &&
      (preFlightAfterReply.reason === "RECENT_USER_ACTIVITY" ||
        preFlightAfterReply.reason === "DISQUALIFIED_OR_OPTED_OUT"),
  };

  // ─── CHECKPOINT 4: PAYMENT VERIFICATION PREEMPTION (USER PAID) ───
  await redis.set(`fup:status:${tenantId}:${testTelegramId}`, "converted");
  await redis.set(`fup:paid:${tenantId}:${testTelegramId}`, "true");

  const preFlightAfterPayment = await executePreFlightGate(redis, mockBasicTenant, testTelegramId, mockBuyer, 2);
  results["checkpoint_4_payment_confirmed_preemption"] = {
    gateResult: preFlightAfterPayment,
    safelyHalted: !preFlightAfterPayment.canSend,
    reason: preFlightAfterPayment.reason,
    pass: !preFlightAfterPayment.canSend && preFlightAfterPayment.reason === "ALREADY_PAID",
  };

  // ─── CHECKPOINT 5: OPT-OUT PREEMPTION (USER SAYS STOP) ───
  await redis.set(`fup:status:${tenantId}:${testTelegramId}`, "opted_out");
  const preFlightAfterOptOut = await executePreFlightGate(redis, mockBasicTenant, testTelegramId, mockBuyer, 2);
  const templateOptOut = getCuratedTemplate(mockBasicTenant, mockBuyer, "GENTLE_BREAKUP", 3);

  results["checkpoint_5_opt_out_preemption"] = {
    gateResult: preFlightAfterOptOut,
    safelyHalted: !preFlightAfterOptOut.canSend,
    reason: preFlightAfterOptOut.reason,
    breakupTemplateAvailable: templateOptOut.strategy === "GENTLE_BREAKUP",
    pass: !preFlightAfterOptOut.canSend && preFlightAfterOptOut.reason === "DISQUALIFIED_OR_OPTED_OUT",
  };

  // ─── CHECKPOINT 6: ATTENTION BUDGET ENFORCEMENT ───
  await recordAttentionTouch(redis, tenantId, testTelegramId);
  const budgetCheck = await checkAttentionBudget(redis, tenantId, testTelegramId, basicCaps.weeklyAttentionBudget);
  results["checkpoint_6_attention_budget_exhaustion"] = {
    currentTokens: budgetCheck.currentCount,
    maxBudget: basicCaps.weeklyAttentionBudget,
    budgetAllowed: budgetCheck.allowed,
    pass: !budgetCheck.allowed && budgetCheck.currentCount >= basicCaps.weeklyAttentionBudget,
  };

  // ════════════════════════════════════════════════════════════════════════════
  // 🚀 PHASE 2 INTELLIGENT CHECKPOINTS
  // ════════════════════════════════════════════════════════════════════════════

  // ─── CHECKPOINT 7: DYNAMIC TIMING CADENCE ENGINE ───
  const hotDelayTouch1 = calculateFollowUpDelayHours(100, 1, true);
  const hotDelayTouch2 = calculateFollowUpDelayHours(100, 2, true);
  const warmDelayTouch1 = calculateFollowUpDelayHours(65, 1, true);
  const basicDelayTouch1 = calculateFollowUpDelayHours(100, 1, false);

  results["checkpoint_7_dynamic_cadence"] = {
    hotLeadDelayTouch1: `${hotDelayTouch1}h`,
    hotLeadDelayTouch2: `${hotDelayTouch2}h`,
    warmLeadDelayTouch1: `${warmDelayTouch1}h`,
    basicFixedDelayTouch1: `${basicDelayTouch1}h`,
    pass:
      hotDelayTouch1 === 12 &&
      hotDelayTouch2 === 24 &&
      warmDelayTouch1 === 24 &&
      basicDelayTouch1 === 24,
  };

  // ─── CHECKPOINT 8: INTELLIGENT STRATEGY PROGRESSION ───
  const strategyTouch1 = selectFollowUpStrategy({ touchNumber: 1, coreNeed: "Running Shoes" }, mediumCaps);
  const strategyTouch2Objection = selectFollowUpStrategy(
    { touchNumber: 2, coreNeed: "Running Shoes", budgetRange: "UNDER_50K" },
    mediumCaps
  );
  const strategyTouch2Urgency = selectFollowUpStrategy(
    { touchNumber: 2, coreNeed: "Running Shoes", leadScore: 90 },
    mediumCaps
  );
  const strategyTouch3 = selectFollowUpStrategy({ touchNumber: 3, coreNeed: "Running Shoes" }, mediumCaps);

  results["checkpoint_8_strategy_progression"] = {
    touch1: strategyTouch1,
    touch2Objection: strategyTouch2Objection,
    touch2Urgency: strategyTouch2Urgency,
    touch3Breakup: strategyTouch3,
    pass:
      strategyTouch1 === "VALUE_ADD" &&
      strategyTouch2Objection === "OBJECTION_RESOLVER" &&
      strategyTouch2Urgency === "INVENTORY_URGENCY" &&
      strategyTouch3 === "GENTLE_BREAKUP",
  };

  // ─── CHECKPOINT 9: AI MESSAGE GENERATION & GROUNDING WITH FALLBACK ───
  const aiMessage = await generateAiFollowUpMessage(
    mockMediumTenant,
    mockBuyer,
    "OBJECTION_RESOLVER",
    2,
    false
  );

  results["checkpoint_9_ai_generation_and_fallback"] = {
    strategy: aiMessage.strategy,
    hasMessageText: Boolean(aiMessage.text && aiMessage.text.length > 10),
    buttonCount: aiMessage.replyMarkup?.inline_keyboard?.length ?? 0,
    hasOptOutButton: Boolean(
      aiMessage.replyMarkup?.inline_keyboard?.some((row) =>
        row.some((btn) => btn.callback_data === "cmd_opt_out")
      )
    ),
    pass:
      Boolean(aiMessage.text && aiMessage.text.length > 10) &&
      aiMessage.strategy === "OBJECTION_RESOLVER" &&
      Boolean(
        aiMessage.replyMarkup?.inline_keyboard?.some((row) =>
          row.some((btn) => btn.callback_data === "cmd_opt_out")
        )
      ),
  };

  // ─── CHECKPOINT 10: REAL-TIME DEEP PAYMENT VERIFICATION BRIDGE ───
  const sessionCacheKey = `checkout:session:${testTelegramId}:running-shoes`;
  await redis.set(
    sessionCacheKey,
    JSON.stringify({
      telegramId: testTelegramId,
      productSku: "running-shoes",
      productName: "Air Zoom Running Shoes",
      paymentStatus: "VERIFIED_PAID",
      amountPaid: 3200,
      orderRef: "ORD-998822",
    })
  );

  const deepPaymentResult = await verifyPaymentStatusDeep(redis, mockMediumTenant, testTelegramId);
  const statusAfterDeepVerify = await redis.get(`fup:status:${mockMediumTenant.id}:${testTelegramId}`);

  results["checkpoint_10_deep_payment_verification"] = {
    paymentVerified: deepPaymentResult.verified,
    source: deepPaymentResult.source,
    orderRef: deepPaymentResult.orderRef,
    reconciledStatusInRedis: statusAfterDeepVerify,
    pass:
      deepPaymentResult.verified &&
      deepPaymentResult.source === "redis_session" &&
      statusAfterDeepVerify === "converted",
  };

  // ════════════════════════════════════════════════════════════════════════════
  // 🌟 PHASE 3 ADAPTIVE & RELATIONSHIP INTELLIGENCE CHECKPOINTS
  // ════════════════════════════════════════════════════════════════════════════

  // ─── CHECKPOINT 11: CONTEXTUAL MULTI-ARMED BANDIT (SELF-ORGANIZING LEARNING) ───
  // Simulate previous conversions for INVENTORY_URGENCY in ecommerce
  await redis.set(`fup:bandit:${mockPremiumTenant.id}:ecommerce:INVENTORY_URGENCY:conv`, 8);
  await redis.set(`fup:bandit:${mockPremiumTenant.id}:ecommerce:INVENTORY_URGENCY:imp`, 10);
  await redis.set(`fup:bandit:${mockPremiumTenant.id}:ecommerce:VALUE_ADD:imp`, 10);

  const banditSelection = await selectAdaptiveStrategy(
    redis,
    mockPremiumTenant.id,
    "ecommerce",
    ["VALUE_ADD", "INVENTORY_URGENCY", "SOCIAL_PROOF"],
    0.0 // Force 100% exploitation to deterministically assert bandit ranking
  );

  results["checkpoint_11_multi_armed_bandit"] = {
    niche: "ecommerce",
    selectedStrategy: banditSelection.strategy,
    mode: banditSelection.mode,
    pass: banditSelection.strategy === "INVENTORY_URGENCY" && banditSelection.mode === "exploit",
  };

  // ─── CHECKPOINT 12: HUMAN-IN-THE-LOOP (HITL) ESCALATION FOR ELITE LEADS ───
  const eliteBuyer = {
    telegramId: "555111222",
    firstName: "Bethlehem",
    leadScore: 95, // High intent buyer
    coreNeed: "Enterprise Software License",
  };

  const escalationTouch2 = await evaluateHumanEscalation(mockPremiumTenant, eliteBuyer, 2);
  const nonEscalationTouch1 = await evaluateHumanEscalation(mockPremiumTenant, eliteBuyer, 1);

  results["checkpoint_12_hitl_escalation"] = {
    eliteLeadScore: eliteBuyer.leadScore,
    touch1ShouldEscalate: nonEscalationTouch1.shouldEscalate,
    touch2ShouldEscalate: escalationTouch2.shouldEscalate,
    escalationReason: escalationTouch2.reason,
    pass: !nonEscalationTouch1.shouldEscalate && escalationTouch2.shouldEscalate,
  };

  // ─── CHECKPOINT 13: DORMANT STOCK REACTIVATION ENGINE ───
  // 1. Ineligible buyer: Active in sequence
  const activeBuyerCheck = checkDormantReactivationEligibility({
    followUpStatus: "in_sequence",
  });

  // 2. Ineligible buyer: Exhausted but cool-down not met (only 5 days elapsed)
  const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
  const recentExhaustedCheck = checkDormantReactivationEligibility({
    followUpStatus: "exhausted",
    lastFollowUpSentAt: fiveDaysAgo,
    dormantReactivationCount: 0,
  });

  // 3. Eligible buyer: Exhausted 35 days ago
  const thirtyFiveDaysAgo = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000).toISOString();
  const eligibleDormantCheck = checkDormantReactivationEligibility({
    followUpStatus: "exhausted",
    lastFollowUpSentAt: thirtyFiveDaysAgo,
    dormantReactivationCount: 0,
  });

  const reactivationMessage = getDormantReactivationMessage(mockPremiumTenant, {
    firstName: "Abebe",
    coreNeed: "Running Shoes",
  });

  results["checkpoint_13_dormant_reactivation"] = {
    activeBuyerEligible: activeBuyerCheck.eligible,
    recentExhaustedEligible: recentExhaustedCheck.eligible,
    dormantEligible: eligibleDormantCheck.eligible,
    reactivationTextGenerated: Boolean(reactivationMessage.text.includes("Running Shoes")),
    pass:
      !activeBuyerCheck.eligible &&
      !recentExhaustedCheck.eligible &&
      eligibleDormantCheck.eligible &&
      Boolean(reactivationMessage.text.includes("Running Shoes")),
  };

  // ─── SUMMARY EVALUATION ───
  const allPassed = Object.values(results).every((r) => r.pass === true);

  return NextResponse.json({
    status: allPassed ? "ALL_CHECKPOINTS_PASSED" : "FAILED",
    phase: "Phase 3 (Adaptive / Premium Tier) Complete",
    summary: "Follow-Up Subsystem Phase 1, Phase 2 & Phase 3 Full Verification Suite",
    results,
  });
}
