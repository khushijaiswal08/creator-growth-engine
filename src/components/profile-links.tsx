import type { Platform } from "@prisma/client";
import { amazonStorefrontUrl } from "@/lib/amazon-handle";
import { formatCount } from "@/lib/format";
import { displayHandle, PLATFORM_LABELS, PLATFORM_SHORT, profileUrl } from "@/lib/profile-url";

/**
 * Compact one-line-per-profile list for table cells. `inline` puts the
 * handles on one small line (no follower counts), for under a name.
 */
export function ProfileLinks({
  profiles,
  inline = false,
  amazonHandle = null,
}: {
  profiles: { id: string; platform: Platform; handle: string; followers: number | null }[];
  inline?: boolean;
  /** The creator's Amazon storefront handle, listed after the profiles (7 Dec 2026; table cells only). */
  amazonHandle?: string | null;
}) {
  if (profiles.length === 0 && !(amazonHandle && !inline)) return inline ? null : <span className="text-muted-foreground">None</span>;

  if (inline) {
    return (
      <span className="flex flex-wrap gap-x-2 text-xs font-medium">
        {profiles.map((profile) => (
          <a key={profile.id} href={profileUrl(profile.platform, profile.handle)} target="_blank" rel="noopener noreferrer" className="link" title={PLATFORM_LABELS[profile.platform]}>
            <span className="font-semibold text-muted-foreground">{PLATFORM_SHORT[profile.platform]}</span> {displayHandle(profile.handle)}
          </a>
        ))}
      </span>
    );
  }

  return (
    <ul className="grid gap-0.5">
      {profiles.map((profile) => (
        <li key={profile.id} className="flex min-w-0 items-baseline gap-1.5">
          <abbr
            title={PLATFORM_LABELS[profile.platform]}
            className="w-5 text-xs font-semibold text-muted-foreground no-underline"
          >
            {PLATFORM_SHORT[profile.platform]}
          </abbr>
          <a
            href={profileUrl(profile.platform, profile.handle)}
            target="_blank"
            rel="noopener noreferrer"
            className="link min-w-0 truncate"
            title={displayHandle(profile.handle)}
          >
            {displayHandle(profile.handle)}
          </a>
          {profile.followers !== null ? (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatCount(profile.followers)}</span>
          ) : null}
        </li>
      ))}
      {amazonHandle ? (
        <li className="flex min-w-0 items-baseline gap-1.5">
          <abbr title="Amazon storefront" className="min-w-5 text-xs font-semibold text-muted-foreground no-underline">
            AMZ
          </abbr>
          <a href={amazonStorefrontUrl(amazonHandle)} target="_blank" rel="noopener noreferrer" className="link min-w-0 truncate" title={`@${amazonHandle}`}>
            @{amazonHandle}
          </a>
        </li>
      ) : null}
    </ul>
  );
}
