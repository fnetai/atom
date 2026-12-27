// VT11, FL4, SH4: lock icon for protected folders, kept in its own tiny file so empty-view.tsx
// never pulls all of ui/icons.tsx into lazy views (and Home's entry chunk stays lean).

export function VaultIcon({ plain }: { plain?: boolean } = {}) {
  return (
    <svg class={plain ? "icon" : "icon kind"} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4" y="10" width="16" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.75" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      <circle cx="12" cy="15" r="1.25" fill="currentColor" />
    </svg>
  );
}
