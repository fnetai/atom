// SH11: Atom's frame page's own script, kept as text: it is sent to a browser as a classic script,
// and is no module of the server's.

export const FRAME_SCRIPT_TEXT = `// SH11: Atom's frame page's own script. It runs in the frame of no origin before anything of
// the app: it makes a channel, says to the window that framed it that it is ready, with one
// end of the channel, takes the props once on its own end, and only then imports the app's
// module and runs it. A page the frame navigates to never holds that end.
(() => {
  const script = document.currentScript;
  const entry = script && script.dataset.entry;
  const container = document.getElementById("atom-app");
  if (!entry || !container || window.parent === window) return;
  const channel = new MessageChannel();
  let ran = null;
  channel.port1.onmessage = async event => {
    channel.port1.onmessage = null;
    // Taken: the shell closes its end, and this one is closed with it.
    channel.port1.postMessage("taken");
    channel.port1.close();
    const props = event.data;
    const module = await import(new URL(entry, location.href).href);
    const create = typeof module.createApp === "function" ? module.createApp : module.default;
    const made = create({ container });
    const run = typeof made === "function" ? made : made.run;
    const res = run(props);
    ran = res && typeof res.then === "function" ? await res : res;
  };
  // Closing the app: what it gave back to stop (a plain function or an object with dispose) is called when the page is really leaving (not bfcache persisted).
  window.addEventListener("pagehide", event => {
    if (event && event.persisted) return;
    if (typeof ran === "function") ran();
    else if (ran && typeof ran.dispose === "function") ran.dispose();
  });
  window.parent.postMessage({ atom: "frame" }, "*", [channel.port2]);
})();
`;
