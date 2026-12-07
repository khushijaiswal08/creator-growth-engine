"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import type { FormState } from "@/lib/form";
import { CONNECTION_COOKIE, cookieOptions } from "@/lib/meta-connection";
import { requireUser } from "@/lib/session";

/** Admin › Connected services › Disconnect: forgets the Instagram connection made with Facebook Login in this browser. */
export async function disconnectInstagramAction(): Promise<FormState> {
  const user = await requireUser();
  if (user.role !== "admin") return { error: "Only an admin can do this." };
  (await cookies()).set(CONNECTION_COOKIE, "", cookieOptions(0));
  revalidatePath("/admin");
  return { message: "Disconnected. Creator searches use the server setting again, if one is set." };
}
