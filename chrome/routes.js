export const ORIGIN = "https://moodle.ucl.ac.uk";
export const MAX_FILE_BYTES = 200 * 1024 * 1024;

export function localUrl(value, base = ORIGIN) {
  try {
    const url = new URL(value, base);
    if (url.origin === ORIGIN && !url.username && !url.password) return url;
  } catch {
    // Ignore malformed Moodle links.
  }
  return null;
}

export function positiveInt(value) {
  return /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

export function moduleRoute(url) {
  return url.pathname.match(/^\/mod\/(resource|folder|page|book|assign|url)\/view\.php$/)?.[1] ?? null;
}

export function viewUrl(url) {
  const type = moduleRoute(url);
  const id = url.searchParams.get("id");
  if (!type || !positiveInt(id)) return null;
  const clean = new URL(url.pathname, ORIGIN);
  clean.searchParams.set("id", id);
  if (type === "book" && positiveInt(url.searchParams.get("chapterid"))) {
    clean.searchParams.set("chapterid", url.searchParams.get("chapterid"));
  }
  return clean;
}

export function fileUrl(url) {
  const match = url.pathname.match(
    /^\/pluginfile\.php\/\d+\/(mod_[a-z][a-z_0-9]*|course)\/(content|intro|introattachment|activityattachment|chapter|section)\/(.+)$/,
  );
  if (!match || /%2f|%5c|%00/i.test(url.pathname)) return null;
  return new URL(url.pathname, ORIGIN);
}
