import { useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Loader2, DollarSign } from "lucide-react";
import {
  useCreateInvestmentTransaction,
  type Holding,
} from "@/hooks/useInvestments";
import { useFormat } from "@/hooks/use-format";
import {
  parseMoneyInputDecimal,
  parseMoneyString,
} from "@/lib/money";
import { cn } from "@/lib/utils";
import { useHouseholdDateDefault } from "@/lib/calendarZone";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { useManualTradeAttempt } from "../hooks/useManualTradeAttempt";

import { calculateTradeSettlement, InvestmentBuySellForm } from "./InvestmentBuySellForm";
import { InvestmentHoldingSummary } from "./InvestmentHoldingSummary";
import { calculateInvestmentIncome, InvestmentIncomeForm } from "./InvestmentIncomeForm";
import { InvestmentTransactionTypeSelector } from "./InvestmentTransactionTypeSelector";
import { type TransactionType } from "./InvestmentTransactionTypes";

interface RecordInvestmentTransactionModalProps {
  holding: Holding;
  children: React.ReactNode;
  onSuccess?: () => void;
}

export function RecordInvestmentTransactionModal(props: RecordInvestmentTransactionModalProps) {
  const operation = captureOperationLifetime();
  if (!operation?.active || !operation.expectations?.subject ||
      operation.expectations.household !== props.holding.householdId) return null;
  return <TradeDialog key={`${operation.id}:${props.holding.id}`} operation={operation} {...props} />;
}

function TradeDialog({
  holding,
  children,
  onSuccess,
  operation,
}: RecordInvestmentTransactionModalProps & { operation: OperationLifetime }) {
  const [open, setOpen] = useState(false);
  const [transactionType, setTransactionType] =
    useState<TransactionType>("buy");

  const [quantity, setQuantity] = useState("");
  const [price, setPrice] = useState("");
  const [fee, setFee] = useState("");
  // NEW-15: the server's day, UTC for a legacy household, computed when the dialog opens.
  const { date: transactionDate, choose: setTransactionDate, hold: holdDate, reset: resetDate } = useHouseholdDateDefault();

  const [grossAmount, setGrossAmount] = useState("");
  const [whtRate, setWhtRate] = useState("");
  const [customWht, setCustomWht] = useState(false);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const incomeInFlight = useRef(false);
  const mounted = useRef(true);
  const { formatCurrency } = useFormat();
  const createInvestmentTransaction = useCreateInvestmentTransaction(operation);
  const attempt = useManualTradeAttempt(operation, holding.id, createInvestmentTransaction.mutateAsync);
  const recovery = attempt.state?.phase === "recorded" ? null : attempt.state;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (attempt.state?.phase === "recorded") setOpen(false);
  }, [attempt.state]);

  const currentQuantity = parseMoneyString(holding.quantity);
  const currency = holding.security?.currency;
  const validCurrency = !!currency && /^[A-Z]{3}$/.test(currency);
  const securitySymbol = holding.security?.symbol || "N/A";
  const securityName = holding.security?.name || "Unknown Security";

  const resetDraft = () => {
    setTransactionType("buy");
    setQuantity("");
    setFee("");
    setPrice("");
    resetDate();
    setGrossAmount("");
    setWhtRate("");
    setCustomWht(false);
  };
  const handleOpenChange = (nextOpen: boolean) => {
    if (!attempt.isCurrent()) return;
    if (nextOpen && attempt.canStart() && !incomeInFlight.current) resetDraft();
    setOpen(nextOpen);
  };

  const qtyDecimal = parseMoneyInputDecimal(quantity) ?? parseMoneyString(0);
  const trade = validCurrency && (transactionType === "buy" || transactionType === "sell")
    ? calculateTradeSettlement(transactionType, quantity, price, fee) : null;
  const income = calculateInvestmentIncome(grossAmount, whtRate);

  const isValidSell =
    transactionType === "sell" ? qtyDecimal.lte(currentQuantity) : true;
  const newQuantityAfterSell = currentQuantity.minus(qtyDecimal).toFixed();

  const acknowledge = () => {
    if (!attempt.isCurrent() || !mounted.current) return;
    setOpen(false);
    onSuccess?.();
  };
  const retryTrade = async () => {
    if (await attempt.retry()) acknowledge();
  };
  const startAnotherTrade = () => {
    if (attempt.startAnother()) resetDraft();
  };

  const handleSubmit = async () => {
    if (!attempt.canStart() || incomeInFlight.current || !isFormValid() || !currency) return;
    holdDate(); // sent with this request: a late zone must not move it
    const terms = {
      accountId: holding.accountId,
      holdingId: holding.id,
      securityId: holding.securityId,
      transactionDate,
      currency,
    };
    if (transactionType === "buy" || transactionType === "sell") {
      if (trade && await attempt.submit({ ...terms, ...trade, type: transactionType })) acknowledge();
      return;
    }

    if (!income) return;
    incomeInFlight.current = true;
    setIsSubmitting(true);
    try {
      await createInvestmentTransaction.mutateAsync({
        ...terms, type: transactionType, amount: income.net.toFixed(2), withholdingTax: income.withheld.toFixed(2),
      });
      acknowledge();
    } catch {
      // The mutation reports the refusal and leaves the income draft open.
    } finally {
      incomeInFlight.current = false;
      if (mounted.current && attempt.isCurrent()) setIsSubmitting(false);
    }
  };

  const isFormValid = () => {
    if (transactionType === "buy" || transactionType === "sell") {
      return !!trade && isValidSell;
    }
    if (transactionType === "dividend" || transactionType === "interest") {
      return !!income && !!holding.security?.currency;
    }
    return false;
  };

  return (
    <Dialog open={open && attempt.isCurrent()} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <DollarSign className="w-5 h-5 text-orange-500" />
            Record Transaction
          </DialogTitle>
          <DialogDescription>Record a trade or income payment for this holding.</DialogDescription>
        </DialogHeader>

        {recovery ? (
          <div role="status" className="space-y-2 text-sm">
            <p>{recovery.phase === "sending" ? "Recording trade…" : "The result is unconfirmed. Retry sends the original terms."}</p>
            <p>
              {recovery.body.type === "buy" ? "Buy" : "Sell"} {recovery.body.quantity} shares at {recovery.body.currency} {recovery.body.price} on {recovery.body.transactionDate}.
            </p>
            <p>
              Settlement {recovery.body.currency} {recovery.body.amount}
              {recovery.body.fees === undefined ? "" : `, fee ${recovery.body.currency} ${recovery.body.fees}`}.
            </p>
            {recovery.phase === "unconfirmed" && <p>Check your holdings and portfolio before starting another trade.</p>}
          </div>
        ) : <div className="space-y-4">
          <InvestmentHoldingSummary
            securitySymbol={securitySymbol}
            securityName={securityName}
            currentQuantity={currentQuantity.toFixed()}
          />

          <div className="space-y-2">
            <Label>Transaction Type</Label>
            <InvestmentTransactionTypeSelector
              transactionType={transactionType}
              onChange={setTransactionType}
            />
          </div>

          {(transactionType === "buy" || transactionType === "sell") && (
            <div className="space-y-2 text-sm text-muted-foreground">
              <p>Enter the actual execution price from your trade confirmation.</p>
              {validCurrency && holding.security?.currentPrice !== null && holding.security?.currentPrice !== undefined && (
                <p>Valuation price: {currency} {holding.security.currentPrice}</p>
              )}
            </div>
          )}

          {(transactionType === "buy" || transactionType === "sell") && (
            <InvestmentBuySellForm
              transactionType={transactionType}
              quantity={quantity}
              onQuantityChange={setQuantity}
              price={price}
              onPriceChange={setPrice}
              fee={fee}
              onFeeChange={setFee}
              transactionDate={transactionDate}
              onTransactionDateChange={setTransactionDate}
              currentQuantity={currentQuantity.toFixed()}
              pricePlaceholder="Execution price"
              isValidSell={isValidSell}
              totalValue={trade ? Number(trade.amount) : null}
              newQuantityAfterSell={newQuantityAfterSell}
              formatCurrency={formatCurrency}
              currency={holding.security?.currency}
            />
          )}

          {(transactionType === "dividend" || transactionType === "interest") && (
            <InvestmentIncomeForm
              income={income}
              grossAmount={grossAmount}
              onGrossAmountChange={setGrossAmount}
              whtRate={whtRate}
              onWhtRateChange={setWhtRate}
              customWht={customWht}
              onCustomWhtChange={setCustomWht}
              transactionDate={transactionDate}
              onTransactionDateChange={setTransactionDate}
              formatCurrency={formatCurrency}
              currency={holding.security?.currency}
            />
          )}
        </div>}

        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          {recovery ? recovery.phase === "unconfirmed" && <>
            <Button variant="outline" onClick={startAnotherTrade}>Start another trade</Button>
            <Button onClick={retryTrade}>Retry original trade</Button>
          </> : <Button
            onClick={handleSubmit}
            disabled={!isFormValid() || isSubmitting}
            className={cn(
              transactionType === "buy" &&
                "bg-emerald-600 hover:bg-emerald-700",
              transactionType === "sell" && "bg-rose-600 hover:bg-rose-700",
              (transactionType === "dividend" ||
                transactionType === "interest") &&
                "bg-blue-600 hover:bg-blue-700"
            )}
          >
            {isSubmitting && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
            Record {transactionType.charAt(0).toUpperCase() + transactionType.slice(1)}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default RecordInvestmentTransactionModal;
