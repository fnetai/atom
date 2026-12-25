// Shared floating multi-select action bar (floats on desktop/tablet so rows stay still; docked on phone).

export interface SelectionBarAction {
  id: string;
  label: string;
  danger?: boolean;
  onSelect: () => void;
}

export function SelectionBar({
  count,
  actions,
  phone = false,
  label = "Selection",
  countText,
  onCancel,
}: {
  count: number;
  actions: readonly SelectionBarAction[];
  phone?: boolean;
  label?: string;
  countText?: string;
  onCancel?: () => void;
}) {
  return (
    <div class={phone ? "atoms-selection-bar phone" : "atoms-selection-bar"} role="region" aria-label={label}>
      <span class="atoms-selection-count">{countText ?? `${count} selected`}</span>
      <div class="atoms-selection-actions">
        {actions.map(action => (
          <button
            key={action.id}
            type="button"
            class={action.danger ? "atoms-sel-btn danger" : "atoms-sel-btn"}
            onClick={action.onSelect}
          >
            {action.label}
          </button>
        ))}
        {onCancel !== undefined ? (
          <button type="button" class="atoms-sel-btn" onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </div>
  );
}
