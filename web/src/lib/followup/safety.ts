// web/src/lib/followup/safety.ts
import type { TenantConfig } from "@/types/tenant";
import type { PreFlightCheckResult } from "./types";
import { getFollowUpCapabilities } from "./tier";
import { verifyPaymentStatusDeep } from "./payment";

/**
 * ─── 1. QUIET HOURS GATE ──────────────────────────────────────────────────
 * Evaluates whether the current wall-clock time falls between 21:00 (9 PM)
 * and 08:00 (8 AM) in the buyer's local timezone (Default: UTC+3 East Africa Time).
 */
export function isQuietHours(timezoneOffsetHours: number = 3): boolean {
  const now = new Date();
  // Compute current hour in target timezone offset
  const utcHours = now.getUTCHours();
  const localHours = (utcHours + timezoneOffsetHours + 24) % 24;

  // Quiet hours: strictly before 08:00 or at/after 21:00
  return localHours >= 21 || localHours < 8;
}

/**
 * ─── 2. RECENT ACTIVITY CHECK ─────────────────────────────────────────────
 * Prevents following up if the buyer had an active conversation in the past X minutes.
 */
export async function hasRecentUserActivity(
  redis: any,
  tenantId: string,
  telegramId: string,
  quietPeriodMinutes: number = 240 // 4 hours
): Promise<boolean> {
  const activityKey = `fup:activity:${tenantId}:${telegramId}`;
  try {
    const lastActiveRaw = await redis.get(activityKey);
    if (!lastActiveRaw) return false;

    const lastActiveMs = typeof lastActiveRaw === "number" ? lastActiveRaw : Number(lastActiveRaw);
    if (isNaN(lastActiveMs)) return false;

    const elapsedMs = Date.now() - lastActiveMs;
    const quietPeriodMs = quietPeriodMinutes * 60 * 1000;
    return elapsedMs < quietPeriodMs;
  } catch (err: any) {
    console.warn(`[Follow-Up Safety] Redis activity lookup error: ${err.message}`);
    return false;
  }
}

/**
 * ─── 3. ATTENTION BUDGET TOKEN BUCKET ──────────────────────────────────────
 * Ensures outbound proactive touches do not exceed the weekly attention limit.
 * Key TTL: 7 days (rolling weekly window).
 */
export async function checkAttentionBudget(
  redis: any,
  tenantId: string,
  telegramId: string,
  maxWeeklyBudget: number
): Promise<{ allowed: boolean; currentCount: number }> {
  const budgetKey = `fup:attn:${tenantId}:${telegramId}`;
  try {
    const rawCount = await redis.get(budgetKey);
    const currentCount = rawCount ? Number(rawCount) : 0;
    const allowed = currentCount < maxWeeklyBudget;
    return { allowed, currentCount };
  } catch (err: any) {
    console.warn(`[Follow-Up Safety] Redis attention budget check error: ${err.message}`);
    return { allowed: true, currentCount: 0 };
  }
}

/**
 * Increments the weekly attention budget counter and refreshes TTL to 7 days.
 */
export async function recordAttentionTouch(
  redis: any,
  tenantId: string,
  telegramId: string
): Promise<number> {
  const budgetKey = `fup:attn:${tenantId}:${telegramId}`;
  const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60;
  try {
    const newCount = await redis.incr(budgetKey);
    // Refresh expiration window
    await redis.expire(budgetKey, SEVEN_DAYS_SECONDS);
    return newCount;
  } catch (err: any) {
    console.warn(`[Follow-Up Safety] Redis attention record touch error: ${err.message}`);
    return 1;
  }
}

/**
 * ─── 4. REAL-TIME PAYMENT STATE CHECK ──────────────────────────────────────
 * Checks if the buyer has completed payment or initiated a verified session.
 */
export async function checkHasUserPaid(
  redis: any,
  tenantId: string,
  telegramId: string,
  buyerProfile?: any
): Promise<boolean> {
  if (buyerProfile?.followUpStatus === 'converted') return true;

  try {
    // Check Redis session lock flag
    const statusKey = `fup:status:${tenantId}:${telegramId}`;
    const cachedStatus = await redis.get(statusKey);
    if (cachedStatus === 'converted') return true;

    // Check payment confirmation key
    const paymentKey = `fup:paid:${tenantId}:${telegramId}`;
    const isPaid = await redis.get(paymentKey);
    return Boolean(isPaid);
  } catch (err: any) {
    console.warn(`[Follow-Up Safety] Redis payment check error: ${err.message}`);
    return false;
  }
}

/**
 * ─── 5. MASTER PRE-FLIGHT GATE (STAGE C) ──────────────────────────────────
 * Evaluates all 4 critical gate questions atomically prior to any message send.
 */
export async function executePreFlightGate(
  redis: any,
  tenant: TenantConfig,
  telegramId: string,
  buyerProfile: any,
  touchNumber: number,
  options?: { bypassQuietHours?: boolean; tenantClient?: any }
): Promise<PreFlightCheckResult> {
  const tenantId = tenant.id || tenant._id;
  const capabilities = getFollowUpCapabilities(tenant);

  // 1. Is Follow-Up Enabled for this Tenant?
  if (!capabilities.enabled) {
    return { canSend: false, reason: 'TIER_DISABLED' };
  }

  // 2. Max touches reached?
  if (touchNumber > capabilities.maxTouches) {
    return { canSend: false, reason: 'MAX_TOUCHES_REACHED' };
  }

  // 3. Status check: Has the user opted out or paused?
  const statusKey = `fup:status:${tenantId}:${telegramId}`;
  let liveStatus = buyerProfile?.followUpStatus;
  try {
    const cachedStatus = await redis.get(statusKey);
    if (cachedStatus) liveStatus = cachedStatus;
  } catch (e) {}

  if (liveStatus === 'opted_out' || liveStatus === 'paused') {
    return {
      canSend: false,
      reason: 'DISQUALIFIED_OR_OPTED_OUT',
      metadata: { currentStatus: liveStatus }
    };
  }

  // 4. Has user already paid? (Real-time verification if enabled in tier)
  if (capabilities.realtimePaymentVerification) {
    const deepPayment = await verifyPaymentStatusDeep(
      redis,
      tenant,
      telegramId,
      options?.tenantClient
    );
    if (deepPayment.verified) {
      return {
        canSend: false,
        reason: 'ALREADY_PAID',
        metadata: { source: deepPayment.source, orderRef: deepPayment.orderRef },
      };
    }
  } else {
    const paid = await checkHasUserPaid(redis, tenantId, telegramId, buyerProfile);
    if (paid) {
      return { canSend: false, reason: 'ALREADY_PAID' };
    }
  }

  // 5. Recent user activity? (Active in the last 4 hours)
  const isRecentlyActive = await hasRecentUserActivity(redis, tenantId, telegramId, 240);
  if (isRecentlyActive) {
    return { canSend: false, reason: 'RECENT_USER_ACTIVITY' };
  }

  // 6. Attention Budget Available?
  const { allowed, currentCount } = await checkAttentionBudget(
    redis,
    tenantId,
    telegramId,
    capabilities.weeklyAttentionBudget
  );
  if (!allowed) {
    return {
      canSend: false,
      reason: 'ATTENTION_BUDGET_EXCEEDED',
      metadata: { currentCount, maxBudget: capabilities.weeklyAttentionBudget }
    };
  }

  // 7. Quiet Hours Check (Local Time)
  if (!options?.bypassQuietHours && isQuietHours(3)) {
    return { canSend: false, reason: 'OUTSIDE_SENDING_WINDOW' };
  }

  // All 4 safety gate questions passed cleanly!
  return { canSend: true };
}
