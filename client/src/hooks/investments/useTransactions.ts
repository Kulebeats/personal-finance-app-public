/**
 * Investment Transaction Hooks
 *
 * TanStack Query hooks for investment transactions (buy, sell, dividend, etc.)
 *
 * @module hooks/investments/useTransactions
 */

import { useState } from "react";
import { z } from "zod";
import { apiCall } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { QueryFilters } from "@tanstack/react-query";
import { apiRequest } from "../../lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { assertOperationLifetime, captureOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";
import { investmentKeys } from "./keys";
import type { InvestmentTransaction } from "./types";

export function useInvestmentTransactions(options?: {
  accountId?: string;
  holdingId?: string;
  securityId?: string;
  type?: string;
  startDate?: string;
  endDate?: string;
}) {
  return useQuery({
    queryKey: investmentKeys.transactions(options),
    queryFn: async () => {
      const params = new URLSearchParams();
      if (options?.accountId) params.append("accountId", options.accountId);
      if (options?.holdingId) params.append("holdingId", options.holdingId);
      if (options?.securityId) params.append("securityId", options.securityId);
      if (options?.type) params.append("type", options.type);
      if (options?.startDate) params.append("startDate", options.startDate);
      if (options?.endDate) params.append("endDate", options.endDate);

      const query = params.toString();
      const url = query
        ? `/api/investments/transactions?${query}`
        : "/api/investments/transactions";
      const response = await apiRequest("GET", url);
      return response.json();
    },
    select: (data) => data.data as InvestmentTransaction[],
  });
}

const keyedTradeReceipt = z.object({ success: z.literal(true), data: z.object({ id: z.string().uuid() }) });
const tradeReads: readonly QueryFilters[] = [
  { queryKey: investmentKeys.holdingsRoot() },
  { queryKey: investmentKeys.portfolioSummaryRoot() },
  { queryKey: investmentKeys.transactionsRoot() },
];
type TransactionInput = Partial<InvestmentTransaction> & {
  accountId: string;
  type: string;
  transactionDate: string;
  idempotencyKey?: string;
};

function isLiveTradeOrigin(origin: OperationLifetime | null | undefined): origin is OperationLifetime {
  return origin?.active === true && origin === captureOperationLifetime() &&
    !!origin.expectations?.subject && !!origin.expectations.household;
}

export function useCreateInvestmentTransaction(operation?: OperationLifetime | null) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [origins] = useState(() => new WeakMap<TransactionInput, OperationLifetime | null>());
  const bind = (data: TransactionInput) => {
    // A fresh identity per dispatch also keeps concurrent calls with the same input independent.
    const request = { ...data };
    origins.set(request, operation === undefined ? captureOperationLifetime() : operation);
    return request;
  };
  const isCurrent = (data: TransactionInput) => isLiveTradeOrigin(origins.get(data));
  const refreshTrades = async (data: TransactionInput) => {
    // Invalidation can reuse a first read that started before this trade.
    await Promise.all(tradeReads.map(filter => queryClient.cancelQueries(filter)));
    if (isCurrent(data)) tradeReads.forEach(filter => { void queryClient.invalidateQueries(filter); });
  };

  const mutation = useMutation({
    retry: false,
    mutationFn: async (data: TransactionInput) => {
      const origin = origins.get(data);
      if (!isLiveTradeOrigin(origin)) throw new StaleOperationError();
      // Keyed refusals carry a proof in the structured API error details.
      const result: unknown = data.idempotencyKey
        ? await apiCall<unknown>("/investments/transactions", { method: "POST", body: JSON.stringify(data) }, true, false, origin)
        : await apiRequest("POST", "/api/investments/transactions", data, origin).then(response => response.json());
      assertOperationLifetime(origin);
      if (data.idempotencyKey && !keyedTradeReceipt.safeParse(result).success) {
        throw new Error("The response did not confirm this trade.");
      }
      return result;
    },
    onSuccess: async (_result, data) => {
      if (!isCurrent(data)) return;
      await refreshTrades(data);
      if (!isCurrent(data)) return;
      toast({
        title: "Transaction Recorded",
        description: "Your investment transaction has been saved.",
      });
    },
    onError: async (error: Error, data) => {
      if (!isCurrent(data)) return;
      // A keyed attempt may have committed before its acknowledgement was lost.
      if (data.idempotencyKey) await refreshTrades(data);
      if (!isCurrent(data)) return;
      toast({
        title: "Error",
        description: userErrorMessage(error, "Failed to record transaction"),
        variant: "destructive",
      });
    },
  });
  type CallOptions = Parameters<typeof mutation.mutate>[1];
  const guardOptions = (options: CallOptions): CallOptions => options && {
    ...options,
    onSuccess: (...args) => { if (isCurrent(args[1])) options.onSuccess?.(...args); },
    onError: (...args) => { if (isCurrent(args[1])) options.onError?.(...args); },
    onSettled: (...args) => { if (isCurrent(args[2])) options.onSettled?.(...args); },
  };
  return {
    ...mutation,
    mutate: (data: TransactionInput, options?: CallOptions) => mutation.mutate(bind(data), guardOptions(options)),
    mutateAsync: (data: TransactionInput, options?: CallOptions) => mutation.mutateAsync(bind(data), guardOptions(options)),
  };
}
