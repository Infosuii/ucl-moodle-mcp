import { checkpoint, restore } from "./checkpoints.js";
import { fileUrl, localUrl, MAX_FILE_BYTES, moduleRoute, ORIGIN, positiveInt, signedStorageUrl, viewUrl } from "./routes.js";

const HOST = "com.ucl_moodle.codex";
const MAX_COURSE_SECTIONS = 120;
const PAGE_REQUEST_TIMEOUT_MS = 12_000;
const PAGE_RETRY_TIMEOUT_MS = 24_000;
const DEEP_SCAN_SLICE_MS = 50_000;
const DEEP_SCAN_LIFETIME_MS = 5 * 60_000;
const MAX_DEEP_SCANS = 8;
const ACTIVE = new Map();
const DEEP_SCANS = new Map();
let port;
let openingParser;

async function badge(text, title, color) {
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text });
  await chrome.action.setTitle({ title });
}

function connect() {
  if (port) return;
  const native = chrome.runtime.connectNative(HOST);
  let startupError;
  port = native;
  native.onMessage.addListener((message) => {
    if (message.ready) {
      void badge("ON", "Moodle bridge connected. Use moodle_status to check sign-in.", "#236845");
    } else if (message.cancel) {
      ACTIVE.get(message.cancel)?.abort();
    } else if (message.id) {
      void handle(native, message);
    } else if (message.error) {
      startupError = message.error;
    }
  });
  native.onDisconnect.addListener(() => {
    const transportError = chrome.runtime.lastError?.message;
    const reason = startupError ?? transportError ?? "Chrome bridge disconnected.";
    for (const controller of ACTIVE.values()) controller.abort();
    if (port === native) port = undefined;
    void badge("!", reason + " Click to reconnect.", "#983b2e");
  });
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.action.onClicked.addListener(connect);

class MoodleTransportError extends Error {
  constructor(url, cause) {
    const path = new URL(url).pathname.split("/").slice(0, 3).join("/");
    const match = cause?.message?.match(/\b(?:net::)?ERR_[A-Z_]+\b/);
    const reason = match?.[0] || (cause?.name === "TypeError" ? "Fetch failed" : "Browser request failed");
    super(`Chrome could not complete the Moodle request for ${path} (${reason}).`, { cause });
  }
}

async function request(url, signal, { download = false, ...options } = {}) {
  let response;
  try {
    response = await fetch(url, {
      credentials: "include",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      redirect: "follow",
      signal,
      ...options,
    });
  } catch (cause) {
    if (signal.aborted) throw new Error("Moodle request timed out.", { cause });
    throw new MoodleTransportError(url, cause);
  }
  const final = localUrl(response.url);
  const storage = download && signedStorageUrl(response.url);
  if (!final && !storage) throw new Error("Moodle redirected the request to a different site.");
  if ((final && /^\/login\//.test(final.pathname)) || response.status === 401) {
    throw new Error("Sign into Moodle at https://moodle.ucl.ac.uk in this Chrome profile and retry.");
  }
  if (storage && response.status === 403) {
    throw new Error("Moodle file storage rejected the signed download. Retry from the Moodle activity or file link.");
  }
  if (response.status === 403 || response.headers.get("cf-mitigated") === "challenge") {
    throw new Error("UCL Moodle denied this request. Check your Moodle sign-in and access in Chrome.");
  }
  if (!response.ok) throw new Error("UCL Moodle returned HTTP " + response.status + ".");
  return response;
}

async function page(url, signal) {
  const response = await request(url, signal);
  if (!response.headers.get("content-type")?.includes("html")) {
    await response.body?.cancel();
    throw new Error("Moodle returned a file where a course page was expected.");
  }
  return { html: await response.text(), base: response.url };
}

async function ajax(methodname, args, signal, sesskey) {
  const query = new URLSearchParams({ info: methodname });
  if (sesskey) query.set("sesskey", sesskey);
  const route = sesskey ? "service.php" : "service-nologin.php";
  const response = await request(ORIGIN + "/lib/ajax/" + route + "?" + query, signal, {
    method: "POST",
    body: JSON.stringify([{ index: 0, methodname, args }]),
    headers: { "Content-Type": "application/json" },
  });
  const body = await response.json().catch(() => null);
  return Array.isArray(body) && !body[0]?.error ? body[0]?.data : null;
}

function sessionKey(html) {
  return html.match(/["']?sesskey["']?\s*:\s*["']([a-z0-9]+)["']/i)?.[1];
}

async function fingerprint(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
}

async function courses(signal) {
  const { html } = await page(ORIGIN + "/my/courses.php", signal);
  const sesskey = sessionKey(html);
  if (!sesskey || /<body[^>]+\bid=["']page-login-/.test(html)) {
    throw new Error("Sign into Moodle at https://moodle.ucl.ac.uk in this Chrome profile and retry.");
  }
  const data = await ajax("core_course_get_enrolled_courses_by_timeline_classification",
    { classification: "all", offset: 0, limit: 0 }, signal, sesskey);
  if (!Array.isArray(data?.courses)) {
    throw new Error("Moodle did not return your course list. Reopen My courses in Chrome and retry.");
  }
  const enrolled = data.courses.filter((course) => positiveInt(course.id)).map((course) => ({
    id: Number(course.id),
    name: course.fullname,
    code: course.shortname,
    url: ORIGIN + "/course/view.php?id=" + course.id,
  }));
  const user = html.match(/\bM\.cfg\s*=\s*\{[^;]*?["']userid["']\s*:\s*["']?(\d+)/i)?.[1]
    || html.match(/<body\b[^>]*\buser-(\d+)\b/i)?.[1];
  const account = positiveInt(user) ? await fingerprint(ORIGIN + "/user/" + user) : null;
  return { courses: enrolled, account, session: await fingerprint([ORIGIN, account, sesskey].join("|")) };
}

async function mobileService(signal) {
  const data = await ajax("tool_mobile_get_public_config", {}, signal);
  const flag = data?.enablemobilewebservice;
  if (![true, false, 0, 1, "0", "1"].includes(flag)) {
    throw new Error("UCL Moodle did not expose its mobile web service setting.");
  }
  return { mobile_web_services_enabled: flag === true || flag === 1 || flag === "1" };
}

function pageSignal(signal, timeout = PAGE_REQUEST_TIMEOUT_MS) {
  return AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
}

async function readPage(url, signal, timeout) {
  const requestSignal = pageSignal(signal, timeout);
  try {
    return await parseWithTimeout(await page(url, requestSignal), requestSignal);
  } catch (error) {
    requestSignal.throwIfAborted();
    throw error;
  }
}

async function parseWithTimeout(input, requestSignal) {
  requestSignal.throwIfAborted();
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(requestSignal.reason);
    requestSignal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([parsePage(input), cancelled]);
  } finally {
    requestSignal.removeEventListener("abort", onAbort);
  }
}

async function parsePage(input) {
  if (!openingParser) {
    openingParser = chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL("offscreen.html")],
    }).then((contexts) => {
      if (!contexts.length) {
        return chrome.offscreen.createDocument({
          url: "offscreen.html",
          reasons: ["DOM_PARSER"],
          justification: "Extract Moodle course file links from inert course HTML.",
        });
      }
    });
  }
  try {
    await openingParser;
  } finally {
    openingParser = undefined;
  }
  const parsed = await chrome.runtime.sendMessage({ target: "moodle-parser", ...input });
  if (!parsed || parsed.error) throw new Error(parsed?.error ?? "Could not read the Moodle course.");
  if (parsed.accessError) throw new Error("Moodle did not grant access to this page.");
  return parsed;
}

async function visit(urls, signal, apply) {
  const pending = urls.values();
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (const item of pending) {
      if (signal.aborted) return;
      await apply(item);
    }
  }));
}

function courseSectionUrl(value, courseId) {
  if (typeof value !== "string") return null;
  const url = localUrl(value);
  if (!url) return null;
  const id = url.searchParams.get("id");
  if (url.pathname === "/course/section.php" && positiveInt(id)) {
    return ORIGIN + "/course/section.php?id=" + id;
  }
  const section = url.searchParams.get("section");
  if (url.pathname === "/course/view.php" && id === String(courseId) && positiveInt(section)) {
    return ORIGIN + "/course/view.php?id=" + id + "&section=" + section;
  }
  return null;
}

async function courseIndex(courseId, signal, sesskey) {
  if (!sesskey) return null;
  try {
    const raw = await ajax("core_courseformat_get_state", { courseid: Number(courseId) }, pageSignal(signal), sesskey);
    const state = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (Number(state?.course?.id) !== Number(courseId) ||
        !Array.isArray(state.section) || !Array.isArray(state.cm)) return null;

    const sections = new Map(state.section.map((section) => [Number(section.id), section]));
    const materials = new Map();
    for (const item of state.cm) {
      if (!(item.uservisible === true || item.uservisible === 1) ||
          typeof item.name !== "string" || typeof item.url !== "string") continue;
      const rawUrl = localUrl(item.url);
      const url = rawUrl && viewUrl(rawUrl);
      const section = sections.get(Number(item.sectionid));
      if (url && section) {
        materials.set(url.href, {
          title: item.name.trim(), kind: moduleRoute(url), section: section.title?.trim() || "", url: url.href,
        });
      }
    }
    const titles = [...new Set([...materials.values()].flatMap(({ title, section }) => [title, section]))];
    const plain = await parseWithTimeout({ titles }, pageSignal(signal));
    const decoded = new Map(titles.map((title, index) => [title, plain[index]]));
    for (const item of materials.values()) {
      item.title = decoded.get(item.title);
      item.section = decoded.get(item.section);
    }
    // The index supplies the activity list. HTML still supplies inline file links in deep scans.
    const sectionUrls = state.section.map((section) => courseSectionUrl(section.sectionurl, courseId)).filter(Boolean);
    return materials.size ? { materials, sectionUrls, ids: new Set(sections.keys()) } : null;
  } catch {
    return null;
  }
}

async function deepScan(courseId, sesskey, restart) {
  if (!sesskey) return null;
  const now = Date.now();
  const session = await fingerprint(ORIGIN + "|" + sesskey);
  for (const [id, scan] of DEEP_SCANS) {
    if (scan.session !== session || scan.expires <= now) DEEP_SCANS.delete(id);
  }
  const id = Number(courseId);
  const memory = restart ? null : DEEP_SCANS.get(id);
  const existing = memory ?? await restore(id, session, restart).catch(() => null);
  DEEP_SCANS.delete(id);
  if (DEEP_SCANS.size >= MAX_DEEP_SCANS) DEEP_SCANS.delete(DEEP_SCANS.keys().next().value);
  const scan = existing ?? { session, expires: now + DEEP_SCAN_LIFETIME_MS, pages: new Map(), found: new Map() };
  DEEP_SCANS.set(id, scan);
  return scan;
}

function isTransient(error) {
  return error instanceof MoodleTransportError || error?.name === "TimeoutError" ||
    error?.cause?.name === "TimeoutError" || /^UCL Moodle returned HTTP 5\d{2}\./.test(error?.message);
}

async function materials(courseId, deep, signal, targetFilename, restart) {
  if (!positiveInt(courseId)) throw new Error("Supply a positive Moodle course ID.");
  const main = ORIGIN + "/course/view.php?id=" + courseId;
  const requestSignal = pageSignal(signal);
  const input = await page(main, requestSignal);
  const first = await parseWithTimeout(input, requestSignal);
  const sesskey = sessionKey(input.html);
  if (!deep && restart) {
    DEEP_SCANS.delete(Number(courseId));
    await checkpoint(Number(courseId), null).catch(() => {});
  }
  const saved = deep ? await deepScan(courseId, sesskey, restart) : null;
  const index = saved?.index ?? await courseIndex(courseId, signal, sesskey);
  if (saved && index) saved.index = index;
  const found = saved?.found ?? new Map();
  const target = typeof targetFilename === "string" ? targetFilename.normalize("NFKC").toLowerCase() : "";
  const exactFile = new AbortController();
  const scanSignal = target ? AbortSignal.any([signal, exactFile.signal]) : signal;
  const sections = [];
  const seenSections = new Set([main, input.base]);
  const seenActivities = new Set();
  const failedPages = new Set();
  const retryPages = new Set();
  let sectionLimitReached = false;
  let unverified = false;

  function addSections(urls) {
    for (const url of urls) {
      if (seenSections.has(url)) continue;
      const section = new URL(url);
      if (index && section.pathname === "/course/section.php" &&
          !index.ids.has(Number(section.searchParams.get("id")))) {
        unverified = true;
        continue;
      }
      if (sections.length >= MAX_COURSE_SECTIONS) {
        sectionLimitReached = true;
        break;
      }
      seenSections.add(url);
      sections.push(url);
    }
  }

  const matchesTarget = (item) => target && item.kind === "file" &&
    item.filename?.normalize("NFKC").toLowerCase() === target;

  function add(items, parent) {
    for (const item of items) {
      const section = item.section || parent?.section || "";
      const previous = found.get(item.url);
      if (!previous || (!previous.section && section)) {
        found.set(item.url, {
          ...item,
          section,
          ...(parent && { activity: parent.title }),
        });
      }
      if (matchesTarget(item)) exactFile.abort();
    }
  }

  if (index) add(index.materials.values());
  add(first.materials);
  if (target && [...found.values()].some(matchesTarget)) exactFile.abort();
  if (index && !deep) return { materials: [...found.values()], warnings: [] };

  async function scanPage(url) {
    const cached = saved?.pages.get(url);
    if (cached?.detail) return cached.detail;
    if (cached?.failed) {
      failedPages.add(url);
      return null;
    }
    try {
      const detail = await readPage(url, scanSignal, cached?.retry ? PAGE_RETRY_TIMEOUT_MS : undefined);
      delete detail.assessment;
      saved?.pages.set(url, { detail });
      retryPages.delete(url);
      return detail;
    } catch (error) {
      // A scan deadline or exact match cancels the request without using its retry.
      if (scanSignal.aborted) return null;
      const latest = saved?.pages.get(url);
      if (latest?.detail) return latest.detail;
      if (saved && !latest && isTransient(error)) {
        saved.pages.set(url, { retry: true });
        retryPages.add(url);
      } else {
        saved?.pages.set(url, { failed: true });
        retryPages.delete(url);
        failedPages.add(url);
      }
      return null;
    }
  }

  async function scanAttachments() {
    const pages = [...found.values()]
      .filter((item) => !seenActivities.has(item.url) && ["folder", "page", "book", "assign"].includes(item.kind))
      .sort((left, right) => Number(right.kind === "folder") - Number(left.kind === "folder"));
    await visit(pages, scanSignal, async (parent) => {
      seenActivities.add(parent.url);
      const detail = await scanPage(parent.url);
      if (!detail) return;
      add(detail.materials, parent);
      for (const chapter of detail.chapters) {
        if (scanSignal.aborted) break;
        const chapterPage = await scanPage(chapter);
        if (chapterPage) add(chapterPage.materials, parent);
      }
    });
  }

  if (index && deep) await scanAttachments();

  addSections([...first.sections, ...(index?.sectionUrls ?? [])]);
  for (let offset = 0; offset < sections.length && !scanSignal.aborted;) {
    const batch = sections.slice(offset);
    offset += batch.length;
    await visit(batch, scanSignal, async (url) => {
      const detail = await scanPage(url);
      if (!detail) return;
      if (detail.courseId && detail.courseId !== Number(courseId)) {
        unverified = true;
        return;
      }
      if (!index && url.includes("/course/section.php") && !detail.courseId) unverified = true;
      add(detail.materials);
      addSections(detail.sections.map((link) => courseSectionUrl(link, courseId)).filter(Boolean));
    });
  }

  if (deep && !scanSignal.aborted) await scanAttachments();

  const warnings = [];
  if (exactFile.signal.aborted) {
    return {
      materials: [...found.values()],
      warnings: ["Found the requested filename. Use deep=True to check every activity for other copies."],
    };
  }
  if (unverified) warnings.push("Could not verify every section against this course. Results may be partial.");
  if (failedPages.size) warnings.push(`Moodle did not load ${failedPages.size} linked pages. Results may be partial.`);
  if (sectionLimitReached) warnings.push(`The scan reached ${MAX_COURSE_SECTIONS} course sections. Results may be partial.`);
  if (saved && (signal.aborted || retryPages.size)) {
    saved.expires = Date.now() + DEEP_SCAN_LIFETIME_MS;
    await checkpoint(Number(courseId), saved).catch(() => {
      warnings.push("Keep Chromium open to resume. The scan could not be saved on disk.");
    });
    warnings.push("The attachment scan has more pages to check. Repeat the call without refresh to resume it.");
    return { materials: [...found.values()], warnings, scan_pending: true };
  }
  if (saved) {
    DEEP_SCANS.delete(Number(courseId));
    await checkpoint(Number(courseId), null).catch(() => {});
  }
  if (signal.aborted) warnings.push("The scan timed out. Results are partial.");
  return { materials: [...found.values()], warnings };
}

function filenameFrom(disposition = "") {
  const extended = disposition.match(/filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i)?.[1];
  if (extended) {
    try {
      return decodeURIComponent(extended.trim());
    } catch {
      // Fall back to the older filename field.
    }
  }
  return disposition.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i)?.slice(1).find(Boolean)?.trim() || "";
}

async function requestDownload(url, option, signal) {
  const preferred = new URL(url);
  preferred.searchParams.set(option, "1");
  try {
    return await request(preferred, signal, { download: true });
  } catch (firstError) {
    if (!(firstError instanceof MoodleTransportError)) throw firstError;
    try {
      return await request(url, signal, { download: true });
    } catch (error) {
      if (!(error instanceof MoodleTransportError)) throw error;
      throw new Error(`${error.message} The request also failed with ${option}=1.`, { cause: firstError });
    }
  }
}

function resourceFiles(detail) {
  return [...new Set(detail.materials.filter((item) => item.kind === "file").map((item) => item.url))];
}

async function assessments(urls, signal) {
  if (!Array.isArray(urls) || urls.length > 9) throw new Error("Choose up to nine assessments.");
  const details = {};
  await visit(urls, signal, async (value) => {
    const raw = localUrl(value);
    const view = raw && viewUrl(raw);
    if (!view || !["assign", "quiz"].includes(moduleRoute(view))) throw new Error("Invalid assessment URL.");
    try {
      const detail = await readPage(view.href, signal);
      if (!detail.assessment) throw new Error("Assessment information unavailable.");
      details[value] = {
        ...detail.assessment, attachments: detail.materials.filter((item) => item.kind === "file"),
      };
    } catch (error) {
      details[value] = { warning: error.message };
    }
  });
  return details;
}

async function download(value, signal, send, previousTag) {
  const url = localUrl(value);
  const view = url && viewUrl(url);
  const file = url && fileUrl(url);
  if (!file && (!view || moduleRoute(view) !== "resource")) {
    throw new Error("Choose a Moodle file URL or a File activity from the materials list.");
  }
  const response = await requestDownload(file || view, file ? "forcedownload" : "redirect", signal);
  const final = localUrl(response.url);
  const storage = signedStorageUrl(response.url);
  const sourceFile = (final && fileUrl(final)) || file;
  let name = filenameFrom(response.headers.get("content-disposition") ||
    storage?.searchParams.get("response-content-disposition") || "");

  if (view && !storage && !sourceFile && !name && response.headers.get("content-type")?.includes("html")) {
    let linked = resourceFiles(await parsePage({ html: await response.text(), base: response.url }));
    if (linked.length === 0 && final.searchParams.has("redirect")) {
      linked = resourceFiles(await readPage(view.href, signal));
    }
    if (linked.length !== 1) throw new Error("Moodle returned a resource page. Choose its direct file link.");
    return download(linked[0], signal, send, previousTag);
  }
  if (!(storage || (final && fileUrl(final))) || !response.body) {
    await response.body?.cancel();
    throw new Error("Moodle did not return a downloadable course file.");
  }
  if (!name && response.headers.get("content-type")?.includes("html")) {
    await response.body.cancel();
    throw new Error("Moodle returned a web page in place of the file.");
  }
  if (!name && !sourceFile) {
    await response.body.cancel();
    const linked = resourceFiles(await readPage(view.href, signal));
    if (linked.length !== 1) throw new Error("Moodle file storage did not provide a filename. Choose the direct file link.");
    return download(linked[0], signal, send, previousTag);
  }
  if (!name) {
    const segment = sourceFile.pathname.split("/").at(-1);
    try {
      name = decodeURIComponent(segment);
    } catch {
      name = segment;
    }
  }

  const header = response.headers.get("content-length");
  const bytes = header && !response.headers.get("content-encoding") ? Number(header) : null;
  if (bytes > MAX_FILE_BYTES) {
    await response.body.cancel();
    throw new Error("This file exceeds the 200 MiB download limit.");
  }
  const tag = response.headers.get("etag");
  const etag = tag && /^"[^"]{1,256}"$/.test(tag) ? tag : null;
  if (etag && etag === previousTag) {
    await response.body.cancel();
    send({ done: true, unchanged: true });
    return;
  }
  send({ file: { name, bytes, etag } });
  const reader = response.body.getReader();
  let total = 0;
  try {
    while (true) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      total += chunk.length;
      if (total > MAX_FILE_BYTES) throw new Error("This file exceeds the 200 MiB download limit.");
      for (let offset = 0; offset < chunk.length; offset += 48 * 1024) {
        const slice = chunk.subarray(offset, offset + 48 * 1024);
        const binary = [...slice].map((byte) => String.fromCharCode(byte)).join("");
        send({ chunk: btoa(binary) });
      }
    }
    send({ done: true });
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function handle(native, { id, op, args = {} }) {
  const control = new AbortController();
  ACTIVE.set(id, control);
  const maximum = op === "materials" && args.deep ? DEEP_SCAN_SLICE_MS : 75_000;
  const budget = Number.isFinite(args.budget_ms) ? Math.min(maximum, Math.max(1, args.budget_ms)) : maximum;
  const timer = setTimeout(() => control.abort(), budget);
  const send = (reply) => native.postMessage({ id, ...reply });
  try {
    if (op === "mobile_service") send({ result: await mobileService(control.signal) });
    if (op === "courses") send({ result: await courses(pageSignal(control.signal, 20_000)) });
    if (op === "assessments") send({ result: await assessments(args.urls, control.signal) });
    if (op === "materials") {
      send({ result: await materials(args.course_id, args.deep, control.signal, args.target_filename, args.restart_scan) });
    }
    if (op === "download") await download(args.url, control.signal, send, args.etag);
  } catch (error) {
    try {
      send({ error: error instanceof Error ? error.message : "Moodle request failed." });
    } catch {
      // Chrome closed the native port while the request was running.
    }
  } finally {
    clearTimeout(timer);
    ACTIVE.delete(id);
  }
}
