// The inspector: what an atom is, its fields, its source, and the apps it opens in (SH12). Its
// kind first among its fields, Folder or Document with its type's name after it, and when it
// changed as a row says it (UX10).

import { useEffect, useState } from "preact/hooks";
import { api } from "../api";
import { isFolder } from "../kinds";
import { nameOf } from "../names";
import { openIn } from "../opening";
import type { App, AtomSeen } from "../state";
import { Banner, Button } from "../ui/components";
import { saidWhen } from "../when";
import "./inspector.css";

export function Inspector({ atom }: { atom: AtomSeen }) {
  const [tab, setTab] = useState<"Fields" | "Source">("Fields");
  const [apps, setApps] = useState<App[]>([]);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    void api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(atom.id)}`).then(found => setApps(found.ok ? found.data!.apps : []));
  }, [atom.id]);
  const open = async (app: App) => setFailure((await openIn(app, atom)) ?? "");
  const [first, ...others] = apps;
  const fields = Object.entries(atom.doc ?? {}).filter(([key, value]) => key !== "name" && key !== "type" && (value === null || typeof value !== "object"));
  return (
    <article class="inspector">
      <header class="inspector-head">
        <h2 class="inspector-name">{nameOf(atom)}</h2>
      </header>
      <dl class="fields about">
        <div class="field-row">
          <dt>Kind</dt>
          <dd>
            {isFolder(atom) ? "Folder" : "Document"} <span class="kind-type">{atom.type}</span>
          </dd>
        </div>
        {atom.updated_at && !isFolder(atom) ? (
          <div class="field-row">
            <dt>Changed</dt>
            <dd>{saidWhen(atom.updated_at)}</dd>
          </div>
        ) : null}
      </dl>
      {first ? (
        <div class="inspector-open">
          <Button onClick={() => void open(first)}>{`Open in ${first.name}`}</Button>
          {others.length > 0 ? (
            <select class="open-with" aria-label="Open with" onChange={event => void open(others[Number((event.target as HTMLSelectElement).value)]!)}>
              <option value="">Open with…</option>
              {others.map((app, i) => (
                <option key={app.id} value={String(i)}>
                  {app.name}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      ) : null}
      {failure ? (
        <Banner tone="failure">{failure}</Banner>
      ) : null}
      <div class="segments" role="tablist" aria-label="Show">
        {(["Fields", "Source"] as const).map(name => (
          <button key={name} type="button" role="tab" aria-selected={tab === name} class="segment" onClick={() => setTab(name)}>
            {name}
          </button>
        ))}
      </div>
      {tab === "Source" ? (
        <pre class="source">{JSON.stringify(atom.doc, null, 2)}</pre>
      ) : fields.length === 0 ? (
        <p class="inspector-quiet">No other fields.</p>
      ) : (
        <dl class="fields">
          {fields.map(([key, value]) => (
            <div key={key} class="field-row">
              <dt>{key}</dt>
              <dd>{String(value)}</dd>
            </div>
          ))}
        </dl>
      )}
    </article>
  );
}
