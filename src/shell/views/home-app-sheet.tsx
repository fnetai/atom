// UX12, SH4: Home's app tile sheet, loaded lazily when a person presses an app tile.

import { go } from "../address";
import type { App } from "../state";
import { Sheet } from "../ui/sheet";
import { asWords } from "../wording";

export function HomeAppSheet({ app, directory, onClose }: { app: App; directory: string | null; onClose: () => void }) {
  return (
    <Sheet
      title={asWords(app.name)}
      shown
      cancel="Cancel"
      primary={{
        label: directory === null ? "Go to Atoms" : "Go to My Atoms",
        onClick: () => {
          onClose();
          go({ place: "atoms", id: directory });
        },
      }}
      onClose={onClose}
    >
      <p class="app-next">{`Choose an atom in Atoms, then Open in ${asWords(app.name)}.`}</p>
    </Sheet>
  );
}
