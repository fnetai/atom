// UX1, SC1, AC8: the place of who signed in: their name, and the way out. On a phone it opens
// from the avatar in Home's top bar; on a wide screen the avatar at the foot of the side bar, or of the rail, opens it.

import { up } from "../address";
import { me, openFind } from "../state";
import { signOut } from "../session";
import { Avatar, Button, LiveBanner, Pane, TopBar } from "../ui/components";
import { sideBar } from "../ui/layout";

export function You() {
  const wide = sideBar.value;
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
        </div>
      </Pane>
    </>
  );
}
