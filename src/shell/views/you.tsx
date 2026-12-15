// UX1: on a phone, the place of who signed in: their name, and the way out.

import { me, openFind } from "../state";
import { signOut } from "../session";
import { Avatar, Button, LiveBanner, TopBar } from "../ui/components";
import "./you.css";

export function You() {
  return (
    <>
      <TopBar title="You" search={openFind} />
      <LiveBanner />
      <div class="you">
        <Avatar name={me.value?.name} />
        <p class="you-name">{me.value?.name}</p>
        <Button kind="plain" onClick={() => void signOut()}>
          Sign out
        </Button>
      </div>
    </>
  );
}
