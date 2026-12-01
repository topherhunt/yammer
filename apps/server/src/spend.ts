// The per-account daily spend cap: estimated API dollars since the start of the
// current UTC day, computed from the turn log. STT audio only counts once its
// utterance became a turn (its seconds ride on the turn's usage).

import { DAILY_SPEND_CAP_USD, RATES, totalCost, type DailySpend } from "@yammer/core";
import type { Repos } from "./db/repos";

export async function dailySpend(repos: Repos, userId: string, now: Date = new Date()): Promise<DailySpend> {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const { usages, webLookups } = await repos.turns.spendSince(userId, dayStart.toISOString());
  return {
    todayUsd: totalCost(usages) + webLookups * RATES.webLookupPerCall,
    capUsd: DAILY_SPEND_CAP_USD,
  };
}

export function overCap(spend: DailySpend): boolean {
  return spend.todayUsd >= spend.capUsd;
}

export const SPEND_CAP_MESSAGE = `Today's AI spend limit of $${DAILY_SPEND_CAP_USD.toFixed(2)} is used up. It resets at midnight UTC.`;
