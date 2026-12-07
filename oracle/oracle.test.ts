// The contract, asked of the old Atom. Runs when ATOM_ORACLE_URL is set (see .justai/expert/how-do-i-ask-the-old-atom-what-it-did.md).
//
// With ATOM_ORACLE_ASK_NEW=1 the old Atom is also asked about the rules of kind "new".
// Those are expected to fail: the failures show where the new Atom differs from the old.

import { describe, test } from "bun:test";
import { contract } from "../contract";
import { openOracle } from "./model";

const url = Bun.env.ATOM_ORACLE_URL;

if (url) {
  contract({ name: "old Atom", oracle: Bun.env.ATOM_ORACLE_ASK_NEW !== "1", open: async () => openOracle(url) });
} else {
  describe("old Atom", () => {
    test.skip("ATOM_ORACLE_URL is not set: the old Atom is not asked", () => {});
  });
}
