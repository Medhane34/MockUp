// web/src/lib/followup/timing.ts

/**
 * ─── DYNAMIC CADENCE ENGINE ───────────────────────────────────────────────
 * Calculates follow-up wait duration based on lead score and velocity:
 * - Hot Leads (Score >= 80): High intent; shorter delay prevents drop-off.
 * - Warm Leads (Score 60-79): Evaluating; standard cadence.
 * - Cool Leads (Score < 60): Longer intervals respect buyer attention.
 */
export function calculateFollowUpDelayHours(
  leadScore: number = 50,
  touchIndex: number = 1,
  useDynamicIntervals: boolean = false
): number {
  // If tenant tier does not allow dynamic intervals, use fixed standard cadence:
  // Touch 1: 24h (Day 1), Touch 2: 48h (Day 3), Touch 3: 96h (Day 7)
  if (!useDynamicIntervals) {
    const fixedIntervals = [24, 48, 96];
    return fixedIntervals[touchIndex - 1] ?? 48;
  }

  // 🟢 Hot Leads (High Urgency / Conversion Ready)
  if (leadScore >= 80) {
    switch (touchIndex) {
      case 1:
        return 12; // 12 hours after qualification
      case 2:
        return 24; // +24 hours (Day 2)
      case 3:
        return 48; // +48 hours (Day 4)
      default:
        return 72;
    }
  }

  // 🟡 Warm Leads (Score 60 - 79)
  if (leadScore >= 60) {
    switch (touchIndex) {
      case 1:
        return 24; // 24 hours (Day 1)
      case 2:
        return 48; // +48 hours (Day 3)
      case 3:
        return 72; // +72 hours (Day 6)
      default:
        return 96;
    }
  }

  // 🔵 Cool / Early-Stage Leads (Score < 60)
  switch (touchIndex) {
    case 1:
      return 48; // 48 hours (Day 2)
    case 2:
      return 96; // +96 hours (Day 6)
    case 3:
      return 168; // +168 hours (Day 13)
    default:
      return 168;
  }
}
