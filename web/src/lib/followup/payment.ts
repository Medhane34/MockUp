// web/src/lib/followup/payment.ts
import type { TenantConfig } from "@/types/tenant";
import { updateBuyerProfile } from "@/lib/sanity/buyer";

export interface PaymentVerificationResult {
  verified: boolean;
  source?: "redis_session" | "sanity_ledger" | "buyer_record";
  orderRef?: string;
  productName?: string;
  amountPaid?: number;
}

/**
 * ─── REAL-TIME PAYMENT VERIFICATION BRIDGE ────────────────────────────────
 * Performs deep, multi-source verification across active Redis checkout sessions
 * and the Sanity financial transaction ledger.
 */
export async function verifyPaymentStatusDeep(
  redis: any,
  tenant: TenantConfig,
  telegramId: string,
  tenantClient?: any
): Promise<PaymentVerificationResult> {
  const tenantId = tenant.id || tenant._id;

  // 1. Check quick payment lock in Redis
  try {
    const paymentLock = await redis.get(`fup:paid:${tenantId}:${telegramId}`);
    if (paymentLock) {
      return { verified: true, source: "buyer_record" };
    }
  } catch (e) {}

  // 2. Scan Redis active checkout sessions for this buyer
  try {
    const sessionPattern = `checkout:session:${telegramId}:*`;
    const sessionKeys = await redis.keys?.(sessionPattern);

    if (sessionKeys && Array.isArray(sessionKeys)) {
      for (const key of sessionKeys) {
        const raw = await redis.get(key);
        if (!raw) continue;
        const session = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (session?.paymentStatus === "VERIFIED_PAID" || session?.status === "verified_paid") {
          console.log(
            `[Payment Bridge][${tenant.companyName}] Verified settlement found in Redis session: ${key}`
          );
          await reconcileConvertedBuyer(redis, tenant, telegramId, tenantClient);
          return {
            verified: true,
            source: "redis_session",
            orderRef: session.orderRef || session.sessionToken,
            productName: session.productName || session.productSku,
            amountPaid: session.amountPaid,
          };
        }
      }
    }
  } catch (err: any) {
    console.warn(`[Payment Bridge] Redis session scan error: ${err.message}`);
  }

  // 3. Query Sanity financial transaction ledger (if client is provided)
  if (tenantClient) {
    try {
      const query = `*[_type == "transaction" && telegramId == $telegramId && paymentStatus == "VERIFIED_PAID"][0]{
        orderRef,
        productName,
        amountPaid,
        gatewayTransactionId
      }`;
      const transaction = await tenantClient.fetch(query, { telegramId });
      if (transaction) {
        console.log(
          `[Payment Bridge][${tenant.companyName}] Verified transaction found in Sanity: ${transaction.orderRef}`
        );
        await reconcileConvertedBuyer(redis, tenant, telegramId, tenantClient);
        return {
          verified: true,
          source: "sanity_ledger",
          orderRef: transaction.orderRef,
          productName: transaction.productName,
          amountPaid: transaction.amountPaid,
        };
      }
    } catch (err: any) {
      console.warn(`[Payment Bridge] Sanity ledger query error: ${err.message}`);
    }
  }

  return { verified: false };
}

/**
 * Atomically marks the buyer as converted in both Redis and Sanity to abort all follow-up workflows.
 */
async function reconcileConvertedBuyer(
  redis: any,
  tenant: TenantConfig,
  telegramId: string,
  tenantClient?: any
) {
  const tenantId = tenant.id || tenant._id;
  try {
    await redis.set(`fup:status:${tenantId}:${telegramId}`, "converted");
    await redis.set(`fup:paid:${tenantId}:${telegramId}`, "true", { ex: 30 * 24 * 60 * 60 });
    await redis.del(`fup:active:${tenantId}:${telegramId}`);
  } catch (e) {}

  if (tenantClient) {
    await updateBuyerProfile(telegramId, tenantClient, {
      followUpStatus: "converted",
    }).catch(() => {});
  }
}
