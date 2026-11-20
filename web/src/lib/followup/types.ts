// web/src/lib/followup/types.ts
import type { TenantConfig, FollowUpTier } from "@/types/tenant";

export type FollowUpStatus =
  | 'pending'
  | 'in_sequence'
  | 'paused'
  | 'converted'
  | 'exhausted'
  | 'opted_out';

export type FollowUpStrategy =
  | 'VALUE_ADD'
  | 'SOCIAL_PROOF'
  | 'INVENTORY_URGENCY'
  | 'OBJECTION_RESOLVER'
  | 'GENTLE_BREAKUP';

export type PreFlightRejectionReason =
  | 'RECENT_USER_ACTIVITY'
  | 'ATTENTION_BUDGET_EXCEEDED'
  | 'ALREADY_PAID'
  | 'DISQUALIFIED_OR_OPTED_OUT'
  | 'OUTSIDE_SENDING_WINDOW'
  | 'TIER_DISABLED'
  | 'MAX_TOUCHES_REACHED';

export interface PreFlightCheckResult {
  canSend: boolean;
  reason?: PreFlightRejectionReason;
  metadata?: Record<string, any>;
}

export interface FollowUpWorkflowPayload {
  tenant: TenantConfig;
  buyer: {
    _id?: string;
    telegramId: string;
    username?: string;
    firstName?: string;
    coreNeed?: string;
    budgetRange?: string;
    leadScore?: number;
    qualificationStage?: string;
    preferredLanguage?: string;
    followUpTouchCount?: number;
    followUpStatus?: FollowUpStatus;
  };
  chatId: number;
  telegramId: string;
  /** Override all sleep intervals with a fixed value in SECONDS (for local/real testing only) */
  testDelaySeconds?: number;
}

export interface FollowUpMessagePayload {
  text: string;
  strategy: FollowUpStrategy;
  replyMarkup?: {
    inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>>;
  };
}
