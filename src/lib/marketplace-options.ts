import { countryCodeForName, countryNames } from "@/lib/countries";
import { LANGUAGES, type Language } from "@/lib/marketplace-filters";

export type MarketplaceSearchOptions = { countries: { value: string; label: string }[]; languages: { value: Language; label: string }[] };

/**
 * The country and language choices for the Creator Marketplace search, built on the server and passed to the form,
 * so the browser shows exactly the server's text (Intl names differ between Node and browsers, which broke hydration).
 */
export function marketplaceSearchOptions(): MarketplaceSearchOptions {
  const countries = countryNames().flatMap((name) => {
    const code = countryCodeForName(name);
    return code ? [{ value: code, label: name }] : [];
  });
  const names = new Intl.DisplayNames(["en"], { type: "language" });
  const languages = LANGUAGES.map((code) => ({ value: code, label: names.of(code) ?? code })).sort((a, b) => a.label.localeCompare(b.label, "en"));
  return { countries, languages };
}
