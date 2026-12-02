// EmailPasswordCard: email address, change dialog and verification actions.
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Mail, CheckCircle, AlertCircle, RefreshCw, X } from "lucide-react";
import type { EmailPasswordCardState } from "../useEmailPasswordCard";

export function EmailSection({ form }: { form: EmailPasswordCardState }) {
  const {
    security,
    changeEmail,
    resendVerification,
    cancelEmailChange,
    showEditEmail,
    setShowEditEmail,
    newEmail,
    setNewEmail,
    emailPassword,
    setEmailPassword,
    handleEmailChange,
  } = form;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <Label className="text-sm font-medium">Email</Label>
        <Dialog open={showEditEmail} onOpenChange={setShowEditEmail}>
          <DialogTrigger asChild>
            <Button variant="outline" size="sm">
              Edit email
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Change Email Address</DialogTitle>
              <DialogDescription>
                Enter your new email and current password to verify the
                change.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label htmlFor="new-email">New Email</Label>
                <Input
                  id="new-email"
                  type="email"
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                  placeholder="new@example.com"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="email-password">Current Password</Label>
                <Input
                  id="email-password"
                  type="password"
                  value={emailPassword}
                  onChange={(e) => setEmailPassword(e.target.value)}
                  placeholder="Enter your password"
                />
              </div>
            </div>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setShowEditEmail(false)}
              >
                Cancel
              </Button>
              <Button
                onClick={handleEmailChange}
                disabled={
                  !newEmail || !emailPassword || changeEmail.isPending
                }
              >
                {changeEmail.isPending ? "Sending..." : "Send Verification"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      <div className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg">
        <Mail className="h-5 w-5 text-muted-foreground" />
        <div className="flex-1">
          <p className="font-medium">{security?.email}</p>
          {security?.pendingEmail && (
            <p className="text-sm text-muted-foreground">
              Pending: {security.pendingEmail}
            </p>
          )}
        </div>
        {security?.emailVerified ? (
          <Badge
            variant="default"
            className="bg-green-500 hover:bg-green-600"
          >
            <CheckCircle className="w-3 h-3 mr-1" />
            Verified
          </Badge>
        ) : (
          <Badge
            variant="secondary"
            className="bg-amber-100 text-amber-800"
          >
            <AlertCircle className="w-3 h-3 mr-1" />
            Unverified
          </Badge>
        )}
      </div>

      {security?.pendingEmail && (
        <div className="flex items-center gap-2 text-sm">
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0 text-primary"
            onClick={() => resendVerification.mutate()}
            disabled={resendVerification.isPending}
          >
            <RefreshCw className="w-3 h-3 mr-1" />
            Resend verification
          </Button>
          <span className="text-muted-foreground">-</span>
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0 text-destructive"
            onClick={() => cancelEmailChange.mutate()}
            disabled={cancelEmailChange.isPending}
          >
            <X className="w-3 h-3 mr-1" />
            Cancel change
          </Button>
        </div>
      )}

      {!security?.emailVerified && !security?.pendingEmail && (
        <Button
          variant="link"
          size="sm"
          className="h-auto p-0"
          onClick={() => resendVerification.mutate()}
          disabled={resendVerification.isPending}
        >
          <RefreshCw className="w-3 h-3 mr-1" />
          Send verification email
        </Button>
      )}
    </div>
  );
}
