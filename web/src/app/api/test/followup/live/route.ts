// web/src/app/api/test/followup/live/route.ts
//
// ─── 🧪 REAL-WORLD LIVE FOLLOW-UP TEST TRIGGER ────────────────────────────
// Triggers a real durable follow-up workflow against a real Telegram bot,
// real Sanity buyer, and real Redis instance — with short test timers to
// verify delivery end-to-end.
//
// ⚠️  TEST USE ONLY — Never expose this route in production without auth.
//
// Query params:
//   tier        → "basic" | "medium" | "premium"  (overrides tenant Sanity setting)
//   delay       → seconds to wait between touches  (default: 30)
//   tenantId    → Sanity tenant _id  (required)
//   telegramId  → buyer's Telegram user ID  (required)
//   reset       → "true" to clear all follow-up state before triggering
//   leadScore   → optional 0–100 override for this run only (used to exercise
//                 premium HITL escalation, which needs a high-intent lead)
//
// Example:
//   GET /api/test/followup/live?tier=basic&delay=30&tenantId=abc&telegramId=12345&reset=true

import { NextRequest, NextResponse } from "next/server";
import { getTenantConfig } from "@/lib/tenant";
import { createTenantRedisClient } from "@/lib/upstash";
import { createTenantWriteClient } from "@/sanity/client";
import { getBuyer } from "@/lib/sanity/buyer";
import { updateBuyerProfile } from "@/lib/sanity/buyer";
import { start } from "workflow/api";
import { followUpWorkflow } from "@/workflows/followup";
import type { FollowUpTier } from "@/types/tenant";

// ─── SAFETY: Block this route completely in production ─────────────────────
const ALLOWED_ENVS = ["development", "preview"];
const isAllowed =
  !process.env.VERCEL_ENV || ALLOWED_ENVS.includes(process.env.VERCEL_ENV ?? "");

export async function GET(request: NextRequest) {
  if (!isAllowed) {
    return NextResponse.json(
      { error: "🔒 Live test endpoint is disabled in production." },
      { status: 403 }
    );
  }

  const { searchParams } = new URL(request.url);
  const tenantId = searchParams.get("tenantId");
  const telegramId = searchParams.get("telegramId");
  const tier = (searchParams.get("tier") || "basic") as FollowUpTier;
  const delay = parseInt(searchParams.get("delay") || "30", 10);
  const shouldReset = searchParams.get("reset") === "true";
  const leadScoreOverrideRaw = searchParams.get("leadScore");
  const leadScoreOverride = leadScoreOverrideRaw === null ? undefined : Number(leadScoreOverrideRaw);

  // ─── Validate required params ───────────────────────────────────────────
  if (!tenantId || !telegramId) {
    return NextResponse.json(
      {
        error: "Missing required params: tenantId and telegramId are required.",
        example:
          "/api/test/followup/live?tenantId=YOUR_TENANT_ID&telegramId=YOUR_TELEGRAM_ID&tier=basic&delay=30&reset=true",
      },
      { status: 400 }
    );
  }

  if (!["basic", "medium", "premium"].includes(tier)) {
    return NextResponse.json(
      { error: `Invalid tier: "${tier}". Must be basic, medium, or premium.` },
      { status: 400 }
    );
  }

  if (delay < 5 || delay > 300) {
    return NextResponse.json(
      { error: `Invalid delay: ${delay}s. Must be between 5–300 seconds.` },
      { status: 400 }
    );
  }

  if (
    leadScoreOverride !== undefined &&
    (!Number.isFinite(leadScoreOverride) || leadScoreOverride < 0 || leadScoreOverride > 100)
  ) {
    return NextResponse.json(
      { error: `Invalid leadScore: "${leadScoreOverrideRaw}". Must be a number between 0–100.` },
      { status: 400 }
    );
  }

  const log: string[] = [];

  try {
    // ─── Step 1: Load real tenant config from Sanity ─────────────────────
    log.push(`[1/5] Loading tenant config for ID: ${tenantId}`);
    const baseTenant = await getTenantConfig(tenantId);
    log.push(`[1/5] ✅ Tenant loaded: "${baseTenant.companyName}" (Original tier: ${baseTenant.followUpTier ?? "none"})`);

    // ─── Step 2: Override tier for this test (no Sanity write) ───────────
    const testTenant = {
      ...baseTenant,
      followUpTier: tier,
      // Weekly attention budget must cover the tier's max touches (3/3/4),
      // otherwise the last touch is always rejected by the budget gate.
      followUpCustomBudget:
        tier === "premium" ? 4 : 3,
    };
    log.push(`[2/5] ✅ Tier override applied → testing as: "${tier}"`);

    // ─── Step 3: Load real buyer from tenant's Sanity project ────────────
    const tenantWriteClient = createTenantWriteClient(testTenant);
    log.push(`[3/5] Loading buyer with telegramId: ${telegramId}`);
    const buyer = await getBuyer(telegramId, tenantWriteClient);

    if (!buyer) {
      return NextResponse.json(
        {
          error: `Buyer not found for telegramId="${telegramId}" in tenant "${baseTenant.companyName}".`,
          hint: "Make sure the buyer document exists in this tenant's Sanity project.",
        },
        { status: 404 }
      );
    }

    log.push(
      `[3/5] ✅ Buyer found: "${buyer.firstName || buyer.username || telegramId}" | leadScore: ${buyer.leadScore ?? "N/A"} | coreNeed: "${buyer.coreNeed || "N/A"}"`
    );

    if (leadScoreOverride !== undefined) {
      log.push(
        `[3/5] ⚠️  leadScore overridden for this run only: ${buyer.leadScore ?? "N/A"} → ${leadScoreOverride} (Sanity unchanged)`
      );
    }

    // ─── Step 4: Optional Reset — clear Redis state + Sanity follow-up fields ─
    const tenantRedis = createTenantRedisClient(testTenant);
    const tenantRedisId = testTenant.id || testTenant._id;

    if (shouldReset) {
      log.push(`[4/5] Resetting all follow-up state for buyer ${telegramId}...`);
      const keysToDelete = [
        `fup:active:${tenantRedisId}:${telegramId}`,
        `fup:status:${tenantRedisId}:${telegramId}`,
        `fup:activity:${tenantRedisId}:${telegramId}`,
        `fup:attn:${tenantRedisId}:${telegramId}`,
        `fup:paid:${tenantRedisId}:${telegramId}`,
      ];
      await Promise.all(keysToDelete.map((k) => tenantRedis.del(k)));

      await updateBuyerProfile(telegramId, tenantWriteClient, {
        followUpStatus: "pending",
        followUpTouchCount: 0,
        lastFollowUpSentAt: null,
        nextFollowUpScheduledAt: null,
        lastStrategyUsed: null,
        disqualificationReason: null,
        needsHumanEscalation: false,
        escalationReason: null,
      }).catch((err: any) =>
        log.push(`[4/5] ⚠️  Sanity reset partial error: ${err.message}`)
      );

      log.push(`[4/5] ✅ Reset complete — ${keysToDelete.length} Redis keys cleared + Sanity buyer follow-up fields reset.`);
    } else {
      log.push(`[4/5] ⏭ Reset skipped (pass reset=true to clear state before test).`);
    }

    // ─── Step 5: Enqueue the real durable follow-up workflow ─────────────
    log.push(
      `[5/5] Enqueuing followUpWorkflow → Tier: "${tier}", Delay: ${delay}s between touches, chatId: ${buyer.chatId ?? telegramId}`
    );

    const payload = {
      tenant: testTenant,
      buyer: {
        _id: buyer._id,
        telegramId: buyer.telegramId,
        username: buyer.username,
        firstName: buyer.firstName,
        coreNeed: buyer.coreNeed,
        budgetRange: buyer.budgetRange,
        leadScore: leadScoreOverride ?? buyer.leadScore,
        qualificationStage: buyer.qualificationStage,
        preferredLanguage: buyer.preferredLanguage,
        followUpTouchCount: buyer.followUpTouchCount ?? 0,
        followUpStatus: buyer.followUpStatus ?? "pending",
      },
      chatId: buyer.chatId ?? parseInt(telegramId, 10),
      telegramId: buyer.telegramId,
      testDelaySeconds: delay,
    };

    await start(followUpWorkflow, [payload]);

    log.push(
      `[5/5] ✅ Workflow enqueued! You should receive Telegram messages at ~${delay}s intervals.`
    );

    return NextResponse.json({
      status: "WORKFLOW_STARTED",
      tier,
      testDelaySeconds: delay,
      buyer: {
        name: buyer.firstName || buyer.username || telegramId,
        telegramId: buyer.telegramId,
        leadScore: buyer.leadScore,
        coreNeed: buyer.coreNeed,
        preferredLanguage: buyer.preferredLanguage,
      },
      tenant: {
        companyName: testTenant.companyName,
        followUpTier: tier,
      },
      log,
      nextSteps: [
        "Watch your Telegram bot for follow-up messages.",
        `First message arrives in ~${delay}s.`,
        "Reply to the bot to test preemption (pauses sequence).",
        "Send 'stop' to test opt-out.",
        `To run again: add reset=true to clear state first.`,
        `To test preemption mid-sequence: POST /api/test/followup/inject-event`,
      ],
    });
  } catch (err: any) {
    // Surface network-level causes (e.g. a deleted Upstash database) instead of
    // the opaque "fetch failed" that undici reports.
    const cause = err?.cause;
    const causeCode = cause?.code ? String(cause.code) : undefined;
    const causeMessage = cause ? String(cause.message ?? cause) : undefined;

    if (causeCode || causeMessage) {
      log.push(`❌ ERROR: ${err.message} (${causeCode ?? causeMessage})`);
    } else {
      log.push(`❌ ERROR: ${err.message}`);
    }

    let hint: string | undefined;
    if (err.message === "fetch failed" && (causeCode === "ENOTFOUND" || causeCode === "ECONNREFUSED")) {
      hint =
        `Redis host is unreachable (${cause?.hostname ?? "unknown host"}). ` +
        `The Aligoo tenant's Upstash database appears to be deleted or the URL is wrong. ` +
        `Create/restore the Upstash Redis database and update redisUrl + redisToken in Sanity Studio.`;
      log.push(`💡 ${hint}`);
    }

    return NextResponse.json(
      { status: "ERROR", message: err.message, cause: causeCode ?? causeMessage, hint, log },
      { status: 500 }
    );
  }
}
