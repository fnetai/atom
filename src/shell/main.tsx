// The shell (SH1 to SH4, SH8 to SH13, SH17 of the-shell-and-its-apps.md; UX1 to UX8 of
// the-shell-for-people.md): Atom's own page, a client of the API as any program is, on Preact
// and its signals. This module starts it; the shell's frame is views/shell.tsx, each view a
// module of its own under views/, made of the design system under ui/.

import { render } from "preact";
import { follow } from "./address";
import { captureDoorFragment } from "./door-token";
import { pressEnds } from "./motion";
import { start } from "./session";
import { Shell } from "./views/shell";
import "./ui/tokens.css";
import "./ui/base.css";
import "./ui/components.css";
import "./ui/motion.css";

// OW4: strip any `/welcome` or `/approve` fragment BEFORE render or any request.
captureDoorFragment();
render(<Shell />, document.getElementById("atom")!);
follow();
pressEnds();
void start();
