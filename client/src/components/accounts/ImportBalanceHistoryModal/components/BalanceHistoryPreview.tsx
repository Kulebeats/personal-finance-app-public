// ImportBalanceHistoryModal: parsed-row preview table and the CSV format note.
import { parseMoneyInputNumber } from "@/lib/money";

export function BalanceHistoryPreviewTable({ parsedData }: { parsedData: Array<{ date: string; amount: string }> }) {
  return (
    <div className="border rounded-md overflow-hidden max-h-48 overflow-y-auto">
      <table className="w-full text-sm">
        <thead className="bg-muted/50 sticky top-0">
          <tr>
            <th className="px-3 py-2 text-left font-medium">Date</th>
            <th className="px-3 py-2 text-right font-medium">Amount</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/50">
          {parsedData.slice(0, 10).map((entry, i) => (
            <tr key={i}>
              <td className="px-3 py-2">{entry.date}</td>
              <td className="px-3 py-2 text-right font-mono">
                {parseMoneyInputNumber(entry.amount)?.toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                }) ?? entry.amount}
              </td>
            </tr>
          ))}
          {parsedData.length > 10 && (
            <tr>
              <td colSpan={2} className="px-3 py-2 text-center text-muted-foreground">
                ... and {parsedData.length - 10} more entries
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

export function BalanceCsvFormatInfo() {
  return (
    <div className="p-3 bg-muted/30 rounded-md">
      <p className="text-xs font-medium text-muted-foreground mb-1">
        Required CSV format (2 columns):
      </p>
      <p className="text-xs text-muted-foreground">
        Date (YYYY-MM-DD, not in the future), Amount
      </p>
      <p className="text-xs text-muted-foreground mt-1">
        For credit cards and loans, enter the amount owed as a positive number
        (500.00). Use a negative number only when the account is in credit.
      </p>
    </div>
  );
}
