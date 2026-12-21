// FL13, FL15, SH11: built-in `@avioos/text` app for `atom.file` and `atom.file.text`.

import { mountFileEditor, type AppRunProps } from "../shared/file-io";
import { ensureStyles } from "../shared/theme";

export function createApp({ container }: { container: HTMLElement }) {
  return {
    run(props: AppRunProps) {
      ensureStyles(container.ownerDocument);
      return mountFileEditor({
        container,
        props,
        kindLabel: "Text",
      });
    },
  };
}
