import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2 } from "lucide-react";
import type { GrzBond } from "@/hooks/useGrzSecurities";
import { useFormat } from "@/hooks/use-format";
import { useHouseholdCalendarToday } from "@/lib/calendarZone";
import { formatDisplayDate } from "@/lib/dates";
import { useCallback, useLayoutEffect, useRef, useState, type SetStateAction } from "react";
import { PrincipalReceiptAction } from "./PrincipalReceiptForm";
import { CouponReceiptAction, formatBondPaymentMoney, type CouponDraft } from "./CouponReceiptAction";

interface BondScheduleDialogProps {
  bond: GrzBond | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function BondScheduleDialog({
  bond,
  open,
  onOpenChange,
}: BondScheduleDialogProps) {
  const { formatCurrency } = useFormat();
  const today = useHouseholdCalendarToday();
  const [couponDraft, setCouponDraft] = useState<CouponDraft | null>(null);
  const currentDraft = useRef<CouponDraft | null>(null);
  const replaceDraft = useCallback((action: SetStateAction<CouponDraft | null>) => {
    const previous = currentDraft.current;
    const next = typeof action === "function" ? action(previous) : action;
    if (previous === next) return;
    if (previous) previous.active = false;
    currentDraft.current = next;
    setCouponDraft(next);
  }, []);

  useLayoutEffect(() => {
    if (!open || (couponDraft && couponDraft.bondId !== bond?.id)) replaceDraft(null);
  }, [bond?.id, couponDraft, open, replaceDraft]);

  if (!bond) return null;

  const sortedPayments = [...(bond.payments ?? [])].sort(
    (a, b) =>
      new Date(a.paymentDate).getTime() - new Date(b.paymentDate).getTime()
  );

  return (
    <Dialog open={open} onOpenChange={next => {
      if (!next) replaceDraft(null);
      onOpenChange(next);
    }}>
      <DialogContent className="sm:max-w-[700px] max-h-[80vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Payment Schedule: {bond.bondName}</DialogTitle>
          <DialogDescription>Payment amounts are in ZMW.</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <span className="text-muted-foreground">Face Value (ZMW):</span>{" "}
              {formatBondPaymentMoney(bond.faceValue, formatCurrency)}
            </div>
            <div>
              <span className="text-muted-foreground">Coupon Rate:</span>{" "}
              {(Number(bond.couponRate) * 100).toFixed(2)}%
            </div>
          </div>

          <p className="text-xs text-muted-foreground" data-testid="grz-wht-policy-label">
            Withholding (WHT) uses a policy default, pending OI-03. It is not a statement of current tax law.
          </p>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Type</TableHead>
                <TableHead className="text-right">Gross (ZMW)</TableHead>
                <TableHead className="text-right">WHT (ZMW)</TableHead>
                <TableHead className="text-right">Net (ZMW)</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sortedPayments.map((payment) => (
                <TableRow key={payment.id}>
                  <TableCell>
                    {formatDisplayDate(payment.paymentDate)}
                    {payment.actualPaymentDate && (
                      <div className="text-xs text-muted-foreground">
                        Paid:{" "}
                        {formatDisplayDate(payment.actualPaymentDate)}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="capitalize">
                    {payment.paymentType}
                  </TableCell>
                  <TableCell className="text-right">
                    {formatBondPaymentMoney(payment.grossAmount, formatCurrency)}
                  </TableCell>
                  <TableCell className="text-right text-red-500">
                    {formatBondPaymentMoney(payment.withholdingTax, formatCurrency, true)}
                  </TableCell>
                  <TableCell className="text-right font-medium">
                    {formatBondPaymentMoney(payment.netAmount, formatCurrency)}
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={
                        payment.status === "paid" ? "default" : "outline"
                      }
                      className={
                        payment.status === "paid"
                          ? "bg-emerald-500 hover:bg-emerald-600"
                          : ""
                      }
                    >
                      {payment.status}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    {payment.paymentType === "principal" && <PrincipalReceiptAction payment={payment} active={bond.status === "active"} />}
                    {open && payment.paymentType === "coupon" && (
                      <CouponReceiptAction bond={bond} payment={payment} today={today}
                        draft={couponDraft} setDraft={replaceDraft} />
                    )}
                    {payment.status === "paid" && (
                      <CheckCircle2 className="mx-3 h-4 w-4 text-emerald-500" aria-hidden="true" />
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {!sortedPayments.length && (
                <TableRow>
                  <TableCell
                    colSpan={7}
                    className="text-center text-muted-foreground"
                  >
                    No scheduled payments found.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </DialogContent>
    </Dialog>
  );
}
