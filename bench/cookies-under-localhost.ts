// Can a page on a name under localhost set a cookie that localhost, or another name under
// it, is then sent? The gateway's default of `*.localhost` on this machine rests on the
// answer (.justai/expert/contract/the-gateway.md, "What a served page can and cannot do").
//
//   bun bench/cookies-under-localhost.ts <file for the answers> [port]
//
// Then open http://x.localhost:<port>/ in each browser. The page is given a cookie of its
// own and one said for all of `localhost`, by a header; a script sets one more for
// `localhost` and one for `.localhost`. The browser is then sent, as a visitor following
// links is, to the same name, to `localhost` and to `y.localhost`, and the server writes
// one line of JSON for each: which of the four cookies came back there. The answers of the
// trial the document reports are in cookies-under-localhost.answers.jsonl, beside this file.
import { appendFileSync } from "node:fs";
const out = process.argv[2]!;
const port = Number(process.argv[3] ?? 48732);
const hosts = [`x.localhost:${port}`, `localhost:${port}`, `y.localhost:${port}`];
const page = `<!doctype html><meta charset="utf-8"><title>Atom: a look at cookies under localhost</title>
<p>Atom: a look at cookies under localhost.</p>
<script>
document.cookie = "atom-script-localhost=1; domain=localhost; path=/; max-age=600";
document.cookie = "atom-script-dot-localhost=1; domain=.localhost; path=/; max-age=600";
location.href = "http://${hosts[0]}/check?step=0";
</script>`;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch(req) {
    const url = new URL(req.url);
    const host = (req.headers.get("host") ?? "").toLowerCase();
    if (url.pathname === "/check") {
      const step = Number(url.searchParams.get("step") ?? 0);
      // Only the cookies of this page: the browser may send others it keeps for localhost.
      const cookies = (req.headers.get("cookie") ?? "").split(";").map(c => c.trim().split("=")[0]!).filter(name => name.startsWith("atom-")).sort();
      const agent = req.headers.get("user-agent") ?? "";
      const name = agent.includes("Firefox") ? "Firefox" : agent.includes("Chrome") ? "Chrome" : agent.includes("Safari") ? "Safari" : "another";
      const version = agent.match(/(?:Firefox|Chrome|Version)\/(\d+(?:\.\d+)?)/)?.[1] ?? "";
      const measured = new Date().toISOString().slice(0, 10);
      const system = process.platform === "darwin" ? "macOS" : process.platform;
      appendFileSync(out, JSON.stringify({ measured, system, browser: `${name} ${version}`, setOn: hosts[0], askedOn: host, atomCookiesSentBack: cookies }) + "\n");
      const next = hosts[step + 1];
      if (next === undefined) return new Response("Atom: a look at cookies under localhost. Done; this tab can be closed.", { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
      return new Response(null, { status: 302, headers: { location: `http://${next}/check?step=${step + 1}`, "cache-control": "no-store" } });
    }
    if (host !== hosts[0]) return new Response(`Open http://${hosts[0]}/`, { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    headers.append("set-cookie", "atom-own=1; Path=/; Max-Age=600");
    headers.append("set-cookie", "atom-header-localhost=1; Domain=localhost; Path=/; Max-Age=600");
    return new Response(page, { headers });
  },
});
console.log(`open http://${hosts[0]}/ in each browser; the answers go to ${out}; stop with Ctrl-C (port ${server.port})`);
