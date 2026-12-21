// FL13, FL15, SH11: built-in `@avioos/json` app for `atom.file.json`.

import { mountFileEditor, type AppRunProps } from "../shared/file-io";
import { createStructuredWorkspace } from "../shared/structured";
import { ensureStyles } from "../shared/theme";

export function createApp({ container }: { container: HTMLElement }) {
  return {
    run(props: AppRunProps) {
      ensureStyles(container.ownerDocument);
      return mountFileEditor({
        container,
        props,
        kindLabel: "JSON",
        buildWorkspace: createStructuredWorkspace("json"),
      });
    },
  };
}
