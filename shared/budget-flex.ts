/**
 * The Flexible budget covers every grouped expense that is neither in a Fixed
 * group (one with a limit for the whole group) nor in a Non-Monthly group,
 * which a household marks by name. The budget page and the server share this
 * rule, so no expense counts against two of the three.
 */
export const NON_MONTHLY_GROUP_MARKER = "non-monthly";

export const isNonMonthlyGroup = (group: { name: string }): boolean =>
  group.name.toLowerCase().includes(NON_MONTHLY_GROUP_MARKER);
