import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import "fake-indexeddb/auto";
import { checkpoint, restore } from "../chrome/checkpoints.js";

globalThis.document = new JSDOM("").window.document;
globalThis.chrome = {runtime: {onMessage: {addListener() {}}}};
const { parsePage } = await import("../chrome/parser.js");
const origin = "https://moodle.ucl.ac.uk";

test("recognises login and enrolment body markers even in a template", () => {
  for (const id of ["page-enrol-index", "page-login-index"]) {
    const page = parsePage(`<body id="${id}"><main>Sign in</main></body>`, origin);
    assert.ok(page.accessError);
  }
});

test("extracts assignment instructions and due date without submission text or actions", () => {
  const page = parsePage(`<body class="course-17"><main>
    <div id="intro">Write a <b>report</b>. <a href="/pluginfile.php/123/mod_assign/introattachment/0/Guide.pdf">Guide</a></div>
    <div data-region="activity-dates"><div>Opened: Monday</div><div><strong>Due:</strong> Friday, 3 pm</div></div>
    <form action="/mod/assign/view.php?id=8&action=editsubmission">Private response</form>
    </main></body>`, origin + "/mod/assign/view.php?id=8");
  assert.equal(page.courseId, 17);
  assert.equal(page.assessment.deadline, "Due: Friday, 3 pm");
  assert.equal(page.assessment.instructions, "Write a report. Guide");
  assert.equal(page.materials[0].filename, "Guide.pdf");
});

test("quiz links are view-only and missing dates stay unknown", () => {
  const course = parsePage('<a href="/mod/quiz/view.php?id=4&attempt=123">Practice</a>', origin + "/course/view.php?id=17");
  assert.equal(course.materials[0].url, origin + "/mod/quiz/view.php?id=4");
  assert.equal(parsePage("<main></main>", course.materials[0].url).assessment.deadline, null);
});

test("checkpoint expires, drops secrets and cannot cross sessions", async () => {
  const scan = { session: "A", sesskey: "secret", expires: Date.now()+60000,
                 pages: new Map([["a", { retry: true }]]), found: new Map() };
  await checkpoint(17, scan);
  const saved = await restore(17, "A", false);
  assert.equal(saved.pages.get("a").retry, true);
  assert.equal(saved.sesskey, undefined);
  assert.equal(await restore(17, "B", false), undefined);
  await checkpoint(17, scan);
  assert.equal(await restore(17, "A", true), undefined);
  await checkpoint(17, {...scan, expires: Date.now()-1});
  assert.equal(await restore(17, "A", false), undefined);
});
