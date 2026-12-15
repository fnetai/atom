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
import { asWords } from "../wording";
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
  const fields = Object.entries(atom.doc ?? {}).filter(([key]) => key !== "name" && key !== "type");
  return (
    <article class="inspector">
      <header class="inspector-head">
        <h2 class="inspector-name">{nameOf(atom)}</h2>
      </header>
      <dl class="fields about">
        <div class="field-row">
          <dt>Kind</dt>
          <dd>
            {isFolder(atom) ? "Folder" : "Document"}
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
          <Button onClick={() => void open(first)}>{`Open in ${asWords(first.name)}`}</Button>
          {others.length > 0 ? (
            <select class="open-with" aria-label="Open with" onChange={event => void open(others[Number((event.target as HTMLSelectElement).value)]!)}>
              <option value="">Open with…</option>
              {others.map((app, i) => (
                <option key={app.id} value={String(i)}>
                  {asWords(app.name)}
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
      ) : (
        <dl class="fields">
          {fields.map(([key, value]) => (
            <div key={key} class="field-row">
              <dt>{key}</dt>
              <dd class={typeof value === "object" && value !== null && !plainList(value) ? "inspector-quiet" : undefined}>{shownValue(value)}</dd>
            </div>
          ))}
          {/* UX10: the type, a program's word, last and quiet: the kind above says it in a person's. */}
          <div class="field-row">
            <dt>Type</dt>
            <dd class="inspector-quiet">{atom.type}</dd>
          </div>
        </dl>
      )}
    </article>
  );
}

/** A list of plain values, shown as they are, one after another. */
const plainList = (value: unknown): value is (string | number | boolean | null)[] => Array.isArray(value) && value.every(each => each === null || typeof each !== "object");

/** A field's value as a person reads it: a list of plain values joined, what holds more said by its size (its Source says it whole). */
function shownValue(value: unknown): string {
  if (value === null) return "—";
  if (plainList(value)) return value.map(each => String(each)).join(", ");
  if (Array.isArray(value)) return value.length === 1 ? "1 item" : `${value.length} items`;
  if (typeof value === "object") {
    const size = Object.keys(value).length;
    return size === 1 ? "1 field" : `${size} fields`;
  }
  return String(value);
}
