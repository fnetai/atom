// UX1, SC1: the place of who signed in: their name, and the way out. On a phone it is a place of
// the tab bar; on a wide screen the avatar at the foot of the side bar, or of the rail, opens it.

import { me, openFind } from "../state";
import { signOut } from "../session";
import { Avatar, Button, LiveBanner, Pane, TopBar } from "../ui/components";
import { sideBar } from "../ui/layout";

export function You() {
  return (
    <>
      <TopBar title="You" search={sideBar.value ? undefined : openFind} />
      <LiveBanner />
      <Pane id="you" label="You" main print>
        <div class="you">
          <Avatar name={me.value?.name} />
          <p class="you-name">{me.value?.name}</p>
          <Button kind="plain" onClick={() => void signOut()}>
            Sign out
          </Button>
        </div>
      </Pane>
    </>
  );
}
