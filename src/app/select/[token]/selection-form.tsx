"use client";

import { withBase } from "@/lib/base-path";
import { ZoomIn } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { lookupZip, submitSelection } from "@/actions/selection";
import { FormError } from "@/components/form-error";
import { NativeSelect } from "@/components/native-select";
import { PhotoViewer } from "@/components/photo-viewer";
import { ProductPhoto } from "@/components/product-photo";
import { SubmitButton } from "@/components/submit-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { usePreservedForm } from "@/components/use-preserved-form";
import { describeProduct } from "@/lib/product-list";
import { CLASSIC, pluralKind, sortStyles, styleHeading } from "@/lib/product-style";
import { US_STATES } from "@/lib/us-states";

export type SelectableProduct = {
  id: string;
  title: string;
  listingName: string | null;
  color: string | null;
  size: string | null;
  amazonUrl: string | null;
  websiteUrl: string | null;
  imageUrl: string | null;
  /** The type within the product, e.g. "Rectangle & Square" or "Bed Pillow" (src/lib/product-style.ts). */
  style: string;
  /** Every photo of the listing, main one first. */
  photos: string[];
  /** The categories (SelectionCategory keys) it is offered under; Ridhi products can be in several. */
  categories: string[];
};

/** One entry of the first list: a kind ("Tablecloth"), or for Ridhi a website menu item under its room. */
export type SelectionCategory = { key: string; label: string; group: string | null };

/** A type within the chosen category: the kind's type ("Ruffle"), or kind and type when the category mixes kinds. */
type TypeOption = { key: string; style: string; label: string; heading: string; imageUrl: string | null; photos: string[]; prints: number };
const typeKey = (product: Pick<SelectableProduct, "title" | "style">) => `${product.title}|${product.style}`;

/**
 * Covers a photo: tapping the photo opens it full screen (27 Nov 2026: creators tapped the photo and nothing
 * happened). The badge in the corner shows how many photos there are. Tapping the name under it still picks it.
 */
function SeePhotos({ count, label, onOpen, className }: { count: number; label: string; onOpen: () => void; className: string }) {
  return (
    <button
      type="button"
      onClick={(event) => {
        // Inside a choice's label: looking at the photos never picks the choice by itself.
        event.preventDefault();
        event.stopPropagation();
        onOpen();
      }}
      aria-label={`See ${count > 1 ? `all ${count} photos` : "the photo"} of ${label} up close`}
      className={`absolute cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset ${className}`}
    >
      <span className="absolute top-1.5 right-1.5 inline-flex h-8 items-center gap-1 rounded-full bg-black/60 px-2 text-xs font-bold text-white">
        <ZoomIn className="size-4" aria-hidden />
        {count > 1 ? count : null}
      </span>
    </button>
  );
}

/** The search box appears once there are more prints than fit on a phone screen. */
const SEARCH_FROM = 13;

/**
 * Product, then its type when it comes in several (Rectangle, Round, Ruffle...: 28 Nov 2026, so a creator
 * is not scrolling through every tablecloth at once), then print or colour (with photos), then size. A missing colour or
 * size counts as a choice of its own, and when several listings still match
 * (plain, ruffled and scalloped versions of the same cover, say) the creator
 * picks between them, so every product can be reached and none is guessed.
 */
export function SelectionForm({
  token,
  categories,
  products,
  limit = 1,
}: {
  token: string;
  categories: SelectionCategory[];
  products: SelectableProduct[];
  /** How many pieces this creator may choose (10 Dec 2026: the team sets 2 or 3 for a strong creator). */
  limit?: number;
}) {
  const { state, onSubmit, pending } = usePreservedForm(submitSelection);
  // With a limit above 1: the pieces already added. The piece being chosen now counts too, without pressing Add.
  const [picks, setPicks] = useState<SelectableProduct[]>([]);

  const [category, setCategory] = useState(
    categories.length === 1 ? categories[0].key : "",
  );
  const categoryLabel = categories.find((option) => option.key === category)?.label ?? "";
  const [pickedStyle, setPickedStyle] = useState<string | null>(null);
  const [pickedColor, setPickedColor] = useState<string | null>(null);
  const [pickedSize, setPickedSize] = useState<string | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  // US addresses pick the state from a list, so it is always a valid two-letter code.
  const [country, setCountry] = useState("United States");
  // A US ZIP code fills in the city and state (28 Nov 2026); the creator can still change them.
  const [city, setCity] = useState("");
  const [usState, setUsState] = useState("");
  const [zipNote, setZipNote] = useState<string | null>(null);
  const lastZip = useRef("");
  function fillFromZip(value: string) {
    // Only for US addresses: elsewhere a five-digit postcode is not a US ZIP.
    const five = inUs && /^\d{5}$/.test(value.trim()) ? value.trim() : null;
    if (!five || five === lastZip.current) return;
    lastZip.current = five;
    setZipNote("Looking up your city...");
    lookupZip(five)
      .then((found) => {
        if (lastZip.current !== five) return;
        if (!found) return setZipNote(null);
        setCity(found.city);
        setUsState(found.state);
        setZipNote(`Filled in: ${found.city}, ${found.state}. Change it if it is not right.`);
      })
      .catch(() => setZipNote(null));
  }
  const inUs = [
    "united states",
    "usa",
    "us",
    "u.s.",
    "u.s.a.",
    "united states of america",
  ].includes(country.trim().toLowerCase());

  const ofCategory = useMemo(
    () => products.filter((product) => product.categories.includes(category)),
    [products, category],
  );

  // The category's types (5 Dec 2026: in the website menu's order); each shows the photo of its best-stocked print.
  // A category with one kind splits by type ("Ruffle", "Boho"); one that mixes kinds (Christmas Collection) by kind
  // and type ("Christmas Stockings", "Ruffle Tissue Box Covers").
  const styles = useMemo((): TypeOption[] => {
    const kinds = new Set(ofCategory.map((product) => product.title));
    const found = new Map<string, { kind: string; style: string; imageUrl: string | null; photos: string[]; prints: Set<string> }>();
    for (const product of ofCategory) {
      const key = typeKey(product);
      const entry = found.get(key) ?? { kind: product.title, style: product.style, imageUrl: null, photos: [], prints: new Set<string>() };
      if (!entry.imageUrl && product.imageUrl) Object.assign(entry, { imageUrl: product.imageUrl, photos: product.photos });
      entry.prints.add(product.color ?? "");
      found.set(key, entry);
    }
    const options = [...found].map(([key, entry]) => {
      const heading = entry.kind === "Other" ? "Other Gifts" : entry.style === CLASSIC ? pluralKind(entry.kind) : styleHeading(entry.kind, entry.style);
      return { key, style: entry.style, label: kinds.size === 1 ? entry.style : heading, heading, imageUrl: entry.imageUrl, photos: entry.photos, prints: entry.prints.size };
    });
    // One kind: the website menu's order for its types (sortStyles ranks by the type's name). Several: the most prints first.
    if (kinds.size !== 1) return sortStyles("", options);
    const byStyle = new Map(options.map((option) => [option.style, option]));
    return sortStyles(
      [...kinds][0],
      options.map((option) => ({ key: option.style, prints: option.prints })),
    ).map(({ key }) => byStyle.get(key)!);
  }, [ofCategory]);
  const style = styles.length === 1 ? styles[0].key : pickedStyle;
  const ofStyle = useMemo(() => (style === null ? [] : ofCategory.filter((product) => typeKey(product) === style)), [ofCategory, style]);
  const typeHeading = styles.find((option) => option.key === style)?.heading ?? categoryLabel;

  // Prints arrive best-stocked first; each shows the first photo found for it, and that listing's photos up close.
  const colors = useMemo(() => {
    const shown = new Map<string, { imageUrl: string | null; photos: string[] }>();
    for (const product of ofStyle) {
      const key = product.color ?? "";
      if (!shown.get(key)?.imageUrl) shown.set(key, { imageUrl: product.imageUrl, photos: product.photos });
    }
    return [...shown].map(([key, { imageUrl, photos }]) => ({ key, imageUrl, photos }));
  }, [ofStyle]);
  const [viewing, setViewing] = useState<{ photos: string[]; title: string; chooseLabel?: string; onChoose?: () => void } | null>(null);
  const color = colors.length === 1 ? colors[0].key : pickedColor;

  const ofColor =
    color === null
      ? []
      : ofStyle.filter((product) => (product.color ?? "") === color);
  const sizes = [...new Set(ofColor.map((product) => product.size ?? ""))].sort(
    (a, b) => a.localeCompare(b, "en", { numeric: true }),
  );
  const size = sizes.length === 1 ? sizes[0] : pickedSize;

  const matches =
    size === null
      ? []
      : ofColor.filter((product) => (product.size ?? "") === size);
  const chosen =
    matches.length === 1
      ? matches[0]
      : (matches.find((product) => product.id === pickedId) ?? null);

  const chosenIsNew = chosen !== null && !picks.some((pick) => pick.id === chosen.id);
  const finalPicks = chosenIsNew && picks.length < limit ? [...picks, chosen] : picks;
  const canAddMore = limit > 1 && chosenIsNew && picks.length + 1 < limit;
  /** Keeps the piece being chosen and starts the next choice from the top. */
  function addAndChooseAnother() {
    if (!chosen || !chosenIsNew) return;
    setPicks((list) => [...list, chosen]);
    setCategory(categories.length === 1 ? categories[0].key : "");
    setPickedStyle(null);
    setPickedColor(null);
    setPickedSize(null);
    setPickedId(null);
    setSearch("");
  }

  const wanted = search.trim().toLowerCase();
  const shownColors = wanted
    ? colors.filter((option) => option.key.toLowerCase().includes(wanted))
    : colors;

  if (state?.message) {
    return (
      <p
        role="status"
        className="rounded-md bg-success-soft px-4 py-3 text-success-text"
      >
        {state.message}
      </p>
    );
  }

  return (
    <form onSubmit={onSubmit} className="grid gap-5">
      <input type="hidden" name="token" value={token} />
      {finalPicks.map((pick) => (
        <input key={pick.id} type="hidden" name="productId" value={pick.id} />
      ))}
      {/* Left empty by people; filled in by bots. */}
      <div aria-hidden className="hidden">
        <label>
          Website
          <input name="website" tabIndex={-1} autoComplete="off" />
        </label>
      </div>

      <fieldset className="grid gap-4">
        <legend className="mb-1 font-heading text-lg font-medium">
          {limit > 1 ? `1. Choose up to ${limit} pieces` : "1. Choose your product"}
        </legend>
        {limit > 1 ? (
          <p className="-mt-2 text-sm text-muted-foreground">
            Choose a piece, then press &ldquo;Add and choose another&rdquo; for the next one. You can choose up to {limit}.
          </p>
        ) : null}

        {picks.length > 0 ? (
          <ul className="grid gap-2" aria-label="Pieces you have chosen">
            {picks.map((pick, index) => (
              <li key={pick.id} className="flex items-center gap-3 rounded-md bg-primary-soft p-2">
                <ProductPhoto url={pick.imageUrl} size={56} className="size-14 shrink-0 rounded" />
                <span className="min-w-0 flex-1 text-sm">
                  <span className="text-muted-foreground">Piece {index + 1}: </span>
                  <strong>{describeProduct(pick)}</strong>
                </span>
                <button type="button" className="link shrink-0 text-sm" onClick={() => setPicks((list) => list.filter((item) => item.id !== pick.id))}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        {picks.length < limit ? (
        <>
        <div className="grid gap-1.5 sm:max-w-xs">
          <Label htmlFor="sel-title">{picks.length > 0 ? `Piece ${picks.length + 1} (optional)` : "Product"}</Label>
          <NativeSelect
            id="sel-title"
            required={picks.length === 0}
            value={category}
            onChange={(event) => {
              setCategory(event.target.value);
              setPickedStyle(null);
              setPickedColor(null);
              setPickedSize(null);
              setPickedId(null);
              setSearch("");
            }}
          >
            <option value="">Choose</option>
            {categoryGroups(categories).map(({ group, options }) =>
              group ? (
                <optgroup key={group} label={group}>
                  {options.map((option) => (
                    <option key={option.key} value={option.key}>
                      {option.label}
                    </option>
                  ))}
                </optgroup>
              ) : (
                options.map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.label}
                  </option>
                ))
              ),
            )}
          </NativeSelect>
        </div>

        {category && styles.length > 1 ? (
          <fieldset className="grid gap-2">
            <legend className="mb-1.5 text-sm font-medium">
              Type{" "}
              <span className="font-normal text-muted-foreground">
                ({styles.length} types of {categoryLabel.toLowerCase()})
              </span>
            </legend>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {styles.map((option) => (
                <label key={option.key} className="cursor-pointer">
                  <input
                    type="radio"
                    name="pick-style"
                    value={option.key}
                    checked={style === option.key}
                    onChange={() => {
                      setPickedStyle(option.key);
                      setPickedColor(null);
                      setPickedSize(null);
                      setPickedId(null);
                      setSearch("");
                    }}
                    className="peer sr-only"
                  />
                  <span className="flex h-full items-center gap-2.5 rounded-lg border-2 border-border bg-surface p-2 shadow-card peer-checked:border-primary peer-checked:bg-primary-soft peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                    <ProductPhoto url={option.imageUrl} size={64} className="size-14 shrink-0 rounded-md" />
                    <span className="grid min-w-0 gap-0.5">
                      <span className="text-sm leading-tight font-semibold">{option.label}</span>
                      <span className="text-xs text-muted-foreground">
                        {option.prints} {option.prints === 1 ? "print" : "prints"}
                      </span>
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : null}

        {category && style !== null && colors.length > 1 ? (
          <fieldset className="grid gap-2">
            <legend className="mb-1.5 text-sm font-medium">
              {styles.length > 1 ? `${typeHeading}: print or colour` : "Print or colour"}{" "}
              <span className="font-normal text-muted-foreground">
                ({colors.length} to choose from)
              </span>
            </legend>
            <p className="-mt-1 flex items-center gap-1.5 text-sm text-muted-foreground">
              <ZoomIn className="size-4 shrink-0" aria-hidden />
              Tap a photo to see the print up close. Tap its name to choose it.
            </p>
            {colors.length >= SEARCH_FROM ? (
              <Input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search, for example: blue"
                aria-label="Search prints and colours"
                className="sm:max-w-xs"
              />
            ) : null}
            <div className="grid max-h-[27rem] grid-cols-3 gap-2 overflow-y-auto rounded-lg border bg-surface-2 p-2 sm:grid-cols-4">
              {shownColors.map((option) => (
                <label key={option.key} className="cursor-pointer">
                  <input
                    type="radio"
                    name="pick-color"
                    value={option.key}
                    checked={color === option.key}
                    onChange={() => {
                      setPickedColor(option.key);
                      setPickedSize(null);
                      setPickedId(null);
                    }}
                    className="peer sr-only"
                  />
                  <span className="relative block h-full overflow-hidden rounded-md border-2 border-transparent bg-surface shadow-card peer-checked:border-primary peer-checked:bg-primary-soft peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                    <ProductPhoto
                      url={option.imageUrl}
                      size={150}
                      className="aspect-square w-full"
                    />
                    {option.photos.length > 0 ? (
                      <SeePhotos
                        count={option.photos.length}
                        label={option.key || typeHeading}
                        className="inset-x-0 top-0 aspect-square"
                        onOpen={() =>
                          setViewing({
                            photos: option.photos,
                            title: option.key ? `${typeHeading}, ${option.key}` : typeHeading,
                            chooseLabel: `Choose ${option.key || "this print"}`,
                            onChoose: () => {
                              setPickedColor(option.key);
                              setPickedSize(null);
                              setPickedId(null);
                              setViewing(null);
                            },
                          })
                        }
                      />
                    ) : null}
                    <span className="block px-1 py-1.5 text-center text-xs leading-tight">
                      {option.key || "As pictured"}
                    </span>
                  </span>
                </label>
              ))}
              {shownColors.length === 0 ? (
                <p className="col-span-full px-2 py-6 text-center text-muted-foreground">
                  Nothing matches that search. Try a shorter word.
                </p>
              ) : null}
            </div>
          </fieldset>
        ) : null}

        {/* Only one print (pillow inserts, say): there is no grid to pick from, so until a size is chosen (then "You chose"
            shows it) the creator still sees what it looks like (8 Dec 2026: Khushi saw no photo at all). */}
        {category && style !== null && colors.length === 1 && !chosen && colors[0].imageUrl ? (
          <div className="grid gap-1.5">
            <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <ZoomIn className="size-4 shrink-0" aria-hidden />
              Tap the photo to see it up close.
            </p>
            <span className="relative block w-40 overflow-hidden rounded-md border bg-surface shadow-card sm:w-48">
              <ProductPhoto url={colors[0].imageUrl} size={192} className="aspect-square w-full" />
              {colors[0].photos.length > 0 ? (
                <SeePhotos
                  count={colors[0].photos.length}
                  label={colors[0].key || typeHeading}
                  className="inset-x-0 top-0 aspect-square"
                  onOpen={() =>
                    setViewing({
                      photos: colors[0].photos,
                      title: colors[0].key ? `${typeHeading}, ${colors[0].key}` : typeHeading,
                    })
                  }
                />
              ) : null}
              {colors[0].key ? (
                <span className="block px-1 py-1.5 text-center text-xs leading-tight">{colors[0].key}</span>
              ) : null}
            </span>
          </div>
        ) : null}

        {color !== null && sizes.length > 1 ? (
          <div className="grid gap-1.5 sm:max-w-xs">
            <Label htmlFor="sel-size">Size</Label>
            <NativeSelect
              id="sel-size"
              required={picks.length === 0}
              value={size === null ? "" : String(sizes.indexOf(size))}
              onChange={(event) => {
                setPickedSize(
                  event.target.value === ""
                    ? null
                    : sizes[Number(event.target.value)],
                );
                setPickedId(null);
              }}
            >
              <option value="">Choose</option>
              {sizes.map((option, index) => (
                <option key={option} value={index}>
                  {option || "Standard"}
                </option>
              ))}
            </NativeSelect>
          </div>
        ) : null}

        {matches.length > 1 ? (
          <fieldset className="grid gap-2">
            <legend className="mb-1.5 text-sm font-medium">
              This comes in {matches.length} versions. Which one would you like?
            </legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {matches.map((product) => (
                <label key={product.id} className="cursor-pointer">
                  <input
                    type="radio"
                    name="pick-version"
                    value={product.id}
                    checked={pickedId === product.id}
                    onChange={() => setPickedId(product.id)}
                    className="peer sr-only"
                  />
                  <span className="flex h-full items-center gap-3 rounded-md border-2 border-border bg-surface p-2 peer-checked:border-primary peer-checked:bg-primary-soft peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
                    <span className="relative size-20 shrink-0">
                      <ProductPhoto
                        url={product.imageUrl}
                        size={80}
                        className="size-20 rounded"
                      />
                      {product.photos.length > 0 ? (
                        <SeePhotos
                          count={product.photos.length}
                          label={product.listingName ?? describeProduct(product)}
                          className="inset-0 rounded"
                          onOpen={() =>
                            setViewing({
                              photos: product.photos,
                              title: product.listingName ?? describeProduct(product),
                              chooseLabel: "Choose this one",
                              onChoose: () => {
                                setPickedId(product.id);
                                setViewing(null);
                              },
                            })
                          }
                        />
                      ) : null}
                    </span>
                    <span className="text-sm leading-snug">
                      {product.listingName ?? describeProduct(product)}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : null}

        {chosen ? (
          <div className="flex items-start gap-3 rounded-md bg-primary-soft p-3">
            {chosen.imageUrl ? (
              <button
                type="button"
                onClick={() => setViewing({ photos: chosen.photos, title: describeProduct(chosen) })}
                aria-label="See the photos of your choice up close"
                className="relative shrink-0 overflow-hidden rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ProductPhoto
                  url={chosen.imageUrl}
                  size={112}
                  className="size-28"
                />
                <span className="absolute right-1 bottom-1 grid size-7 place-items-center rounded-full bg-black/60 text-white">
                  <ZoomIn className="size-4" aria-hidden />
                </span>
              </button>
            ) : null}
            <div className="grid min-w-0 gap-1">
              <p>
                You chose: <strong>{describeProduct(chosen)}</strong>
              </p>
              {chosen.photos.length > 1 ? (
                <p>
                  <button
                    type="button"
                    className="link"
                    onClick={() => setViewing({ photos: chosen.photos, title: describeProduct(chosen) })}
                  >
                    See all {chosen.photos.length} photos
                  </button>
                </p>
              ) : null}
              {/* The full name only where it was what told the versions apart. */}
              {matches.length > 1 && chosen.listingName ? (
                <p className="text-sm text-muted-foreground">
                  {chosen.listingName}
                </p>
              ) : null}
              {chosen.amazonUrl || chosen.websiteUrl ? (
                <p>
                  {chosen.amazonUrl ? (
                    <a
                      className="link"
                      href={chosen.amazonUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      See it on Amazon
                    </a>
                  ) : null}
                  {chosen.amazonUrl && chosen.websiteUrl ? " or " : null}
                  {chosen.websiteUrl ? (
                    <a
                      className="link"
                      href={chosen.websiteUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {chosen.amazonUrl
                        ? "on our website"
                        : "See it on our website"}
                    </a>
                  ) : null}
                </p>
              ) : null}
              {canAddMore ? (
                <p>
                  <button type="button" onClick={addAndChooseAnother} className="mt-1 inline-flex h-9 items-center rounded-md border-2 border-primary bg-surface px-3 text-sm font-bold text-primary hover:bg-primary-faint">
                    Add and choose another ({picks.length + 1} of {limit})
                  </button>
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
        </>
        ) : (
          <p className="text-sm text-muted-foreground">That is all {limit} pieces. Remove one to choose a different piece.</p>
        )}
      </fieldset>

      <fieldset className="grid gap-3">
        <legend className="mb-1 font-heading text-lg font-medium">
          2. Where should we send it?
        </legend>
        <div className="grid gap-1.5">
          <Label htmlFor="shipName">Full name</Label>
          <Input
            id="shipName"
            name="shipName"
            required
            maxLength={100}
            autoComplete="name"
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            name="email"
            type="email"
            required
            maxLength={200}
            autoComplete="email"
            inputMode="email"
            placeholder="you@example.com"
          />
          <p className="text-xs text-muted-foreground">We&apos;ll email you when your gift arrives.</p>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="address1">Address</Label>
          <Input
            id="address1"
            name="address1"
            required
            maxLength={150}
            autoComplete="address-line1"
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="address2">Apartment, suite (optional)</Label>
          <Input
            id="address2"
            name="address2"
            maxLength={150}
            autoComplete="address-line2"
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="grid gap-1.5">
            <Label htmlFor="postalCode">ZIP code</Label>
            <Input
              id="postalCode"
              name="postalCode"
              required
              maxLength={20}
              autoComplete="postal-code"
              inputMode={inUs ? "numeric" : undefined}
              onChange={(event) => fillFromZip(event.target.value)}
            />
            {zipNote ? <p className="text-xs text-muted-foreground">{zipNote}</p> : null}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="city">City</Label>
            <Input
              id="city"
              name="city"
              required
              maxLength={80}
              autoComplete="address-level2"
              value={city}
              onChange={(event) => setCity(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="state">State</Label>
            {inUs ? (
              <NativeSelect
                id="state"
                name="state"
                required
                value={usState}
                onChange={(event) => setUsState(event.target.value)}
                autoComplete="address-level1"
              >
                <option value="">Choose</option>
                {US_STATES.map(([code, name]) => (
                  <option key={code} value={code}>
                    {name}
                  </option>
                ))}
              </NativeSelect>
            ) : (
              <Input
                id="state"
                name="state"
                required
                maxLength={60}
                autoComplete="address-level1"
              />
            )}
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor="country">Country</Label>
            <Input
              id="country"
              name="country"
              required
              maxLength={60}
              value={country}
              onChange={(event) => setCountry(event.target.value)}
              autoComplete="country-name"
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="phone">Phone (for the courier, optional)</Label>
            <Input
              id="phone"
              name="phone"
              type="tel"
              maxLength={30}
              autoComplete="tel"
            />
          </div>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="note">Anything we should know? (optional)</Label>
          <Textarea id="note" name="note" rows={2} maxLength={500} />
        </div>
      </fieldset>

      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          name="consent"
          value="yes"
          required
          className="mt-1"
        />
        <span>
          I agree to these details being used to send me this product. See our{" "}
          <a className="link" href={withBase("/privacy")} target="_blank">
            privacy page
          </a>
          .
        </span>
      </label>

      <FormError state={state} />
      {finalPicks.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Choose your product above to continue.
        </p>
      ) : null}
      <SubmitButton
        variant="action"
        size="lg"
        pending={pending}
        pendingLabel="Sending..."
        disabled={finalPicks.length === 0}
      >
        {finalPicks.length > 1 ? `Confirm my ${finalPicks.length} choices` : "Confirm my choice"}
      </SubmitButton>
      {viewing ? (
        <PhotoViewer photos={viewing.photos} title={viewing.title} chooseLabel={viewing.chooseLabel} onChoose={viewing.onChoose} onClose={() => setViewing(null)} />
      ) : null}
    </form>
  );
}

/** The categories under their room headings (Ridhi), in order; categories without a room stand alone. */
function categoryGroups(categories: SelectionCategory[]): { group: string | null; options: SelectionCategory[] }[] {
  const out: { group: string | null; options: SelectionCategory[] }[] = [];
  for (const option of categories) {
    const last = out.at(-1);
    if (last && last.group === option.group && option.group !== null) last.options.push(option);
    else out.push({ group: option.group, options: [option] });
  }
  return out;
}
