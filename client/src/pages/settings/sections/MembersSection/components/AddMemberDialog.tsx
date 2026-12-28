import { useCallback, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { UserPlus, Loader2, Shield, Briefcase, Eye, GraduationCap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { InviteMemberRequest, InvitableRole } from "@shared/household-members";
import { useInviteMember } from "@/hooks/use-household-membership";
import { isHouseholdActionOnline, subscribeHouseholdConnectivity } from "@/hooks/household-action-online";
import { captureOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { ROLE_DESCRIPTIONS, ROLE_LABELS } from "../roleDescriptions";

interface AddMemberDialogProps {
  /** Only the owner may invite an admin (spec §A3). */
  canInviteAdmin: boolean;
  children?: React.ReactNode;
  rosterNotice?: React.ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

interface RoleOption {
  value: InvitableRole;
  label: string;
  icon: LucideIcon;
}

const DEFAULT_ROLE: InvitableRole = "member";
const ROLE_ICONS: ReadonlyArray<Omit<RoleOption, "label">> = [
  { value: "admin", icon: Shield },
  { value: "member", icon: Briefcase },
  { value: "view_only", icon: Eye },
  { value: "professional", icon: GraduationCap },
];
// AH-13: the same role lines as the members screen, so neither promises more than the server grants.
const ROLE_OPTIONS: readonly RoleOption[] = ROLE_ICONS.map(option => ({
  ...option, label: `${ROLE_LABELS[option.value]} - ${ROLE_DESCRIPTIONS[option.value]}`,
}));

/** AH-05: Add Member sends an email invitation (POST /api/household/invite). */
export function AddMemberDialog({ canInviteAdmin, children, rosterNotice, open: controlledOpen, onOpenChange }: AddMemberDialogProps) {
  const activeDraft = useRef<{ request: InviteMemberRequest; operation: OperationLifetime | null } | null>(null);
  const isDraftCurrent = useCallback((request: InviteMemberRequest) => {
    const draft = activeDraft.current;
    return draft?.request === request && draft.operation === captureOperationLifetime();
  }, []);
  const inviteMember = useInviteMember(isDraftCurrent);
  const online = useSyncExternalStore(subscribeHouseholdConnectivity, isHouseholdActionOnline, isHouseholdActionOnline);
  const offlineNoticeId = useId();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InvitableRole>(DEFAULT_ROLE);

  // Use controlled state if provided, otherwise use internal state
  const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const setIsOpen = (open: boolean) => {
    if (!open) activeDraft.current = null;
    (onOpenChange || setUncontrolledOpen)(open);
  };
  const roleOptions = ROLE_OPTIONS.filter((option) => canInviteAdmin || option.value !== "admin");
  const roleAllowed = roleOptions.some(option => option.value === role);
  const trimmedEmail = email.trim();

  // Parent-driven closure, permission changes and unmount all retire the pending draft.
  useLayoutEffect(() => () => { activeDraft.current = null; }, [isOpen, canInviteAdmin]);

  const handleInvite = () => {
    if (!isOpen || !isHouseholdActionOnline() || !trimmedEmail || !roleAllowed || inviteMember.isPending || activeDraft.current) return;
    const request = { email: trimmedEmail, role };
    activeDraft.current = { request, operation: captureOperationLifetime() };

    inviteMember.mutate(
      request,
      {
        onSuccess: () => {
          if (!isDraftCurrent(request)) return;
          setIsOpen(false);
          setEmail("");
          setRole(DEFAULT_ROLE);
        },
        onSettled: () => {
          if (activeDraft.current?.request === request) activeDraft.current = null;
        },
      },
    );
  };

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogTrigger asChild>
        {children || (
          <Button size="sm" className="bg-rose-500 hover:bg-rose-600">
            <UserPlus className="w-4 h-4 mr-2" />
            Add Member
          </Button>
        )}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Invite a household member</DialogTitle>
          <DialogDescription>
            The invitee can join by accepting the invitation while signed in with this email address.
          </DialogDescription>
        </DialogHeader>
        {rosterNotice}
        {!online && (
          <p id={offlineNoticeId} role="status" className="text-sm text-muted-foreground">
            You're offline. Reconnect to send this invitation.
          </p>
        )}
        <div className="space-y-4 pt-4">
          <div className="space-y-2">
            <Label htmlFor="member-email">Email address</Label>
            <Input
              id="member-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => {
                activeDraft.current = null;
                setEmail(e.target.value);
              }}
              placeholder="partner@example.com"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="member-role">Role</Label>
            <Select value={role} onValueChange={(value) => {
              activeDraft.current = null;
              setRole(value as InvitableRole);
            }}>
              <SelectTrigger id="member-role" aria-label="Select role for new member">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {roleOptions.map(({ value, label, icon: Icon }) => (
                  <SelectItem key={value} value={value}>
                    <div className="flex items-center gap-2">
                      <Icon className="w-4 h-4" aria-hidden="true" />
                      <span>{label}</span>
                    </div>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!roleAllowed && (
              <p role="alert" className="text-sm text-destructive">You no longer have permission to invite an admin. Choose another role.</p>
            )}
          </div>
          <Button
            onClick={handleInvite}
            disabled={!online || inviteMember.isPending || !trimmedEmail || !roleAllowed}
            aria-describedby={online ? undefined : offlineNoticeId}
            className="w-full bg-rose-500 hover:bg-rose-600"
          >
            {inviteMember.isPending ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                Sending...
              </>
            ) : (
              "Send invitation"
            )}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
