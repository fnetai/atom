// UX1, SC1, AC8: the place of who signed in: their name, and the way out. On a phone it opens
// from the avatar in Home's top bar; on a wide screen the avatar at the foot of the side bar, or of the rail, opens it.

import { useState } from "preact/hooks";
import { up } from "../address";
import { levels } from "../first-level";
import { me, openFind } from "../state";
import { signOut } from "../session";
import { Avatar, Button, LiveBanner, Pane, TopBar } from "../ui/components";
import { sideBar } from "../ui/layout";
import { FRESHNESS_NOTICE_TEXT, UpdateSheet, useSystemUpdate } from "../update-data";

export function You() {
  const wide = sideBar.value;
  const update = useSystemUpdate(levels.value === null || levels.value.vault);
  const [updating, setUpdating] = useState(false);
  return (
    <>
      <TopBar title="You" back={wide ? undefined : { label: "Home", onClick: () => up({ place: "home" }, true) }} search={wide ? undefined : openFind} />
      <LiveBanner />
      <Pane id="you" label="You" main print>
        <div class="you">
          <Avatar name={me.value?.name} />
          <p class="you-name">{me.value?.name}</p>
          <Button kind="plain" onClick={() => void signOut()}>
            Sign out
          </Button>
          {update?.available || update?.notice === "release.expired" ? (
            <div class="you-foot">
              {update.available ? (
                <>
                  <p>{`Update available: avioos ${update.available.version}`}</p>
                  <Button kind="plain" onClick={() => setUpdating(true)}>
                    Update
                  </Button>
                </>
              ) : null}
              {update.notice === "release.expired" ? <p>{FRESHNESS_NOTICE_TEXT}</p> : null}
            </div>
          ) : null}
        </div>
      </Pane>
      {updating && update?.available ? <UpdateSheet available={update.available} notice={update.notice} onClose={() => setUpdating(false)} /> : null}
    </>
  );
}
