// web/src/lib/followup/tier.ts

import type { TenantConfig, FollowUpTier } from "@/types/tenant";

export interface FollowUpCapabilities {
    enabled: boolean;
    tier: FollowUpTier;
    maxTouches: number;
    weeklyAttentionBudget: number;
    allowAiGeneration: boolean;
    bilingualAi: boolean;
    dynamicIntervals: boolean;
    realtimePaymentVerification: boolean;
    humanEscalationAlert: boolean;
    availableStrategies: ('VALUE_ADD' | 'SOCIAL_PROOF' | 'INVENTORY_URGENCY' | 'OBJECTION_RESOLVER' | 'GENTLE_BREAKUP')[];
}

export function getFollowUpCapabilities(tenant: TenantConfig): FollowUpCapabilities {
    const tier = tenant.followUpTier || 'basic';

    if (tier === 'disabled' || tenant.status !== 'active') {
        return {
            enabled: false,
            tier: 'disabled',
            maxTouches: 0,
            weeklyAttentionBudget: 0,
            allowAiGeneration: false,
            bilingualAi: false,
            dynamicIntervals: false,
            realtimePaymentVerification: false,
            humanEscalationAlert: false,
            availableStrategies: [],
        };
    }

    if (tier === 'basic') {
        return {
            enabled: true,
            tier: 'basic',
            maxTouches: 3,
            // Budget must cover maxTouches, otherwise the final touch is always blocked.
            weeklyAttentionBudget: tenant.followUpCustomBudget ?? 3,
            allowAiGeneration: false, // Uses pre-approved parameterized templates
            bilingualAi: false,
            dynamicIntervals: false,  // Fixed cadence: Day 1 (24h), Day 3 (72h), Day 7 (168h)
            realtimePaymentVerification: false, // Relies on webhook / manual state
            humanEscalationAlert: false,
            availableStrategies: ['VALUE_ADD', 'INVENTORY_URGENCY', 'GENTLE_BREAKUP'],
        };
    }

    if (tier === 'medium') {
        return {
            enabled: true,
            tier: 'medium',
            maxTouches: 3,
            weeklyAttentionBudget: tenant.followUpCustomBudget ?? 3,
            allowAiGeneration: true,  // AI-crafted copy matching buyer coreNeed
            bilingualAi: false,
            dynamicIntervals: true,   // High lead score (80+) follows up faster (12h/36h)
            realtimePaymentVerification: true, // Redis session check before sending
            humanEscalationAlert: false,
            availableStrategies: ['VALUE_ADD', 'INVENTORY_URGENCY', 'OBJECTION_RESOLVER', 'GENTLE_BREAKUP'],
        };
    }

    // Premium tier
    return {
        enabled: true,
        tier: 'premium',
        maxTouches: 4,
        weeklyAttentionBudget: tenant.followUpCustomBudget ?? 4,
        allowAiGeneration: true,
        bilingualAi: true,         // Generates naturally in Amharic or English
        dynamicIntervals: true,
        realtimePaymentVerification: true,
        humanEscalationAlert: true, // Sends alert to tenant admin if Touch 2 is unreplied
        availableStrategies: ['VALUE_ADD', 'SOCIAL_PROOF', 'INVENTORY_URGENCY', 'OBJECTION_RESOLVER', 'GENTLE_BREAKUP'],
    };
}