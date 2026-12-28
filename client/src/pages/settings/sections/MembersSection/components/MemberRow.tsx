/**
 * One household member row: avatar, name, email (managers and self only),
 * role badge, join date, the role select, ownership transfer and remove.
 * MemberList owns authority, mutation state and the removal confirmation.
 */

import { useLayoutEffect, useState } from "react";
import { isHouseholdActionOnline } from "@/hooks/household-action-online";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Trash2, Crown, Shield, Eye, Briefcase } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatDistanceToNow } from "date-fns";
import type { HouseholdMember } from "@/hooks/use-settings";
import type { HouseholdRole } from "@shared/household-members";
import { TransferOwnershipAction } from "./TransferOwnershipAction";

const roleIcons = {
  owner: Crown,
  admin: Shield,
  member: Briefcase,
  view_only: Eye,
  professional: Briefcase,
};

const roleLabels = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  view_only: "View Only",
  professional: "Professional (read-only)",
};

const roleColors = {
  owner: "bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-300 dark:border-amber-700",
  admin: "bg-blue-500/10 text-blue-700 dark:text-blue-400 border-blue-300 dark:border-blue-700",
  member: "bg-green-500/10 text-green-700 dark:text-green-400 border-green-300 dark:border-green-700",
  view_only: "bg-muted/50 text-muted-foreground border-border",
  professional: "bg-purple-500/10 text-purple-700 dark:text-purple-400 border-purple-300 dark:border-purple-700",
};

const getInitials = (name: string, email: string) => {
  if (name.trim()) {
    return name
      .split(" ")
      .map((n) => n[0])
      .join("")
      .toUpperCase()
      .slice(0, 2);
  }
  return email.slice(0, 2).toUpperCase();
};

interface MemberRowProps {
  member: HouseholdMember;
  currentUserId: string | undefined;
  canManageRoles: boolean;
  isActorOwner: boolean;
  canEditRole: boolean;
  isRolePending: boolean;
  removalBlocked: boolean;
  isOnline: boolean;
  connectionLossCount: number;
  focusMemberList: () => void;
  handleRoleChange: (member: HouseholdMember, newRole: HouseholdRole) => void;
  handleRemoveMember: (member: HouseholdMember, trigger: HTMLButtonElement) => void;
}

export function MemberRow({
  member,
  currentUserId,
  canManageRoles,
  isActorOwner,
  canEditRole,
  isRolePending,
  removalBlocked,
  isOnline,
  connectionLossCount,
  focusMemberList,
  handleRoleChange,
  handleRemoveMember,
}: MemberRowProps) {
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  const roleMenuOpen = isOnline && openedAt === connectionLossCount;
  useLayoutEffect(() => {
    setOpenedAt(null);
  }, [canEditRole, currentUserId, isActorOwner, member.role, member.joinedAt]);

  const Icon = roleIcons[member.role as keyof typeof roleIcons];
  const isCurrentUser = member.userId === currentUserId;
  const isOwner = member.role === "owner";

  return (
    <div
      className="flex items-center gap-4 p-4 rounded-lg border bg-card hover:bg-accent/50 transition-colors"
    >
      <Avatar className="h-12 w-12">
        <AvatarFallback className="bg-primary/10 text-primary font-semibold">
          {getInitials(member.name, member.email ?? "")}
        </AvatarFallback>
      </Avatar>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <p className="font-medium truncate">
            {member.name}
          </p>
          {isCurrentUser && (
            <Badge variant="outline" className="text-xs">
              You
            </Badge>
          )}
        </div>
        {(canManageRoles || isCurrentUser) && (
          <p className="text-sm text-muted-foreground truncate">
            {member.email}
          </p>
        )}
        <div className="flex items-center gap-2 mt-1">
          <Badge
            variant="outline"
            className={cn(
              "text-xs",
              roleColors[member.role as keyof typeof roleColors],
            )}
          >
            {Icon && <Icon className="w-3 h-3 mr-1" />}
            {roleLabels[member.role as keyof typeof roleLabels]}
          </Badge>
          <span className="text-xs text-muted-foreground">
            Joined{" "}
            {member.joinedAt
              ? formatDistanceToNow(new Date(member.joinedAt), { addSuffix: true })
              : "recently"}
          </span>
        </div>
      </div>

      <div className="flex items-center gap-2">
        {canEditRole ? (
          <Select
            value={member.role}
            open={roleMenuOpen}
            onOpenChange={open => setOpenedAt(open && isHouseholdActionOnline() ? connectionLossCount : null)}
            onValueChange={(role) =>
              handleRoleChange(member, role as HouseholdRole)
            }
            disabled={isRolePending || !isOnline}
          >
            <SelectTrigger className="w-[140px]" aria-label={`Change role for ${member.name}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent onCloseAutoFocus={event => {
              if (isHouseholdActionOnline()) return;
              event.preventDefault();
              focusMemberList();
            }}>
              {isActorOwner && (
                <SelectItem value="admin">
                  <div className="flex items-center gap-2">
                    <Shield className="w-4 h-4" />
                    <span>Admin</span>
                  </div>
                </SelectItem>
              )}
              <SelectItem value="member">
                <div className="flex items-center gap-2">
                  <Briefcase className="w-4 h-4" />
                  <span>Member</span>
                </div>
              </SelectItem>
              <SelectItem value="view_only">
                <div className="flex items-center gap-2">
                  <Eye className="w-4 h-4" />
                  <span>View Only</span>
                </div>
              </SelectItem>
              <SelectItem value="professional">
                <div className="flex items-center gap-2">
                  <Briefcase className="w-4 h-4" />
                  <span>{roleLabels.professional}</span>
                </div>
              </SelectItem>
            </SelectContent>
          </Select>
        ) : (
          <div className="w-[140px] text-sm text-muted-foreground text-center">
            {isOwner
              ? "Cannot change"
              : isCurrentUser
                ? "Your role"
                : "No permission"}
          </div>
        )}

        {isActorOwner && !isCurrentUser && (
          <TransferOwnershipAction memberUserId={member.userId} memberName={member.name} />
        )}

        {canEditRole && (
          <Button
            variant="ghost"
            size="sm"
            onClick={(event) => handleRemoveMember(member, event.currentTarget)}
            aria-disabled={removalBlocked}
            className="text-destructive hover:text-destructive aria-disabled:opacity-50"
            aria-label={`Remove ${member.name} from household`}
          >
            <Trash2 className="w-4 h-4" aria-hidden="true" />
          </Button>
        )}
      </div>
    </div>
  );
}
