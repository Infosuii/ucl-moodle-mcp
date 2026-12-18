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
  return url.pathname.match(/^\/mod\/(resource|folder|page|book|assign|quiz|url)\/view\.php$/)?.[1] ?? null;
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

// Moodle file storage responds with expiring AWS Signature Version 4 URLs.
export function signedStorageUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === "https://ucl-eu-west-2-moodle-sitedata.s3.eu-west-2.amazonaws.com" &&
        !url.username && !url.password && /^[a-f0-9]{64}$/i.test(url.searchParams.get("X-Amz-Signature") || "")) {
      return url;
    }
  } catch {
    // Only absolute URLs from the response to a Moodle download are candidates.
  }
  return null;
}
