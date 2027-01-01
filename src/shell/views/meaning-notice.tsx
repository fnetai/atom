// SM11: shell-wide one-time outside-service notice banner, lazy-loaded only when pending
// so Home stays well within SH4's 150 KiB budget.

import { dismissMeaningNotice, meaningNoticeBusy, OUTSIDE_NOTICE_BANNER_TEXT } from "../meaning-data";
import { Banner } from "../ui/components";

export function MeaningNotice() {
  return (
    <div class="shell-update-banner" data-meaning-notice="1">
      <Banner
        tone="info"
        action={{ label: "OK", busy: meaningNoticeBusy.value, onClick: () => void dismissMeaningNotice() }}
      >
        {OUTSIDE_NOTICE_BANNER_TEXT}
      </Banner>
    </div>
  );
}
