import type { Subject } from "./rule";
import { changeRules } from "./rules/changes";
import { hierarchyRules } from "./rules/hierarchy";
import { permissionRules } from "./rules/permissions";
import { recordRules } from "./rules/record";
import { snapshotRules } from "./rules/snapshot";
import { typeRules } from "./rules/types";

export * from "./model";
export type { Subject } from "./rule";

/** Puts a subject under every rule of the contract. Call it from a test file. */
export function contract(subject: Subject) {
  recordRules(subject);
  hierarchyRules(subject);
  snapshotRules(subject);
  permissionRules(subject);
  typeRules(subject);
  changeRules(subject);
}
