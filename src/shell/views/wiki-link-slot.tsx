// GR4, d7: tiny lazy slot mounted inside Atoms and standalone AppView so Home's entry chunk
// stays within SH4's budget. Loads `wiki-link-host.tsx` only when a reader link opens the Create
// sheet or shows the quiet bottom status line (both Atoms and AppView preload `sheetCss` and
// `undoToastCss`).

import { lazyPart } from "../lazy-part";
import { clearWikiLinkUi, wikiLinkOffer, wikiLinkStatus } from "../wiki-link-ui";

const LazyWikiLinkHost = lazyPart({
  load: () => import("./wiki-link-host").then(m => m.WikiLinkHost),
  mode: "quiet",
  onFail: clearWikiLinkUi,
});

export function WikiLinkSlot() {
  if (wikiLinkOffer.value === null && wikiLinkStatus.value === null) return null;
  return <LazyWikiLinkHost />;
}
