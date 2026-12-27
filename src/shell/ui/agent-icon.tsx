// AG14: rounded-square sign distinguishing an agent's request from a flow's ask by shape alone.
// Kept in its own small module so views that only need this sign do not load `ui/icons.tsx` (SH4).

export function AgentIcon({ kind, small }: { kind?: boolean; small?: boolean } = {}) {
  return (
    <svg class={kind ? "icon kind" : small ? "icon small" : "icon"} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4" y="4" width="16" height="16" rx="4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
      <circle cx="12" cy="12" r="2.5" fill="none" stroke="currentColor" stroke-width="1.75" />
    </svg>
  );
}
