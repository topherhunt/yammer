import { useEffect } from "react";
import { formatTokens, formatUsd, totalCost, totalTokens } from "@yammer/core";
import { useAppStore, useStoreApi } from "../store/context";

// The small gray footer at the bottom of the chat sidebar: this document's turns
// as tokens + estimated USD (computed from the store's usages), then the account's
// spend today against its daily cap (fetched on mount, and by the store after each turn).

export function SpendMeter() {
  const store = useStoreApi();
  useEffect(() => {
    void store.getState().refreshSpend();
  }, [store]);
  const usages = useAppStore((s) => s.usages);
  const spend = useAppStore((s) => s.dailySpend);
  const tokens = totalTokens(usages);
  const cost = totalCost(usages);
  return (
    <div className="qa-spend-meter px-3 py-1.5 text-xs text-gray-400 dark:text-slate-500 tabular-nums">
      <span className="qa-spend-tokens">{formatTokens(tokens)} tokens</span>
      <span className="mx-1">·</span>
      <span className="qa-spend-usd">{formatUsd(cost)}</span>
      {spend && (
        <>
          <span className="mx-1">·</span>
          <span
            className={`qa-spend-today ${spend.todayUsd >= spend.capUsd ? "text-red-500 dark:text-red-400" : ""}`}
          >
            today {formatUsd(spend.todayUsd)} of {formatUsd(spend.capUsd)}
          </span>
        </>
      )}
    </div>
  );
}
