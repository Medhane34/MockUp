// web/src/workflows/followup.ts
//
// ─── 🚀 DURABLE FOLLOW-UP STATE MACHINE WORKFLOW ──────────────────────────
// Manages the autonomous, durable lifecycle of a qualified buyer nurture sequence.
// Features:
// - Durable sleep steps resilient to function timeouts and server restarts.
// - Atomic Pre-Flight safety gate before every dispatch.
// - Event-driven preemption (halts on user reply, payment, or opt-out).
// - Multi-tenant tier capability governance.
// - Zero-spam weekly attention budget tracking.

import { sleep } from "workflow";
import { createTenantRedisClient } from "@/lib/upstash";
import { createTenantWriteClient } from "@/sanity/client";
import { updateBuyerProfile } from "@/lib/sanity/buyer";
import { sendFormattedMessage } from "@/lib/telegram/format";
import { getFollowUpCapabilities } from "@/lib/followup/tier";
import { executePreFlightGate, recordAttentionTouch } from "@/lib/followup/safety";
import { getCuratedTemplate } from "@/lib/followup/templates";
import { calculateFollowUpDelayHours } from "@/lib/followup/timing";
import { selectFollowUpStrategy } from "@/lib/followup/strategy";
import { generateAiFollowUpMessage } from "@/lib/followup/generator";
import { evaluateHumanEscalation } from "@/lib/followup/escalation";
import { selectAdaptiveStrategy, recordBanditImpression } from "@/lib/followup/bandit";
import type {
  FollowUpWorkflowPayload,
  FollowUpStrategy,
  PreFlightCheckResult,
} from "@/lib/followup/types";

// Cadence is handled by calculateFollowUpDelayHours() with dynamic/fixed switching per tier.

// ─── DURABLE WORKFLOW ENTRY POINT ─────────────────────────────────────────
export async function followUpWorkflow(payload: FollowUpWorkflowPayload) {
  "use workflow";

  const { tenant, telegramId, chatId } = payload;
  const capabilities = getFollowUpCapabilities(tenant);

  if (!capabilities.enabled) {
    console.log(
      `[Follow-Up Workflow][${tenant.companyName}] Follow-up engine is disabled for tier: ${capabilities.tier}. Aborting.`
    );
    return;
  }

  console.log(
    `[Follow-Up Workflow][${tenant.companyName}] Initializing durable sequence for buyer ${telegramId} (Tier: ${capabilities.tier})`
  );

  // Step 1: Initialize Sequence State (Sanity + Redis)
  const initialized = await initializeSequence(payload);
  if (!initialized) return;

  const totalTouches = capabilities.maxTouches;

  // Touch Execution Loop
  for (let touchIndex = 1; touchIndex <= totalTouches; touchIndex++) {
    // Determine wait duration before this touch:
    // - If testDelaySeconds is provided (live test mode), use it directly in seconds format.
    // - Otherwise use the dynamic/fixed cadence engine (hours).
    let delayString: `${number}s` | `${number}h`;
    if (payload.testDelaySeconds && payload.testDelaySeconds > 0) {
      delayString = `${payload.testDelaySeconds}s`;
    } else {
      const delayHours = calculateFollowUpDelayHours(
        payload.buyer?.leadScore ?? 50,
        touchIndex,
        capabilities.dynamicIntervals
      );
      delayString = `${delayHours}h`;
    }

    console.log(
      `[Follow-Up Workflow][${tenant.companyName}] Entering durable sleep (${delayString}) before Touch ${touchIndex}/${totalTouches} (Dynamic=${capabilities.dynamicIntervals}, TestMode=${Boolean(payload.testDelaySeconds)})`
    );

    // Durable sleep: Safe across serverless lifecycle & function instances.
    // `sleep()` from the Workflow SDK suspends execution without billing compute
    // and resumes after the interval (Local World in dev, Vercel World in prod).
    await sleep(delayString);

    // Step 2: Atomic Pre-Flight Gatekeeper
    const gateResult: PreFlightCheckResult = await runPreFlightCheck(
      payload,
      touchIndex
    );

    if (!gateResult.canSend) {
      console.log(
        `[Follow-Up Workflow][${tenant.companyName}] Pre-flight gate halted Touch ${touchIndex}. Reason: ${gateResult.reason}`
      );
      // Clean up and terminate sequence
      await handlePreFlightRejection(payload, gateResult);
      return;
    }

    // Step 2b: Human-in-the-Loop Escalation Check (Premium Tier)
    if (capabilities.humanEscalationAlert) {
      const escalated = await checkHumanEscalationStep(payload, touchIndex);
      if (escalated) {
        console.log(
          `[Follow-Up Workflow][${tenant.companyName}] 🚨 Lead escalated to human sales rep. Terminating automated workflow.`
        );
        return;
      }
    }

    // Step 3: Dispatch Curated Touch via Telegram Transport
    await dispatchTouchMessage(payload, touchIndex);
  }

  // Step 4: Finalize Sequence -> Move to Dormant (Exhausted)
  await finalizeSequenceAsExhausted(payload);
}

// ─── STEP 1: INITIALIZE SEQUENCE ──────────────────────────────────────────
async function initializeSequence(payload: FollowUpWorkflowPayload): Promise<boolean> {
  "use step";

  const { tenant, telegramId } = payload;
  const tenantId = tenant.id || tenant._id;
  const tenantRedis = createTenantRedisClient(tenant);
  const writeClient = createTenantWriteClient(tenant);

  const activeLockKey = `fup:active:${tenantId}:${telegramId}`;
  const statusKey = `fup:status:${tenantId}:${telegramId}`;

  // Check if a sequence is already actively running for this buyer
  const existingActive = await tenantRedis.get(activeLockKey);
  if (existingActive) {
    console.log(
      `[Follow-Up Step 1][${tenant.companyName}] Active sequence already exists for ${telegramId}. Skipping.`
    );
    return false;
  }

  // Set active workflow lock and initial status in Redis
  await tenantRedis.set(activeLockKey, "running", { ex: 30 * 24 * 60 * 60 }); // 30 days lock
  await tenantRedis.set(statusKey, "in_sequence", { ex: 30 * 24 * 60 * 60 });

  // Update Sanity Buyer Profile
  await updateBuyerProfile(telegramId, writeClient, {
    followUpStatus: "in_sequence",
    followUpTouchCount: 0,
    nextFollowUpScheduledAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  }).catch((err: any) =>
    console.warn(`[Follow-Up Step 1] Failed to update Sanity buyer status: ${err.message}`)
  );

  return true;
}

// ─── STEP 2: RUN PRE-FLIGHT GATE ──────────────────────────────────────────
async function runPreFlightCheck(
  payload: FollowUpWorkflowPayload,
  touchNumber: number
): Promise<PreFlightCheckResult> {
  "use step";

  const { tenant, telegramId, buyer } = payload;
  const tenantRedis = createTenantRedisClient(tenant);
  const writeClient = createTenantWriteClient(tenant);

  return executePreFlightGate(tenantRedis, tenant, telegramId, buyer, touchNumber, {
    tenantClient: writeClient,
    // Live tests use short timers so they can be run at any hour of the day.
    bypassQuietHours: Boolean(payload.testDelaySeconds),
  });
}

// ─── STEP 2b: HUMAN-IN-THE-LOOP ESCALATION CHECK ──────────────────────────
async function checkHumanEscalationStep(
  payload: FollowUpWorkflowPayload,
  touchNumber: number
): Promise<boolean> {
  "use step";

  const { tenant, buyer } = payload;
  const writeClient = createTenantWriteClient(tenant);
  const result = await evaluateHumanEscalation(tenant, buyer, touchNumber, writeClient);
  return result.shouldEscalate;
}

// ─── STEP 3: DISPATCH TOUCH MESSAGE ───────────────────────────────────────
async function dispatchTouchMessage(
  payload: FollowUpWorkflowPayload,
  touchNumber: number
) {
  "use step";

  const { tenant, telegramId, chatId, buyer } = payload;
  const tenantId = tenant.id || tenant._id;
  const tenantRedis = createTenantRedisClient(tenant);
  const writeClient = createTenantWriteClient(tenant);
  const capabilities = getFollowUpCapabilities(tenant);

  // Strategy mapping: Premium tier uses Multi-Armed Bandit (80/20 explore/exploit); Medium uses Heuristic
  let strategy: FollowUpStrategy;
  if (capabilities.tier === "premium") {
    const banditResult = await selectAdaptiveStrategy(
      tenantRedis,
      tenantId,
      tenant.niche || "ecommerce",
      capabilities.availableStrategies
    );
    strategy = banditResult.strategy;
    await recordBanditImpression(tenantRedis, tenantId, tenant.niche || "ecommerce", strategy);
  } else {
    strategy = selectFollowUpStrategy(
      {
        leadScore: buyer?.leadScore ?? 50,
        coreNeed: buyer?.coreNeed,
        budgetRange: buyer?.budgetRange,
        touchNumber,
      },
      capabilities
    );
  }

  // Generate copy: Generative AI (Phase 2 Medium/Premium) or Curated Template (Phase 1 Basic)
  const messagePayload = capabilities.allowAiGeneration
    ? await generateAiFollowUpMessage(
        tenant,
        buyer,
        strategy,
        touchNumber,
        capabilities.bilingualAi
      )
    : getCuratedTemplate(tenant, buyer, strategy, touchNumber);

  // Dispatch to Telegram Bot
  await sendFormattedMessage(
    tenant.telegramBotToken,
    chatId,
    messagePayload.text,
    "Markdown",
    messagePayload.replyMarkup
  );

  // Record attention touch in Redis token bucket
  await recordAttentionTouch(tenantRedis, tenantId, telegramId);

  // Update Sanity Buyer Record with intelligent dynamic interval
  const nextIntervalHours = calculateFollowUpDelayHours(
    buyer?.leadScore ?? 50,
    touchNumber + 1,
    capabilities.dynamicIntervals
  );
  const nextScheduledAt =
    touchNumber < capabilities.maxTouches
      ? new Date(Date.now() + nextIntervalHours * 60 * 60 * 1000).toISOString()
      : undefined;

  await updateBuyerProfile(telegramId, writeClient, {
    followUpStatus: touchNumber >= capabilities.maxTouches ? "exhausted" : "in_sequence",
    followUpTouchCount: touchNumber,
    lastFollowUpSentAt: new Date().toISOString(),
    nextFollowUpScheduledAt: nextScheduledAt,
    lastStrategyUsed: strategy,
  }).catch((err: any) =>
    console.warn(`[Follow-Up Step 3] Failed to commit touch ${touchNumber} to Sanity: ${err.message}`)
  );

  console.log(
    `[Follow-Up Step 3][${tenant.companyName}] ✅ Touch ${touchNumber} (${strategy}, AI=${capabilities.allowAiGeneration}) dispatched to ${telegramId}`
  );
}

// ─── STEP 4: PRE-FLIGHT REJECTION HANDLER ──────────────────────────────────
async function handlePreFlightRejection(
  payload: FollowUpWorkflowPayload,
  rejection: PreFlightCheckResult
) {
  "use step";

  const { tenant, telegramId } = payload;
  const tenantId = tenant.id || tenant._id;
  const tenantRedis = createTenantRedisClient(tenant);
  const writeClient = createTenantWriteClient(tenant);

  const activeLockKey = `fup:active:${tenantId}:${telegramId}`;
  await tenantRedis.del(activeLockKey);

  let newStatus: string = "paused";
  if (rejection.reason === "ALREADY_PAID") newStatus = "converted";
  if (rejection.reason === "DISQUALIFIED_OR_OPTED_OUT") newStatus = "opted_out";
  if (rejection.reason === "MAX_TOUCHES_REACHED") newStatus = "exhausted";

  await updateBuyerProfile(telegramId, writeClient, {
    followUpStatus: newStatus,
    disqualificationReason: rejection.reason,
  }).catch(() => {});

  console.log(
    `[Follow-Up][${tenant.companyName}] Sequence halted for ${telegramId} with status=${newStatus}`
  );
}

// ─── STEP 5: FINALIZE AS EXHAUSTED ─────────────────────────────────────────
async function finalizeSequenceAsExhausted(payload: FollowUpWorkflowPayload) {
  "use step";

  const { tenant, telegramId } = payload;
  const tenantId = tenant.id || tenant._id;
  const tenantRedis = createTenantRedisClient(tenant);
  const writeClient = createTenantWriteClient(tenant);

  const activeLockKey = `fup:active:${tenantId}:${telegramId}`;
  const statusKey = `fup:status:${tenantId}:${telegramId}`;

  await tenantRedis.del(activeLockKey);
  await tenantRedis.set(statusKey, "exhausted", { ex: 30 * 24 * 60 * 60 });

  await updateBuyerProfile(telegramId, writeClient, {
    followUpStatus: "exhausted",
  }).catch(() => {});

  console.log(
    `[Follow-Up][${tenant.companyName}] Sequence completed. Buyer ${telegramId} transitioned to Dormant (Exhausted).`
  );
}
