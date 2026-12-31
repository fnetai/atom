// Part F1 (#236): seen 50-query document evaluation slice (`docs`) over the frozen
// front-matter-stripped `.justai/**/*.md` snapshot at `1d62f6a7` (`fixtures/docs-1d62f6a7.json.gz`).

export type DocQueryKind = "words" | "forms" | "typo" | "partial" | "name" | "meaning";

export interface DocEvalQuery {
  readonly id: string;
  readonly kind: DocQueryKind;
  readonly q: string;
  readonly want: readonly string[];
}

export const DOCS_EVAL_QUERIES: readonly DocEvalQuery[] = [
  { id: "dc-01", kind: "words", q: "offline key cold storage", want: ["expert/how/set-up-releases.md"] },
  { id: "dc-02", kind: "words", q: "undo toast", want: ["expert/contract/the-shell-changes-atoms.md","expert/contract/the-patterns.md"] },
  { id: "dc-03", kind: "words", q: "dependency confusion attack", want: ["expert/plan/store-and-repositories.md"] },
  { id: "dc-04", kind: "words", q: "yaml frontmatter", want: ["expert/contract/the-files.md"] },
  { id: "dc-05", kind: "words", q: "read without zooming", want: ["expert/contract/the-shell-for-people.md"] },
  { id: "dc-06", kind: "words", q: "load balancer heartbeat", want: ["expert/contract/the-cloud.md"] },
  { id: "dc-07", kind: "words", q: "oracle docker", want: ["expert/how-do-i-ask-the-old-atom-what-it-did.md"] },
  { id: "dc-08", kind: "words", q: "authenticator app recovery codes", want: ["expert/contract/who-is-asking.md"] },
  { id: "dc-09", kind: "words", q: "cron time zone", want: ["expert/contract/the-triggers.md"] },
  { id: "dc-10", kind: "words", q: "cancel a run", want: ["expert/contract/the-activity.md"] },
  { id: "dc-11", kind: "words", q: "etag if-match", want: ["expert/contract/the-api.md"] },
  { id: "dc-12", kind: "words", q: "layers doors adapters", want: ["expert/what-is-atom.md"] },
  { id: "dc-13", kind: "forms", q: "resizing panes", want: ["expert/contract/the-shell-frame.md"] },
  { id: "dc-14", kind: "forms", q: "uninstalling avioos", want: ["expert/contract/the-distribution.md"] },
  { id: "dc-15", kind: "forms", q: "reconnection websocket", want: ["expert/contract/the-live-updates.md"] },
  { id: "dc-16", kind: "forms", q: "orphaned processes", want: ["expert/contract/the-processes.md","expert/plan/processes.md"] },
  { id: "dc-17", kind: "forms", q: "extending a type", want: ["expert/contract/the-types.md"] },
  { id: "dc-18", kind: "forms", q: "redirecting an address", want: ["expert/contract/the-gateway.md"] },
  { id: "dc-19", kind: "forms", q: "yanking a version", want: ["expert/contract/the-registry.md","expert/plan/store-and-repositories.md"] },
  { id: "dc-20", kind: "forms", q: "flow timing out", want: ["expert/contract/the-flows-atom-runs.md"] },
  { id: "dc-21", kind: "typo", q: "permisions", want: ["expert/contract/permissions.md"] },
  { id: "dc-22", kind: "typo", q: "recrod of changes", want: ["expert/contract/the-record-of-changes.md"] },
  { id: "dc-23", kind: "typo", q: "failurs", want: ["expert/contract/failures.md"] },
  { id: "dc-24", kind: "typo", q: "elicitaton form", want: ["expert/contract/the-asks.md"] },
  { id: "dc-25", kind: "typo", q: "merge quue", want: ["expert/contract/the-release-trains.md","expert/how-is-a-change-made.md"] },
  { id: "dc-26", kind: "typo", q: "reveal secert", want: ["expert/contract/the-vault.md"] },
  { id: "dc-27", kind: "partial", q: "snapsh", want: ["expert/contract/the-snapshot.md"] },
  { id: "dc-28", kind: "partial", q: "hierarc", want: ["expert/contract/the-hierarchy.md"] },
  { id: "dc-29", kind: "partial", q: "subreap", want: ["expert/contract/the-processes.md","expert/plan/processes.md"] },
  { id: "dc-30", kind: "partial", q: "release tra", want: ["expert/contract/the-release-trains.md"] },
  { id: "dc-31", kind: "partial", q: "start setti", want: ["expert/how-do-i-start-atom.md","expert/contract/who-is-asking.md"] },
  { id: "dc-32", kind: "partial", q: "content-security-pol", want: ["expert/contract/the-shell-and-its-apps.md","expert/contract/the-gateway.md"] },
  { id: "dc-33", kind: "name", q: "where is atom today", want: ["expert/where-is-atom-today.md"] },
  { id: "dc-34", kind: "name", q: "how a change is made", want: ["expert/how-is-a-change-made.md"] },
  { id: "dc-35", kind: "name", q: "store and repositories", want: ["expert/plan/store-and-repositories.md"] },
  { id: "dc-36", kind: "name", q: "open questions", want: ["expert/contract/open-questions.md"] },
  { id: "dc-37", kind: "name", q: "runs that wait", want: ["expert/contract/the-runs-that-wait.md"] },
  { id: "dc-38", kind: "name", q: "seed upgrades", want: ["expert/contract/the-seed-upgrades.md"] },
  { id: "dc-39", kind: "meaning", q: "conflict when colleagues work on the same note", want: ["expert/contract/the-record.md"] },
  { id: "dc-40", kind: "meaning", q: "kick off a report overnight", want: ["expert/contract/the-triggers.md"] },
  { id: "dc-41", kind: "meaning", q: "automation that reacts when somebody edits a document", want: ["expert/contract/the-triggers-by-a-change.md"] },
  { id: "dc-42", kind: "meaning", q: "locked out of my own account", want: ["expert/contract/the-owner.md","expert/contract/who-is-asking.md"] },
  { id: "dc-43", kind: "meaning", q: "manager okays a purchase", want: ["expert/contract/the-asks.md"] },
  { id: "dc-44", kind: "meaning", q: "give a colleague a url to what i am looking at", want: ["expert/contract/the-shell-screens.md"] },
  { id: "dc-45", kind: "meaning", q: "no downtime when one machine fails", want: ["expert/contract/the-cloud.md"] },
  { id: "dc-46", kind: "meaning", q: "rogue bot erasing my documents", want: ["expert/contract/the-agents.md"] },
  { id: "dc-47", kind: "meaning", q: "downgrade because the new version corrupted my data", want: ["expert/contract/the-store-and-its-upgrades.md","expert/contract/the-distribution.md"] },
  { id: "dc-48", kind: "meaning", q: "hook up chatgpt", want: ["expert/contract/the-mcp-server.md"] },
  { id: "dc-49", kind: "meaning", q: "plugins from outside vendors", want: ["expert/plan/store-and-repositories.md"] },
  { id: "dc-50", kind: "meaning", q: "speed goals for huge databases", want: ["expert/how-is-atom-built.md","expert/how-is-the-kernel-made.md"] },
];
