// web/src/app/api/test/followup/inject-event/route.ts
//
// ─── 💉 FOLLOW-UP EVENT INJECTION TOOL ─────────────────────────────────────
// Injects a mid-sequence event (reply, payment, opt-out) into Redis to test
// preemption logic while a live follow-up workflow is running.
//
// ⚠️  TEST USE ONLY.
//
// Query params:
//   tenantId   → Sanity tenant _id  (required)
//   telegramId → buyer's Telegram user ID  (required)
//   event      → "reply" | "payment" | "opt_out"  (required)
//
// Examples:
//   GET /api/test/followup/inject-event?event=reply&tenantId=abc&telegramId=12345
//   GET /api/test/followup/inject-event?event=payment&tenantId=abc&telegramId=12345
//   GET /api/test/followup/inject-event?event=opt_out&tenantId=abc&telegramId=12345

import { NextRequest, NextResponse } from "next/server";
import { getTenantConfig } from "@/lib/tenant";
import { createTenantRedisClient } from "@/lib/upstash";

const ALLOWED_ENVS = ["development", "preview"];
const isAllowed =
  !process.env.VERCEL_ENV || ALLOWED_ENVS.includes(process.env.VERCEL_ENV ?? "");

type TestEvent = "reply" | "payment" | "opt_out";

export async function GET(request: NextRequest) {
  if (!isAllowed) {
    return NextResponse.json({ error: "🔒 Disabled in production." }, { status: 403 });
  }

  const { searchParams } = new URL(request.url);
  const tenantId = searchParams.get("tenantId");
  const telegramId = searchParams.get("telegramId");
  const event = searchParams.get("event") as TestEvent | null;

  if (!tenantId || !telegramId || !event) {
    return NextResponse.json(
      {
        error: "Missing params: tenantId, telegramId, and event are required.",
        validEvents: ["reply", "payment", "opt_out"],
      },
      { status: 400 }
    );
  }

  if (!["reply", "payment", "opt_out"].includes(event)) {
    return NextResponse.json(
      { error: `Invalid event: "${event}". Must be reply | payment | opt_out.` },
      { status: 400 }
    );
  }

  const log: string[] = [];

  try {
    const tenant = await getTenantConfig(tenantId);
    const redis = createTenantRedisClient(tenant);
    const rid = tenant.id || tenant._id;

    const statusKey = `fup:status:${rid}:${telegramId}`;
    const activityKey = `fup:activity:${rid}:${telegramId}`;
    const paidKey = `fup:paid:${rid}:${telegramId}`;
    const TTL = 7 * 24 * 60 * 60; // 7 days

    if (event === "reply") {
      // Simulate user sending a message → record recent activity + pause sequence
      await redis.set(activityKey, Date.now(), { ex: TTL });
      await redis.set(statusKey, "paused", { ex: TTL });
      log.push(`✅ Injected REPLY event:`);
      log.push(`   ${activityKey} = ${Date.now()} (now — will trigger RECENT_USER_ACTIVITY gate)`);
      log.push(`   ${statusKey} = "paused"`);
      log.push(`   → Next pre-flight check will halt with reason: RECENT_USER_ACTIVITY or DISQUALIFIED_OR_OPTED_OUT`);
    } else if (event === "payment") {
      // Simulate confirmed payment → set paid flag + convert status
      await redis.set(paidKey, "true", { ex: TTL });
      await redis.set(statusKey, "converted", { ex: TTL });
      log.push(`✅ Injected PAYMENT event:`);
      log.push(`   ${paidKey} = "true"`);
      log.push(`   ${statusKey} = "converted"`);
      log.push(`   → Next pre-flight check will halt with reason: ALREADY_PAID`);
    } else if (event === "opt_out") {
      // Simulate user opting out
      await redis.set(statusKey, "opted_out", { ex: TTL });
      log.push(`✅ Injected OPT_OUT event:`);
      log.push(`   ${statusKey} = "opted_out"`);
      log.push(`   → Next pre-flight check will halt with reason: DISQUALIFIED_OR_OPTED_OUT`);
    }

    return NextResponse.json({
      status: "EVENT_INJECTED",
      event,
      tenant: tenant.companyName,
      telegramId,
      log,
      note: "The running workflow will read these Redis flags before its next sleep cycle ends. If a touch is already scheduled, it will be blocked on the next pre-flight gate.",
    });
  } catch (err: any) {
    return NextResponse.json(
      { status: "ERROR", message: err.message, log },
      { status: 500 }
    );
  }
}
