import type { PrismaClient } from "@prisma/client";
import { DEFAULT_TEMPLATES } from "@/lib/default-templates";

/** The default templates written for the Amazon Creator Connections thread (their names mention Amazon). */
export const AMAZON_DEFAULT_TEMPLATES = DEFAULT_TEMPLATES.filter((template) => /amazon/i.test(template.name));

/**
 * Deploy day, 7 Dec 2026: the live portal already has its templates, so the new Amazon ones are added by name.
 * Only a missing general template is added; one that exists (even archived, or edited by the team) is left as it is.
 * Without `apply` nothing is written. Returns the names that were (or would be) added.
 */
export async function addMissingAmazonTemplates(client: Pick<PrismaClient, "template">, apply: boolean): Promise<string[]> {
  const existing = await client.template.findMany({
    where: { campaignId: null, name: { in: AMAZON_DEFAULT_TEMPLATES.map((template) => template.name) } },
    select: { name: true },
  });
  const have = new Set(existing.map((template) => template.name));
  const missing = AMAZON_DEFAULT_TEMPLATES.filter((template) => !have.has(template.name));
  if (apply) for (const template of missing) await client.template.create({ data: { name: template.name, purpose: template.purpose, body: template.body } });
  return missing.map((template) => template.name);
}
