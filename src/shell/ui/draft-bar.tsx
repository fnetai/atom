// UX7: shared status strip shown above a view or frame with a sentence and at most one action.
// Zero domain imports: knows no file and no draft.

import type { ComponentChildren } from "preact";

export function DraftBar({
  message,
  action,
}: {
  message: ComponentChildren;
  action?: { label: string; disabled?: boolean; onClick: () => void };
}) {
  return (
    <div class="draft-bar" role="status">
      <span class="draft-bar-text">{message}</span>
      {action ? (
        <button type="button" class="button plain small draft-bar-action" disabled={action.disabled} onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
    </div>
  );
}
