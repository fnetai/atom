// Which cookies does a browser keep and send back on plain http on this machine? Rule A4
// (.justai/expert/contract/who-is-asking.md) is written from what this shows.
//
//   bun bench/cookies-on-loopback.ts <file for the answers> [port]
//
// Then open http://localhost:<port>/ and http://127.0.0.1:<port>/ in each browser. The page
// is given three cookies (with the __Host- prefix and Secure; Secure; neither) and asks the
// server once more; the server writes one line of JSON for each visit: which of the three
// came back, and whether the page is a secure context. (Whether a passkey can be made there
// is not measured: the WebAuthn standard refuses an IP address as a domain, so a passkey can
// be made on http://localhost and not on http://127.0.0.1.) The answers of the measurement
// the rule was written from are in cookies-on-loopback.answers.jsonl, beside this file.
import { appendFileSync } from "node:fs";
const out = process.argv[2]!;
const page = `<!doctype html><meta charset="utf-8"><title>Atom: a look at cookies on localhost</title>
<p>Atom: a look at cookies on localhost. This tab can be closed.</p>
<script>
fetch("/check?secure=" + window.isSecureContext, { credentials: "same-origin" }).then(() => { document.body.append("done"); });
</script>`;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.argv[3] ?? 48731),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/check") {
      // Only the three cookies of this page: the browser may send others it keeps for localhost.
      const cookies = (req.headers.get("cookie") ?? "").split(";").map(c => c.trim().split("=")[0]!).filter(name => name.includes("atom-")).sort();
      const agent = req.headers.get("user-agent") ?? "";
      const name = agent.includes("Firefox") ? "Firefox" : agent.includes("Chrome") ? "Chrome" : agent.includes("Safari") ? "Safari" : "another";
      const version = agent.match(/(?:Firefox|Chrome|Version)\/(\d+(?:\.\d+)?)/)?.[1] ?? "";
      const measured = new Date().toISOString().slice(0, 10);
      const system = process.platform === "darwin" ? "macOS" : process.platform;
      appendFileSync(out, JSON.stringify({ measured, system, browser: `${name} ${version}`, host: url.host, secureContext: url.searchParams.get("secure") === "true", atomCookiesSentBack: cookies }) + "\n");
      return new Response("ok");
    }
    const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    headers.append("set-cookie", "__Host-atom-a=1; Path=/; Secure; HttpOnly; SameSite=Lax");
    headers.append("set-cookie", "atom-b=1; Path=/; Secure; HttpOnly; SameSite=Lax");
    headers.append("set-cookie", "atom-c=1; Path=/; HttpOnly; SameSite=Lax");
    return new Response(page, { headers });
  },
});
console.log("listening", server.url.href);
