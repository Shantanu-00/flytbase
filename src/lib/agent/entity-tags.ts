import type { ObjectCategory } from "@/lib/types";

/** Pure id helpers for day-memory identities (safe to import in client components). */
const CATEGORY_PREFIX: Record<ObjectCategory, string> = {
  vehicle: "veh",
  person: "per",
  animal: "ani",
  package: "pkg",
  other: "obj",
};
const TAG_PREFIX: Record<string, string> = {
  veh: "V",
  per: "P",
  ani: "A",
  pkg: "K",
  obj: "O",
};

export function mintEntityKey(
  category: ObjectCategory,
  operationalDay: string,
  n: number,
): string {
  return `${CATEGORY_PREFIX[category]}-${operationalDay.replaceAll("-", "")}-${n}`;
}

/** "veh-20261207-1" → "V1" — the short id operators see. */
export function entityTag(entityKey: string): string {
  const m = entityKey.match(/^([a-z]+)-\d{8}-(\d+)$/);
  return m ? `${TAG_PREFIX[m[1]] ?? "?"}${m[2]}` : entityKey;
}

