/**
 * One-off data setup for the automated journey, safe to run again:
 *
 *   - adds the "Product selection link" and "Content reminder" templates
 *   - makes the first-touch template use {brand} so it works for every brand
 *   - runs the automation once so every open creator gets a next action
 *
 *   pnpm exec tsx --env-file=.env scripts/setup-journey.ts
 */
import { PrismaClient } from "@prisma/client";
import { runAutomations } from "../src/lib/automation";
import { DEFAULT_TEMPLATES } from "../src/lib/default-templates";

const db = new PrismaClient();

const TEMPLATES = DEFAULT_TEMPLATES.filter((template) => template.name === "Product selection link" || template.name === "Content reminder");

async function main() {
  for (const template of TEMPLATES) {
    // General templates only (campaignId null): a campaign may have its own message under the same name.
    const existing = await db.template.findFirst({ where: { name: template.name, campaignId: null } });
    if (!existing) await db.template.create({ data: template });
    console.log(`${existing ? "kept" : "added"} template "${template.name}"`);
  }

  const first = await db.template.findFirst({ where: { name: "First touch", campaignId: null } });
  if (first?.body.includes("from Ridhi Block Print.")) {
    await db.template.update({ where: { id: first.id }, data: { body: first.body.replace("from Ridhi Block Print.", "from {brand}.") } });
    console.log('"First touch" now uses {brand}');
  }

  const summary = await runAutomations("manual");
  console.log("automation:", JSON.stringify(summary));

  const due = await db.campaignCreator.count({ where: { nextActionDueAt: { lte: new Date() } } });
  const byAction = await db.campaignCreator.groupBy({ by: ["nextAction"], _count: { _all: true }, orderBy: { _count: { nextAction: "desc" } } });
  console.log("due now:", due);
  console.log(byAction.map((row) => `${row._count._all}  ${row.nextAction ?? "(none: closed)"}`).join("\n"));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
