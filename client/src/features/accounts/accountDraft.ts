import type { Account, AccountSettings, UpdateAccountInput } from "@/lib/api";
import { parseMoneyString } from "@/lib/money";

/** What the Edit account window holds while a member types. */
export interface AccountDraft extends Required<AccountSettings> {
  name: string;
  type: Account["type"];
  institution: string;
  estimatedValue: string;
  purchaseDate: string;
  address: string;
}

export function draftOf(account: Account): AccountDraft {
  return {
    name: account.name,
    type: account.type,
    institution: account.institution || "",
    estimatedValue: account.estimatedValue || "",
    purchaseDate: account.purchaseDate || "",
    address: account.address || "",
    isHidden: account.isHidden,
    excludeFromNetWorth: account.excludeFromNetWorth || false,
    hideTransactions: account.hideTransactions || false,
  };
}

const cents = (value: string) => value && parseMoneyString(value).toFixed(2);
const holdsProperty = (type: Account["type"]) => type === "real_estate" || type === "vehicle";

function propertyChanges(base: Account, draft: AccountDraft): UpdateAccountInput {
  if (!holdsProperty(draft.type)) {
    return holdsProperty(base.type) ? { estimatedValue: null, purchaseDate: null, address: null } : {};
  }
  const saved = draftOf(base);
  // "55" and the "55.00" it is stored as are the same value, so a retry does not save it twice.
  const estimatedValue = cents(draft.estimatedValue.trim());
  const purchaseDate = draft.purchaseDate.trim();
  // Only real estate has an address.
  const address = draft.type === "real_estate" ? draft.address.trim() : "";
  return {
    ...(estimatedValue !== cents(saved.estimatedValue) && { estimatedValue: estimatedValue || null }),
    ...(purchaseDate !== saved.purchaseDate && { purchaseDate: purchaseDate || null }),
    ...(address !== saved.address && { address: address || null }),
  };
}

/** Only the fields this edit changed, so a save never sends back a value the member did not touch. */
export function accountChanges(base: Account, draft: AccountDraft): UpdateAccountInput {
  const name = draft.name.trim();
  const institution = draft.institution.trim();
  return {
    ...(name !== base.name && { name }),
    ...(draft.type !== base.type && { type: draft.type }),
    // An empty string clears it. An omitted field would leave the old institution in place.
    ...(institution !== (base.institution || "") && { institution }),
    ...propertyChanges(base, draft),
  };
}

export function visibilityChanges(base: Account, draft: AccountDraft): AccountSettings {
  const saved = draftOf(base);
  return {
    ...(draft.isHidden !== saved.isHidden && { isHidden: draft.isHidden }),
    ...(draft.excludeFromNetWorth !== saved.excludeFromNetWorth && { excludeFromNetWorth: draft.excludeFromNetWorth }),
    ...(draft.hideTransactions !== saved.hideTransactions && { hideTransactions: draft.hideTransactions }),
  };
}
