// UX10, SH4: shared lazy outline icons (folder, document, bin, vault) kept out of Home's entry chunk.
import type { ComponentChildren } from "preact";

const s = (body: ComponentChildren, cls: string, sw = 1.6) => (
  <svg class={cls} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width={sw} stroke-linecap="round" stroke-linejoin="round">{body}</svg>
);

export const FolderIcon = ({ plain }: { plain?: boolean } = {}) =>
  s(<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.4l2 2h8.6A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z" />, plain ? "icon" : "icon kind");

export const DocumentIcon = () =>
  s(<path d="M7 3.5h6.5L18 8v11a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19V5a1.5 1.5 0 0 1 1-1.5z M13.5 3.5V8H18" />, "icon kind");

export const BinIcon = ({ large }: { large?: boolean } = {}) =>
  s(<path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6" />, large ? "icon" : "atom-kind-icon", 1.7);

export const VaultIcon = ({ plain }: { plain?: boolean } = {}) =>
  s(
    <>
      <rect x="4" y="10" width="16" height="10" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
      <circle cx="12" cy="15" r="1.25" fill="currentColor" stroke="none" />
    </>,
    plain ? "icon" : "icon kind",
    1.75,
  );
