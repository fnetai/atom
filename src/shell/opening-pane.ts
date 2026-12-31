// Pure pane types and frame-visibility predicate shared by `opening-load.ts` and `opening-owner.ts`
// with zero DOM or shell-state imports so server tests importing `opening-owner.ts` stay DOM-free.

export type OpeningPaneState =
  | { kind: "idle" }
  | { kind: "waiting"; atomId: string }
  | { kind: "app"; atomId: string; appId: string }
  | { kind: "folder"; atomId: string }
  | { kind: "no-app"; atomId: string }
  | { kind: "unconsented"; atomId: string; appId: string }
  | { kind: "failed"; atomId: string; message: string; mode?: "read" | "edit"; caret?: "end"; appId?: string };

/** UX11: true when a drawn frame must be hidden (navigation seeking or waiting on a slow open). */
export function shouldHideDrawnFrame(pane: { readonly kind: OpeningPaneState["kind"] }, seeking: boolean): boolean {
  return seeking || pane.kind === "waiting";
}
