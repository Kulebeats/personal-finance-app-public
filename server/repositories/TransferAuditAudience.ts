/** A transfer audit is shared only if every contributing leg and account is explicitly shared. */
export function hasPrivateTransferComponent(rows: readonly { isPrivate: boolean | null }[]): boolean {
  return rows.some(row => row.isPrivate !== false);
}
