import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import type * as z from "zod";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useCreateGrzTBill } from "@/hooks/useGrzSecurities";
import { TBillSettlementAccountField } from "./TBillSettlementAccountField";
import { useGrzEntryAccounts, type GrzEntryDraft } from "./useGrzEntryAccounts";
import { Loader2 } from "lucide-react";
import { householdCalendarToday, useHouseholdCalendarToday } from "@/lib/calendarZone";
import { shiftCalendarDate } from "@shared/household-calendar";
import { LONGER_THAN_TENOR, tbillDaysHeld } from "./tbillTerm";
import { tbillFormSchema } from "./AddGrzTBillModalData";

const formSchema = tbillFormSchema;
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

interface AddGrzTBillModalProps {
  children?: React.ReactNode;
  onSuccess?: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function AddGrzTBillModal({
  children,
  onSuccess,
  open: controlledOpen,
  onOpenChange: setControlledOpen,
}: AddGrzTBillModalProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : internalOpen;
  const setOpen = isControlled ? setControlledOpen : setInternalOpen;

  const settlement = useGrzEntryAccounts(open, false, setOpen, onSuccess);
  const createTBill = useCreateGrzTBill(input => settlement.canSend(input.accountId ?? null));

  const today = useHouseholdCalendarToday(); // NEW-15: the server's day, UTC for a legacy household
  const form = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      tbillName: "",
      isin: "",
      accountId: "",
      tenorDays: 91,
      faceValue: 0, purchasePrice: 0,
      purchaseDate: today,
      maturityDate: shiftCalendarDate(today, 91),
    },
  });
  useEffect(() => { // On open untouched dates (and their defaults) move to today, for a zone that arrived late.
    const defaults = form.formState.defaultValues, purchase = form.getValues("purchaseDate"), tenor = Number(form.getValues("tenorDays"));
    if (!open || settlement.hasPending() || purchase !== defaults?.purchaseDate) return;
    form.reset({ ...defaults, purchaseDate: today, maturityDate: shiftCalendarDate(today, 91) }, { keepValues: true });
    form.setValue("purchaseDate", today); // maturity follows only while it is still auto-calculated
    if (form.getValues("maturityDate") === shiftCalendarDate(purchase, tenor)) form.setValue("maturityDate", shiftCalendarDate(today, tenor));
  }, [open, today]);
  // NEW-15: calendar-day arithmetic on "YYYY-MM-DD"; a cleared or partial purchase date leaves maturity as it is.
  const setMaturityFrom = (purchase: string, tenor: number) => {
    if (CALENDAR_DATE.test(purchase) && Number.isInteger(tenor)) form.setValue("maturityDate", shiftCalendarDate(purchase, tenor));
  };

  const [purchased, matures, tenorDays] = form.watch(["purchaseDate", "maturityDate", "tenorDays"]);
  const daysHeld = tbillDaysHeld(purchased, matures);

  async function onSubmit(values: z.infer<typeof formSchema>, draft: GrzEntryDraft) {
    const entry = settlement.begin(values.accountId, draft);
    if (!entry) return;
    try {
      // The server works out the yield from the price and the dates.
      await createTBill.mutateAsync({
        ...values,
        faceValue: values.faceValue.toString(),
        purchasePrice: values.purchasePrice.toString(),
        status: "active",
      });

      settlement.acknowledge(entry, () => {
        const purchaseDate = householdCalendarToday();
        form.reset({ ...form.formState.defaultValues, purchaseDate, maturityDate: shiftCalendarDate(purchaseDate, 91) });
      });
    } catch {
      // The creation hook reports the refusal or unconfirmed result.
    } finally {
      settlement.finish(entry);
    }
  }

  return (
    <Dialog open={open} onOpenChange={settlement.changeOpen}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-[425px] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add Treasury Bill</DialogTitle>
          <DialogDescription>Use the figures from your purchase confirmation and choose the ZMW account the bill matures into.</DialogDescription>
        </DialogHeader>

        <Form {...form}>
          <form className="space-y-4" onSubmit={event => {
            const draft = settlement.captureDraft(form.getValues);
            return form.handleSubmit(values => onSubmit(values, draft))(event);
          }}>
            <FormField
              control={form.control}
              name="tbillName"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>T-Bill Name</FormLabel>
                  <FormControl>
                    <Input placeholder="e.g. GRZ 364-Day T-Bill" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField control={form.control} name="accountId" render={({ field }) => (
              <TBillSettlementAccountField
                value={settlement.choice.id ?? ""}
                onChange={id => { if (settlement.select(id)) field.onChange(id); }}
                accounts={settlement.accounts}
                read={{ phase: settlement.phase, online: settlement.online, lost: settlement.choice.lost, retry: settlement.retry }}
              />
            )} />

            <div className="grid grid-cols-2 gap-4">
              <FormField
                control={form.control}
                name="isin"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>ISIN (Optional)</FormLabel>
                    <FormControl>
                      <Input placeholder="ZM..." {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="tenorDays"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Tenor (Days)</FormLabel>
                    <Select
                      onValueChange={(val) => {
                        field.onChange(val);
                        setMaturityFrom(form.getValues("purchaseDate"), Number(val));
                      }}
                      defaultValue={field.value.toString()}
                    >
                      <FormControl>
                        <SelectTrigger>
                          <SelectValue placeholder="Select tenor" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        <SelectItem value="91">91 Days</SelectItem>
                        <SelectItem value="182">182 Days</SelectItem>
                        <SelectItem value="273">273 Days</SelectItem>
                        <SelectItem value="364">364 Days</SelectItem>
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <FormField
                control={form.control}
                name="faceValue"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Face Value (ZMW)</FormLabel>
                    <FormControl>
                      <Input type="number" step="0.01" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="purchasePrice"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Purchase Cost</FormLabel>
                    <FormControl>
                      <Input type="number" step="0.01" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <FormField
                control={form.control}
                name="purchaseDate"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Purchase Date</FormLabel>
                    <FormControl>
                      <Input
                        type="date"
                        {...field}
                        onChange={(e) => {
                          field.onChange(e);
                          setMaturityFrom(e.target.value, Number(form.getValues("tenorDays")));
                        }}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="maturityDate"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Maturity Date</FormLabel>
                    <FormControl>
                      <Input type="date" {...field} />
                    </FormControl>
                    <FormDescription>
                      {daysHeld > 0 ? `${daysHeld} days from purchase, used for the yield.` : "Must fall after the purchase date."}
                      {daysHeld > Number(tenorDays) && <span className="block">{LONGER_THAN_TENOR}</span>}
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => settlement.changeOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={createTBill.isPending || settlement.blocked}
                className="bg-orange-600 hover:bg-orange-700 text-white"
              >
                {createTBill.isPending && (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                )}
                Add T-Bill
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
