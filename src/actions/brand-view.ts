"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { COOKIE_PATH } from "@/lib/base-path";
import { isBrandId } from "@/lib/brands";
import { BRAND_VIEW_COOKIE, requireUser } from "@/lib/session";

// Over HTTPS the cookie never travels over plain HTTP. auth.config.ts decides the same for the session cookie with a wider check of the hosting signals; bringing the two in line is a security change, not a tidy-up.
const secure = process.env.VERCEL === "1" || (process.env.AUTH_URL ?? "").startsWith("https://");

/**
 * Narrows the lists to one brand, or back to all of them. Only for someone whose
 * account may see all brands: it is a way of looking, not a permission, and
 * what a person may open or change never depends on it.
 */
export async function setBrandView(brandId: string): Promise<void> {
  const user = await requireUser();
  if (user.brandId !== null) return;

  const store = await cookies();
  if (isBrandId(brandId)) {
    store.set(BRAND_VIEW_COOKIE, brandId, { httpOnly: true, sameSite: "lax", path: COOKIE_PATH, secure, maxAge: 365 * 24 * 60 * 60 });
  } else {
    store.delete({ name: BRAND_VIEW_COOKIE, path: COOKIE_PATH });
  }
  revalidatePath("/", "layout");
}
