/**
 * CategoryStatsGrid - Extracted from CategoryList (Rule 2 LOC)
 * Total / budget / spent / filtered-results tiles.
 */
interface CategoryStatsGridProps {
  categoryStats: {
    active: number;
    archived: number;
    total: number;
    totalBudget: number;
    totalSpent: number;
  };
  filteredCount: number;
}

export function CategoryStatsGrid({
  categoryStats,
  filteredCount,
}: CategoryStatsGridProps) {
  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
      <div className="bg-muted p-3 rounded-lg">
        <div className="font-medium">Total Categories</div>
        <div className="text-2xl font-bold">{categoryStats.total}</div>
        <div className="text-muted-foreground">
          {categoryStats.active} active, {categoryStats.archived} archived
        </div>
      </div>

      <div className="bg-muted p-3 rounded-lg">
        <div className="font-medium">Total Budget</div>
        <div className="text-2xl font-bold">
          ${categoryStats.totalBudget.toLocaleString()}
        </div>
      </div>

      <div className="bg-muted p-3 rounded-lg">
        <div className="font-medium">Total Spent</div>
        <div className="text-2xl font-bold">
          ${categoryStats.totalSpent.toLocaleString()}
        </div>
      </div>

      <div className="bg-muted p-3 rounded-lg">
        <div className="font-medium">Filtered Results</div>
        <div className="text-2xl font-bold">
          {filteredCount}
        </div>
      </div>
    </div>
  );
}
