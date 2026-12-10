import Link from "next/link";

const TABS = [
  { key: "performance", href: "/reports/performance", label: "Performance" },
  { key: "outreach", href: "/reports/outreach", label: "Outreach by person" },
  { key: "amazon", href: "/reports/amazon", label: "Amazon sales" },
  { key: "ranking", href: "/influencers/ranking", label: "Creator ranking" },
] as const;

/** The reports, as underlined tabs under the page title. Without "Amazon sales" for a brand with no Amazon tools (10 Dec 2026). */
export function ReportTabs({ current, amazon = true }: { current: (typeof TABS)[number]["key"]; amazon?: boolean }) {
  return (
    <nav aria-label="Reports" className="tabs mb-5">
      {TABS.filter((tab) => amazon || tab.key !== "amazon").map((tab) => (
        <Link key={tab.key} href={tab.href} className="tab" aria-current={tab.key === current ? "true" : undefined}>
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}
