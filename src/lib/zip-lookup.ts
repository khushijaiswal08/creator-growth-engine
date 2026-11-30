/**
 * City and state for a US ZIP code (28 Nov 2026), so creators do not type them. Asked of Zippopotam.us,
 * a free service with no key; only the five digits are sent, from the server, never anything about the
 * creator. Any trouble (unknown ZIP, the service slow or down) returns null and the creator types them.
 */
import { usStateCode } from "@/lib/us-states";

const BASE = () => process.env.ZIP_LOOKUP_URL?.trim() || "https://api.zippopotam.us/us";

export async function lookupUsZip(zip: string): Promise<{ city: string; state: string } | null> {
  const five = /^(\d{5})(?:-\d{4})?$/.exec(zip.trim())?.[1];
  if (!five) return null;
  try {
    const response = await fetch(`${BASE()}/${five}`, { signal: AbortSignal.timeout(4_000), cache: "no-store" });
    if (!response.ok) return null;
    const body = (await response.json()) as { places?: { "place name"?: unknown; "state abbreviation"?: unknown; state?: unknown }[] };
    const place = body.places?.[0];
    const city = typeof place?.["place name"] === "string" ? place["place name"].trim().slice(0, 80) : "";
    const raw = typeof place?.["state abbreviation"] === "string" ? place["state abbreviation"] : typeof place?.state === "string" ? place.state : "";
    const state = usStateCode(raw);
    return city && state ? { city, state } : null;
  } catch {
    return null;
  }
}
