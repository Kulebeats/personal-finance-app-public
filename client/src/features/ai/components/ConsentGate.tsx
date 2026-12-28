/**
 * ConsentGate — consent-first flow for Thandi (spec UI-AI-002).
 *
 * Rendered instead of the composer while household AI consent is absent or
 * needs re-consent. POST /api/ai/consent is admin+ only (SEC-RBAC-001), so
 * non-admin members get a non-actionable notice instead of a button that
 * would 403. R17: the disclosure (v2.0) names both external processors —
 * Anthropic Claude first, Google Gemini as the backup — and no longer promises
 * that every personal identifier is removed (typed questions can contain
 * personal information). Draft copy from the completion spec §3, pending
 * product/privacy review.
 */
import { useCallback, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useUpdateAIConsent, type AIConsentStatus } from "@/hooks/use-settings";
import { AI_DISCLOSURE_VERSION, AIDisclosure } from "./AIDisclosure";
import { ConsentAuthorityFeedback, useConsentAuthority } from "./ConsentAuthority";

interface ConsentGateProps {
  consent: AIConsentStatus;
}

export function ConsentGate({ consent }: ConsentGateProps) {
  const authority = useConsentAuthority();
  const client = useQueryClient();
  // Observe the parent's consent query without starting a second read in the gate.
  const subscribe = useCallback((notify: () => void) => client.getQueryCache().subscribe(notify), [client]);
  const readUnavailable = useCallback(() => {
    const state = client.getQueryState(["aiConsent"]);
    return !!state && (state.status !== "success" || state.fetchStatus !== "idle" || state.isInvalidated);
  }, [client]);
  const waiting = useSyncExternalStore(subscribe, readUnavailable, readUnavailable);
  const updateConsent = useUpdateAIConsent({ consent: waiting ? undefined : consent, profileId: authority.profileId, member: authority.member });
  const online = updateConsent.online !== false;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center gap-2 space-y-0">
        <ShieldCheck className="h-5 w-5 text-primary" aria-hidden="true" />
        <CardTitle>
          {consent.needsReconsent
            ? "Review our updated AI disclosure"
            : "Enable Thandi for your household"}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm text-muted-foreground">
        {consent.needsReconsent && (
          <p className="font-medium text-foreground">
            Our AI disclosure has been updated — please review and re-consent
            before continuing.
          </p>
        )}
        <AIDisclosure />
        <p>
          By continuing, you grant household-level consent. A household owner
          or administrator can revoke consent any time in Settings.
        </p>
        <p className="font-medium text-foreground">
          Not financial advice. For personalized advice, consult a qualified
          professional.
        </p>
        {!online && <p role="status">Connect to the internet to change AI consent.</p>}
        {online && waiting && <p role="status">Checking AI consent…</p>}
        <ConsentAuthorityFeedback authority={authority} online={online} />
        {authority.canManage ? (
          <div>
            <Button
              onClick={() =>
                updateConsent.mutate({ consentGiven: true, consentVersion: AI_DISCLOSURE_VERSION })
              }
              disabled={!online || waiting || updateConsent.isPending}
            >
              {updateConsent.isPending && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
              )}
              Enable Thandi
            </Button>
          </div>
        ) : authority.role && (
          <p role="note">
            Ask a household owner or administrator to enable or disable AI
            processing.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
