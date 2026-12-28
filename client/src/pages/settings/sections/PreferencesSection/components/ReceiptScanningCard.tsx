import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import { Separator } from "@/components/ui/separator";
import type { UserPreferences, UpdatePersonalPreference } from "@/hooks/use-settings";

interface ReceiptScanningCardProps {
  preferences: UserPreferences;
  onUpdate: UpdatePersonalPreference;
}

export function ReceiptScanningCard({
  preferences,
  onUpdate,
}: ReceiptScanningCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Receipt Scanning</CardTitle>
        <CardDescription>
          Scans save extracted details as a draft for you to review.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between">
          <div className="space-y-0.5">
            <Label htmlFor="auto-create-receipt">
              Automatically match or create transactions
            </Label>
            <p className="text-sm text-muted-foreground">
              Allow automatic matching or expense creation when manual review is off,
              the amount and currency are clear, and the scan meets your confidence threshold.
            </p>
          </div>
          <Switch
            id="auto-create-receipt"
            checked={preferences?.autoCreateFromReceipt}
            onCheckedChange={(checked) =>
              onUpdate("autoCreateFromReceipt", checked)
            }
          />
        </div>
        <Separator />
        <div className="flex items-center justify-between">
          <div className="space-y-0.5">
            <Label htmlFor="require-ocr-review">Require manual review</Label>
            <p className="text-sm text-muted-foreground">
              Review the draft before it can be matched to a transaction or used to create an expense.
            </p>
          </div>
          <Switch
            id="require-ocr-review"
            checked={preferences?.requireOcrReview}
            onCheckedChange={(checked) => onUpdate("requireOcrReview", checked)}
          />
        </div>
        <Separator />
        <div className="space-y-4 pt-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="ocr-threshold">OCR Confidence Threshold</Label>
            <span className="text-sm font-medium">
              {preferences?.ocrConfidenceThreshold}%
            </span>
          </div>
          <Slider
            id="ocr-threshold"
            aria-label="OCR Confidence Threshold"
            min={0}
            max={100}
            step={1}
            value={[preferences.ocrConfidenceThreshold]}
            onValueChange={(value) =>
              onUpdate("ocrConfidenceThreshold", value[0])
            }
          />
          <p className="text-sm text-muted-foreground">
            Minimum confidence for automatic matching or expense creation.
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
