// AC10 (the-activity.md): lazily loaded "Show runs" Filter sheet extracted from `activity.tsx`
// so `Sheet` stays out of Activity's initial chunk graph (SH4).

import type { RunsFilter } from "../activity-data";
import { List } from "../ui/components";
import { Row } from "../ui/row";
import { Sheet } from "../ui/sheet";

export function ActivityFilterSheet({
  filter,
  onApply,
  onClose,
}: {
  filter: RunsFilter;
  onApply: (next: RunsFilter) => void;
  onClose: () => void;
}) {
  return (
    <Sheet title="Show runs" cancel="Cancel" onClose={onClose}>
      <List label="Show runs" inset>
        <Row title="All runs" checked={filter === "all"} onClick={() => onApply("all")} />
        <Row title="Active" checked={filter === "active"} onClick={() => onApply("active")} />
        <Row title="Problems" checked={filter === "problems"} onClick={() => onApply("problems")} />
      </List>
    </Sheet>
  );
}
