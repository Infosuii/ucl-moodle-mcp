import { fileUrl, localUrl, moduleRoute, positiveInt, viewUrl } from "./routes.js";

function nameOf(anchor) {
  const title = anchor.querySelector(".instancename, .aalink") || anchor;
  const clone = title.cloneNode(true);
  clone.querySelectorAll(".accesshide, .sr-only, .visually-hidden, .activityiconcontainer").forEach((el) => el.remove());
  return (clone.textContent?.trim() || anchor.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
}

function sectionName(element) {
  const section = element.closest("[data-sectionname], [data-for='section'], li.section, .course-section");
  return section?.dataset.sectionname
    || section?.querySelector(".sectionname, [data-for='section_title']")?.textContent.trim()
    || "";
}

function assessmentInfo(content) {
  const intro = content.querySelector("#intro, .activity-description, [data-region='activity-description']");
  const instructions = (intro?.textContent || "").replace(/\s+/g, " ").trim();
  const dates = [];
  for (const element of content.querySelectorAll(
    "[data-region='activity-dates'] > div, .activity-dates > div, .submissionstatustable tr, .quizinfo p, .quizinfo div"
  )) {
    const text = element.textContent.replace(/\s+/g, " ").trim();
    if (/^(due(?: date)?|opens?|closes?|cut.off date|the quiz will close|this quiz closed)\b/i.test(text)) {
      dates.push(text.slice(0, 250));
    }
  }
  const unique = [...new Set(dates)];
  return {
    instructions: instructions.slice(0, 4000),
    instructions_truncated: instructions.length > 4000,
    dates: unique,
    deadline: unique.find((text) => /^(due|clos|the quiz will close|this quiz closed)/i.test(text)) || null,
  };
}

export function parsePage(html, base) {
  // Template contents stay inert. No Moodle script, image or frame is loaded.
  const template = document.createElement("template");
  template.innerHTML = html;
  const root = template.content;
  const content = root.querySelector("#region-main, [role='main'], main") || root;
  const sections = new Set();
  const chapters = new Set();
  const materials = new Map();
  const baseUrl = new URL(base);
  const courseId = baseUrl.searchParams.get("id");
  const activeTab = [...content.querySelectorAll("#tabs-tree-start .nav-link.active")].at(-1);
  const pageSection = activeTab ? nameOf(activeTab) : "";

  for (const anchor of content.querySelectorAll("a[href]")) {
    const url = localUrl(anchor.getAttribute("href"), base);
    if (!url) continue;

    // Moodle shows section links under different course formats.
    const id = url.searchParams.get("id");
    if (url.pathname === "/course/section.php" && positiveInt(id)) {
      sections.add(new URL("/course/section.php?id=" + id, base).href);
    }
    const section = url.searchParams.get("section");
    if (url.pathname === "/course/view.php" && id === courseId && positiveInt(section)) {
      sections.add(new URL("/course/view.php?id=" + id + "&section=" + section, base).href);
    }

    const file = fileUrl(url);
    if (file) {
      const rawName = file.pathname.split("/").at(-1);
      let filename = rawName;
      try {
        filename = decodeURIComponent(rawName);
      } catch {
        // Preserve the encoded name for older resources with malformed filenames.
      }
      materials.set(file.href, { title: nameOf(anchor) || filename, filename, kind: "file",
        section: sectionName(anchor) || pageSection, url: file.href });
      continue;
    }

    const view = viewUrl(url);
    if (!view) continue;
    const kind = moduleRoute(view);
    if (kind === "book" && view.searchParams.has("chapterid")) {
      if (id === courseId && baseUrl.pathname === view.pathname) chapters.add(view.href);
      continue;
    }
    if (baseUrl.pathname.startsWith("/course/")) {
      const title = nameOf(anchor);
      if (title) materials.set(view.href, { title, kind, section: sectionName(anchor) || pageSection, url: view.href });
    }
  }

  // Book chapter navigation can sit outside the main content region.
  if (baseUrl.pathname === "/mod/book/view.php") {
    for (const anchor of root.querySelectorAll("a[href*='chapterid=']")) {
      const url = localUrl(anchor.getAttribute("href"), base);
      const view = url && viewUrl(url);
      if (view?.pathname === baseUrl.pathname && view.searchParams.get("id") === courseId) {
        chapters.add(view.href);
      }
    }
  }

  const found = [...materials.values()];
  // Core File resources may render the actual file as an embedded document.
  if (baseUrl.pathname === "/mod/resource/view.php") {
    for (const embed of content.querySelectorAll("iframe[src], embed[src], object[data]")) {
      const url = localUrl(embed.getAttribute("src") || embed.getAttribute("data"), base);
      const file = url && fileUrl(url);
      if (file) found.push({ kind: "file", url: file.href });
    }
  }
  // HTML template parsing drops the body element and its login/enrolment marker.
  const body = html.match(/<body\b[^>]*>/i)?.[0] || "";
  const course = body.match(/\bcourse-(\d+)\b/)?.[1];
  const accessError = /\bid\s*=\s*["']?page-(login|enrol)-/i.test(body) || Boolean(root.querySelector(
    "#notice .continuebutton, .moodle-exception-message, #page-enrol-index, #page-login-index, form#login input[type=password]",
  ));
  return {
    sections: [...sections], chapters: [...chapters], materials: found, accessError,
    ...(course && { courseId: Number(course) }),
    ...(["assign", "quiz"].includes(moduleRoute(baseUrl)) && { assessment: assessmentInfo(content) }),
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || message?.target !== "moodle-parser") return;
  try {
    if (Array.isArray(message.titles)) {
      const template = document.createElement("template");
      sendResponse(message.titles.map((title) => {
        template.innerHTML = title;
        return (template.content.textContent || "").replace(/\s+/g, " ").trim();
      }));
      return;
    }
    sendResponse(parsePage(message.html, message.base));
  } catch {
    sendResponse({ error: "Chrome could not read the Moodle page." });
  }
});
