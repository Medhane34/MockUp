// web/src/app/api/test/followup/reset/route.ts
//
// ─── 🔄 FOLLOW-UP STATE RESET UTILITY ─────────────────────────────────────
// Clears all Redis follow-up keys and resets Sanity buyer follow-up fields
// so a test can be re-run cleanly from scratch.
//
// ⚠️  TEST USE ONLY — Never expose in production without auth.
//
// Query params:
//   tenantId   → Sanity tenant _id  (required)
//   telegramId → buyer's Telegram user ID  (required)
//
// Example:
//   GET /api/test/followup/reset?tenantId=abc&telegramId=12345

import { NextRequest, NextResponse } from "next/server";
import { getTenantConfig } from "@/lib/tenant";
import { createTenantRedisClient } from "@/lib/upstash";
import { createTenantWriteClient } from "@/sanity/client";
import { updateBuyerProfile } from "@/lib/sanity/buyer";

const ALLOWED_ENVS = ["development", "preview"];
const isAllowed =
  !process.env.VERCEL_ENV || ALLOWED_ENVS.includes(process.env.VERCEL_ENV ?? "");

export async function GET(request: NextRequest) {
  if (!isAllowed) {
    return NextResponse.json(
      { error: "🔒 Reset endpoint is disabled in production." },
      { status: 403 }
    );
  }

  const { searchParams } = new URL(request.url);
  const tenantId = searchParams.get("tenantId");
  const telegramId = searchParams.get("telegramId");

  if (!tenantId || !telegramId) {
    return NextResponse.json(
      {
        error: "Missing required params: tenantId and telegramId.",
        example: "/api/test/followup/reset?tenantId=YOUR_ID&telegramId=YOUR_TELEGRAM_ID",
      },
      { status: 400 }
    );
  }

  const log: string[] = [];

  try {
    const tenant = await getTenantConfig(tenantId);
    const tenantRedis = createTenantRedisClient(tenant);
    const tenantWriteClient = createTenantWriteClient(tenant);
    const rid = tenant.id || tenant._id;

    // ─── Redis keys to wipe ───────────────────────────────────────────────
    const keysToDelete = [
      `fup:active:${rid}:${telegramId}`,
      `fup:status:${rid}:${telegramId}`,
      `fup:activity:${rid}:${telegramId}`,
      `fup:attn:${rid}:${telegramId}`,
      `fup:paid:${rid}:${telegramId}`,
    ];

    const deleteResults = await Promise.all(
      keysToDelete.map(async (k) => {
        const count = await tenantRedis.del(k);
        return { key: k, deleted: count > 0 };
      })
    );

    log.push(`Deleted Redis keys:`);
    deleteResults.forEach(({ key, deleted }) =>
      log.push(`  ${deleted ? "✅" : "⚪"} ${key}`)
    );

    // ─── Sanity buyer follow-up field reset ──────────────────────────────
    await updateBuyerProfile(telegramId, tenantWriteClient, {
      followUpStatus: "pending",
      followUpTouchCount: 0,
      lastFollowUpSentAt: null,
      nextFollowUpScheduledAt: null,
      lastStrategyUsed: null,
      disqualificationReason: null,
      needsHumanEscalation: false,
      escalationReason: null,
    });

    log.push(`✅ Sanity buyer follow-up fields reset to baseline.`);

    return NextResponse.json({
      status: "RESET_COMPLETE",
      tenant: tenant.companyName,
      telegramId,
      redisKeysCleared: keysToDelete.length,
      log,
      nextStep: `Now trigger: GET /api/test/followup/live?tenantId=${tenantId}&telegramId=${telegramId}&tier=basic&delay=30`,
    });
  } catch (err: any) {
    const cause = err?.cause;
    const causeCode = cause?.code ? String(cause.code) : undefined;
    log.push(
      causeCode || cause?.message
        ? `❌ ERROR: ${err.message} (${causeCode ?? String(cause.message ?? cause)})`
        : `❌ ERROR: ${err.message}`
    );

    const hint =
      err.message === "fetch failed" && (causeCode === "ENOTFOUND" || causeCode === "ECONNREFUSED")
        ? `Redis host is unreachable (${cause?.hostname ?? "unknown host"}). Update redisUrl + redisToken in Sanity Studio for this tenant.`
        : undefined;
    if (hint) log.push(`💡 ${hint}`);

    return NextResponse.json(
      { status: "ERROR", message: err.message, cause: causeCode, hint, log },
      { status: 500 }
    );
  }
}
