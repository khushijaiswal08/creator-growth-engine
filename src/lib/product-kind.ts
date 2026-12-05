import type { Prisma } from "@prisma/client";

/**
 * Product kinds as the Cotton Print Club website menu names them (5 Dec 2026, Aditi): "Photo Frames",
 * "Quilts" (sold as reversible quilts), "Lampshades". The importers now store the new names, but a stored
 * Product.title only changes on the next import (or when scripts/rename-product-kinds.ts runs on deploy
 * day), so every place that SHOWS or GROUPS a kind goes through kindLabel: an old and a new title show as
 * one kind straight away. Gift history keeps its stored title; only the words shown change.
 */
export const KIND_RENAMES: Readonly<Record<string, string>> = {
  "Picture Frame": "Photo Frame",
  Quilt: "Reversible Quilt",
  "Lamp Shade": "Lampshade",
};

export const LAMPSHADE = "Lampshade";
/** "Lamp Shade", "Lampshade", and titles made from a misspelt Amazon type such as "Lampshad Small". */
const LAMPSHADE_WORDS = /lamp ?shad/i;

/** The kind as shown to people: "Picture Frame" -> "Photo Frame", "Lampshad Small" -> "Lampshade". */
export function kindLabel(title: string): string {
  const trimmed = title.trim();
  if (LAMPSHADE_WORDS.test(trimmed)) return LAMPSHADE;
  return KIND_RENAMES[trimmed] ?? trimmed;
}

/** The stored title a product should get on deploy day, or null when it keeps its title. */
export function renamedKind(title: string): string | null {
  const label = kindLabel(title);
  return label !== title ? label : null;
}

/** The labels of a list of stored titles: each once, in the order first seen. */
export function kindLabels(titles: string[]): string[] {
  return [...new Set(titles.filter((title) => title.trim() !== "").map(kindLabel))];
}

/**
 * Products whose stored title shows as one of these kinds, old titles included: a campaign set to offer
 * "Photo Frame" still offers products stored as "Picture Frame", and one saved with "Quilt" before the
 * rename still offers the quilts once they are stored as "Reversible Quilt".
 */
export function kindWhere(kinds: string[]): Prisma.ProductWhereInput {
  const labels = new Set(kinds.map(kindLabel));
  const titles = new Set<string>([...kinds, ...labels]);
  for (const [old, label] of Object.entries(KIND_RENAMES)) if (labels.has(label)) titles.add(old);
  const or: Prisma.ProductWhereInput[] = [{ title: { in: [...titles] } }];
  if (labels.has(LAMPSHADE)) {
    or.push({ title: { contains: "lampshad", mode: "insensitive" } }, { title: { contains: "lamp shad", mode: "insensitive" } });
  }
  return { OR: or };
}
