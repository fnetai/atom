// The shell (SH1 to SH4, SH8 to SH13, SH17 of the-shell-and-its-apps.md): Atom's own page, a
// client of the API like any program. It signs a person in, shows Home and Files (columns and
// the inspector), and opens an atom in the app of its type, in a frame of no origin, around
// which it draws whose the frame is. No framework: the DOM, built here.

const root = document.getElementById("atom");
const mark = root.dataset.mark;
const state = { me: null, guard: null, view: "home", path: [], open: null };

/** An element, its attributes and its children; text is set as text, never as markup (SH3). */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "class") node.className = value;
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}

/** SH2: the API, with the session's cookie, and the guard on a change (W11). */
async function api(path, { method = "GET", body } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && state.guard) headers["x-atom-guard"] = state.guard;
  const answer = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
  const text = await answer.text();
  let data = null;
  try {
    data = text === "" ? null : JSON.parse(text);
  } catch {
    data = null;
  }
  return { ok: answer.ok, status: answer.status, data };
}

const initials = name => String(name ?? "?").replace(/@.*/, "").split(/[ ._-]+/).filter(Boolean).slice(0, 2).map(part => part[0].toUpperCase()).join("") || "?";
const show = (...nodes) => root.replaceChildren(...nodes);

async function start() {
  const me = await api("/api/v1/me");
  if (!me.ok || me.data.guest) return signIn();
  state.me = me.data.user;
  state.guard = me.data.guard ?? null;
  render();
}

/** A1 to A28: who has not signed in sees the way to sign in, and nothing else. */
function signIn(message = "") {
  const error = el("div", { class: "error", role: "alert" }, message);
  const name = el("input", { name: "name", autocomplete: "username", required: true });
  const password = el("input", { name: "password", type: "password", autocomplete: "current-password", required: true });
  const code = el("input", { name: "code", autocomplete: "one-time-code", inputmode: "numeric" });
  let handle = null;
  const codeField = el("label", { class: "field", hidden: true }, el("span", {}, "The code of your second step"), code);
  const form = el(
    "form",
    {
      onsubmit: async event => {
        event.preventDefault();
        error.textContent = "";
        const answer = handle === null ? await api("/api/v1/sign-in/password", { method: "POST", body: { name: name.value, password: password.value } }) : await api("/api/v1/sign-in/step", { method: "POST", body: { handle, code: code.value } });
        if (answer.ok) return start();
        if (answer.data?.error === "sign_in.step_required") {
          handle = answer.data.handle;
          codeField.hidden = false;
          code.focus();
          return;
        }
        error.textContent = answer.data?.error === "sign_in.too_many" ? "Too many tries: wait a moment." : "That did not sign you in.";
      },
    },
    el("img", { src: mark, alt: "Atom" }),
    el("h1", {}, "Sign in to Atom"),
    el("label", { class: "field" }, el("span", {}, "Name"), name),
    el("label", { class: "field" }, el("span", {}, "Password"), password),
    codeField,
    error,
    el("button", { class: "button", type: "submit" }, "Sign in"),
  );
  show(el("main", { class: "signin" }, form));
  name.focus();
}

function render() {
  const go = view => () => {
    state.view = view;
    state.open = null;
    render();
  };
  const side = el(
    "nav",
    { class: "side", "aria-label": "Places" },
    el("div", { class: "brand" }, el("img", { src: mark, alt: "" }), "Atom"),
    el("div", { class: "group" }, el("h2", {}, "Places"), el("button", { class: "place", "aria-current": state.view === "home" ? "page" : null, onclick: go("home") }, "Home"), el("button", { class: "place", "aria-current": state.view === "files" ? "page" : null, onclick: go("files") }, "Files")),
    el(
      "div",
      { class: "me" },
      el("span", { class: "avatar", "aria-hidden": "true" }, initials(state.me?.name)),
      el("span", {}, state.me?.name ?? ""),
      el("button", { class: "quiet", onclick: signOut }, "Sign out"),
    ),
  );
  const main = el("div", { class: "main" });
  show(el("div", { class: "shell" }, side, main));
  if (state.open !== null) return appView(main);
  if (state.view === "files") return files(main);
  return home(main);
}

async function signOut() {
  await api("/api/v1/sign-out", { method: "POST" });
  state.me = null;
  state.guard = null;
  signIn();
}

/** Home: the apps there are, and the sites, for who may see them. */
async function home(main) {
  const apps = el("div", { class: "apps" });
  main.append(el("div", { class: "home" }, el("h1", {}, `${state.me?.name ?? ""}’s Atom`), el("section", {}, el("h2", { class: "quiet" }, "Apps"), apps)));
  const listed = await api("/api/v1/apps");
  const all = listed.ok ? listed.data.apps : [];
  if (all.length === 0) apps.append(el("p", { class: "empty" }, "No app is let open atoms yet. An atom opens in the inspector."));
  for (const app of all) {
    apps.append(
      el(
        "button",
        { class: "app", onclick: () => ((state.view = "files"), render()), title: `${app.scope}/${app.name} ${app.version}` },
        app.icon ? el("img", { src: app.icon, alt: "" }) : el("span", { class: "tile", "aria-hidden": "true" }),
        el("span", {}, app.name),
      ),
    );
  }
}

/** Files: a column for each atom on the way, as Finder walks a folder, and the inspector of the last. */
async function files(main) {
  const crumbs = el("ol", { class: "crumbs", "aria-label": "Where you are" }, el("li", {}, "Files"), state.path.map(atom => el("li", {}, atom.name)));
  const columns = el("div", { class: "columns" });
  const inspector = el("aside", { class: "inspector", "aria-label": "Inspector" });
  main.append(el("header", { class: "bar" }, crumbs), el("div", { class: "work" }, columns, inspector));
  const lists = [await api("/api/v1/roots")];
  for (const atom of state.path) lists.push(await api(`/api/v1/atoms/${encodeURIComponent(atom.id)}/children`));
  lists.forEach((list, depth) => {
    const atoms = list.ok ? list.data.atoms : [];
    const chosen = state.path[depth];
    columns.append(
      el(
        "div",
        { class: "column", role: "list" },
        atoms.map(atom =>
          el(
            "button",
            {
              class: `item${chosen?.id === atom.id ? (depth === state.path.length - 1 ? " focus" : " on") : ""}`,
              onclick: () => {
                state.path = [...state.path.slice(0, depth), atom];
                render();
              },
            },
            el("span", { class: "name" }, atom.name),
            el("span", { class: "kind" }, atom.type),
          ),
        ),
      ),
    );
  });
  const selected = state.path.at(-1);
  if (selected === undefined) inspector.append(el("p", { class: "empty" }, "Choose something to see it here."));
  else inspect(inspector, selected);
}

/** The inspector: what the atom is, its fields, its source, and the apps it opens in (SH12). */
async function inspect(pane, atom) {
  let tab = "Form";
  const body = el("div");
  const tabs = el("div", { class: "tabs", role: "tablist" });
  const draw = () => {
    tabs.replaceChildren(...["Form", "Source"].map(name => el("button", { role: "tab", "aria-selected": String(name === tab), onclick: () => ((tab = name), draw()) }, name)));
    if (tab === "Source") body.replaceChildren(el("pre", { class: "source" }, JSON.stringify(atom.doc, null, 2)));
    else
      body.replaceChildren(
        ...Object.entries(atom.doc ?? {})
          .filter(([, value]) => value === null || typeof value !== "object")
          .map(([key, value]) => el("label", { class: "field" }, el("span", {}, key), el("input", { value: String(value), readonly: true }))),
      );
  };
  const open = el("div", { class: "open" });
  pane.append(el("h1", {}, atom.name), el("div", { class: "meta" }, el("span", { class: "chip" }, atom.type), el("span", {}, `Changed ${new Date(atom.updated_at).toLocaleString()}`)), open, tabs, body);
  draw();
  const apps = await api(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`);
  const found = apps.ok ? apps.data.apps : [];
  if (found.length === 0) return;
  const [first, ...others] = found;
  open.append(el("button", { class: "button", onclick: () => openIn(first, atom) }, `Open in ${first.name}`));
  if (others.length > 0) {
    const pick = el("select", { "aria-label": "Open with", onchange: event => openIn(others[Number(event.target.value)], atom) }, el("option", { value: "" }, "Open with…"), others.map((app, i) => el("option", { value: String(i) }, app.name)));
    open.append(pick);
  }
}

const IN_WORDS = { "atom.get": "read it", "atom.list": "list what it holds", "atom.create": "make atoms in it", "atom.edit": "change it", "atom.delete": "remove things in it" };

/** SH10, SH13: open the atom in the app; where consent is needed, ask in the shell, never in the app's frame. */
async function openIn(app, atom, consent) {
  const answer = await api(`/api/v1/apps/${encodeURIComponent(app.id)}/open`, { method: "POST", body: consent === undefined ? { atom: atom.id } : { atom: atom.id, consent } });
  if (answer.ok) {
    state.open = { app, atom, ...answer.data };
    return render();
  }
  if (answer.data?.error !== "app.unconsented") return;
  const parent = state.path.at(-2);
  const close = () => sheet.remove();
  const sheet = el(
    "div",
    { class: "sheet", role: "dialog", "aria-modal": "true", "aria-labelledby": "consent-title" },
    el(
      "div",
      {},
      el("h2", { id: "consent-title" }, `Let ${app.scope}/${app.name} ${app.version} into “${atom.name}”?`),
      el("p", {}, `It may ${app.grants.map(grant => IN_WORDS[grant] ?? grant).join(", ")}, and reach what lies below it.`),
      el(
        "div",
        { class: "row" },
        el("button", { class: "button plain", onclick: close }, "Don’t allow"),
        parent ? el("button", { class: "button plain", onclick: () => (close(), openIn(app, atom, parent.id)) }, `Allow in “${parent.name}”`) : null,
        el("button", { class: "button", onclick: () => (close(), openIn(app, atom, atom.id)) }, "Allow"),
      ),
    ),
  );
  document.body.append(sheet);
}

/** SH8, SH11, SH17: the app in a frame of no origin, a band around it saying whose it is; the props go once, over the frame page's own port. */
function appView(main) {
  const { app, atom, frame, token } = state.open;
  const iframe = el("iframe", { sandbox: "allow-scripts allow-downloads", src: frame, title: `${app.name}: ${atom.name}`, referrerpolicy: "no-referrer" });
  const band = el(
    "div",
    { class: "band" },
    app.icon ? el("img", { src: app.icon, alt: "", width: 20, height: 20 }) : null,
    el("strong", {}, app.name),
    el("span", {}, `${app.scope} ${app.version} · in “${atom.name}” · Atom never asks you to sign in inside an app`),
    el("button", { class: "button plain", onclick: () => ((state.open = null), render()) }, "Close"),
  );
  const ready = event => {
    if (event.source !== iframe.contentWindow || event.origin !== "null" || event.data?.atom !== "frame" || event.ports.length !== 1) return;
    window.removeEventListener("message", ready);
    const [port] = event.ports;
    // The port is closed once the frame page says it took the props: closed at once, a browser may drop what was sent on it.
    port.onmessage = () => port.close();
    port.postMessage({ atom: { id: atom.id, type: atom.type }, token, api: location.origin });
  };
  window.addEventListener("message", ready);
  main.append(el("div", { class: "appview" }, band, iframe));
}

start();
