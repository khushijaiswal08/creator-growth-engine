/**
 * Takes the greeting ("Hi {name},") and the teammate's name ({sender}) out of every stored message template,
 * general and campaign ones, so messages open straight with the text and speak as the brand (Khushi, 5 Dec 2026).
 *
 * Dry run by default: prints each change. Add --apply to save. Nothing is deleted; archived templates are left alone.
 *
 *   pnpm exec tsx scripts/plain-template-wording.ts            (DATABASE_URL must point at the database to change)
 *   pnpm exec tsx scripts/plain-template-wording.ts --apply
 */
import { PrismaClient } from "@prisma/client";
import { plainWording, wordingLeftovers } from "../src/lib/default-templates";

const db = new PrismaClient();
const apply = process.argv.includes("--apply");

async function main() {
  const templates = await db.template.findMany({
    where: { archived: false },
    orderBy: [{ campaignId: "asc" }, { name: "asc" }],
    select: { id: true, name: true, body: true, campaign: { select: { name: true } } },
  });
  let changed = 0;
  const needsPerson: string[] = [];
  for (const template of templates) {
    const label = template.campaign ? `${template.name} (${template.campaign.name})` : template.name;
    const next = plainWording(template.body);
    const left = wordingLeftovers(next);
    if (left.length) needsPerson.push(`${label}: ${left.join(", ")}`);
    if (next === template.body.replace(/\r\n/g, "\n").trim()) continue;
    changed++;
    console.log(`\n=== ${label}\n--- before\n${template.body}\n--- after\n${next}`);
    if (apply) await db.template.update({ where: { id: template.id }, data: { body: next } });
  }
  console.log(`\n${changed} of ${templates.length} templates ${apply ? "changed" : "would change (dry run; add --apply to save)"}.`);
  if (needsPerson.length) console.log(`Check by hand:\n- ${needsPerson.join("\n- ")}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
