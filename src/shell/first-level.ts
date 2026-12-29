// UX9: Atoms' first level: My Atoms, the other roots one may list, then the roots of the seed
// under System; each group in the order the list of roots answers it. Asked anew each time
// `/atoms` is shown.

import { computed, signal } from "@preact/signals";
import { registerMineOnly } from "./address";
import { onSignOutClean } from "./announce";
import { api } from "./api";
import { SEED_ROOTS } from "./kinds";
import { ensurePrefs, showSystemAtoms } from "./prefs";
import { me, type AtomSeen } from "./state";

export interface Levels {
  /** One's own directory, where one has it. */
  mine: AtomSeen | null;
  /** The roots one may list that the seed did not make. */
  others: AtomSeen[];
  /** The roots of the seed one may list (System). */
  system: AtomSeen[];
  /** VT11: whether the signed-in user may list the vault (`GET /api/v1/vault`). */
  vault: boolean;
  /** Whether `GET /api/v1/roots` returned a non-null `next` cursor (more root pages exist). */
  moreRoots: boolean;
}

export const levels = signal<Levels | null>(null);

/** Whether the first level holds My Atoms alone: then `/atoms` is what is in it (UX9, FL2, FL4). */
export const mineOnly = computed(() => {
  const at = levels.value;
  if (at === null || at.mine === null || at.others.length > 0) return false;
  if (!showSystemAtoms.value) return true;
  return at.system.length === 0;
});

registerMineOnly(() => mineOnly.value);
onSignOutClean(() => {
  levels.value = null;
});

/** Asks the first level anew; "unreachable" where Atom was not, or where its answer is of someone who left. Passive refreshes never wipe existing levels on error (LV6). */
export async function firstLevel(passive = false): Promise<Levels | "unreachable"> {
  const who = me.value;
  const directory = who?.directory ?? null;
  const opts = { passive };
  const [roots, mine, vault] = await Promise.all([
    api<{ atoms: AtomSeen[]; next?: string | null }>("/api/v1/roots?fields=light", opts),
    directory === null ? null : api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(directory)}`, opts),
    api("/api/v1/vault?limit=1", { passive: true }),
    ensurePrefs(passive),
  ]);
  // Signed out meanwhile: this answer is of who left (SC3).
  if (me.value?.id !== who?.id) return "unreachable";
  if (roots.status === 0 || mine?.status === 0) return "unreachable";
  if (passive && (!roots.ok || (mine !== null && !mine.ok && mine.status !== 404))) return "unreachable";
  const all = roots.ok ? roots.data!.atoms : [];
  const moreRoots = roots.ok && (roots.data!.next ?? null) !== null;
  const seeded = (atom: AtomSeen) => SEED_ROOTS.includes(atom.urn ?? "");
  const canVault = vault.ok || (vault.status === 0 && levels.value?.vault === true);
  return (levels.value = { mine: mine?.ok ? mine.data! : null, others: all.filter(atom => !seeded(atom)), system: all.filter(seeded), vault: canVault, moreRoots });
}
