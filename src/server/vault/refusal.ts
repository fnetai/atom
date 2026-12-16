// VT3, VT5, VT9: a vault refusal with safe identifier fields (the secret's name or declared
// name alone — never a secret's value, description, or which flow binds it).

import { AtomError, type ErrorCode } from "../../../contract/model";

export class VaultRefusal extends AtomError {
  constructor(
    code: Extract<ErrorCode, "input.invalid" | "vault.bound" | "vault.full">,
    readonly said: Record<string, string>,
  ) {
    super(code);
  }
}
