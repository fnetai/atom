// UX20, SH4: DetailPane in its own module so Activity and Waiting never pull in ListDetail.

import type { ComponentChildren } from "preact";
import { Pane } from "./components";

export function DetailPane({ split, id, label, children }: { split: boolean; id: string; label: string; children: ComponentChildren }) {
  return split ? (
    <>{children}</>
  ) : (
    <Pane key={id} id={id} label={label} main print>
      {children}
    </Pane>
  );
}
