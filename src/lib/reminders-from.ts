import { cache } from "react";
import type { BrandScope } from "@/lib/brand-scope";
import { db } from "@/lib/db";
import type { RemindersFrom } from "@/lib/due";

/** Each brand's "start fresh" time, once per request (the shell and Home both need it). */
const load = cache(async (brandId: string | null): Promise<RemindersFrom> => {
  const rows = await db.brandSettings.findMany({
    where: { remindersFrom: { not: null }, ...(brandId ? { brandId } : {}) },
    select: { brandId: true, remindersFrom: true },
  });
  const fresh: RemindersFrom = {};
  for (const row of rows) if (row.remindersFrom) fresh[row.brandId] = row.remindersFrom;
  return fresh;
});

/** The "start fresh" times of the brands in the view (src/lib/due.ts dueWhere). */
export function remindersFromIn(view: BrandScope): Promise<RemindersFrom> {
  return load(view.brandId);
}
