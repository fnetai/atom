// OW9: recovery banners shown on Home when an administrator recovered from the machine.
// Lazy-loaded by Home only when pending recovery notices exist so Home's entry bundle stays light (SH4).

import { api } from "../api";
import { bannerNotMe, bannerOk, recoveredOther, recoveredSelf, whereAvioosRuns } from "../words";
import { me } from "../state";
import { Banner } from "../ui/components";
import { saidWhenInSentence } from "../when-fully";

export interface RecoveryMark {
  id: string;
  user: { id: string; name: string };
  at: string;
  by: string;
  way: string;
  can_dismiss: boolean;
  can_revoke: boolean;
}

export function RecoveryBanners({
  recoveries,
  platform,
  local,
  onRemove,
}: {
  recoveries: RecoveryMark[];
  platform: string | null;
  local: boolean;
  onRemove: (id: string) => void;
}) {
  const where = whereAvioosRuns(platform, local);
  return (
    <>
      {recoveries.map(rec => {
        const when = saidWhenInSentence(rec.at);
        const text = rec.user.id === me.value?.id ? recoveredSelf(where, when) : recoveredOther(rec.user.name, where, when);
        return (
          <Banner
            key={rec.id}
            tone="info"
            action={
              rec.can_dismiss
                ? {
                    label: bannerOk,
                    onClick: () => {
                      void api(`/api/v1/me/recoveries/${encodeURIComponent(rec.id)}/dismiss`, { method: "POST", body: {} }).then(r => {
                        if (r.ok) onRemove(rec.id);
                      });
                    },
                  }
                : undefined
            }
            secondAction={
              rec.can_revoke
                ? {
                    label: bannerNotMe,
                    danger: true,
                    onClick: () => {
                      void api(`/api/v1/me/recoveries/${encodeURIComponent(rec.id)}/revoke`, { method: "POST", body: {} }).then(r => {
                        if (r.ok) onRemove(rec.id);
                      });
                    },
                  }
                : undefined
            }
          >
            {text}
          </Banner>
        );
      })}
    </>
  );
}
