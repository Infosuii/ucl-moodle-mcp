import assert from "node:assert/strict";
import test from "node:test";

const course = "https://moodle.ucl.ac.uk/course/view.php?id=17";
const project = `${course}&section=4`;
const week = `${course}&section=8`;
const resource = { title: "Lab notes", kind: "resource", url: "https://moodle.ucl.ac.uk/mod/resource/view.php?id=24" };

async function scan(t, pages, {
  stalled = new Set(), stalledParser, stalledBody = new Set(), flaky = new Set(), state, deep = false, targetFilename,
} = {}) {
  const fetched = [];
  let connect;
  let receive;
  let finish;
  const ignoredEvent = { addListener() {} };
  const native = {
    onMessage: { addListener(callback) { receive = callback; } },
    onDisconnect: ignoredEvent,
    postMessage(result) { finish(result); },
  };
  globalThis.chrome = {
    runtime: {
      onStartup: { addListener(callback) { connect = callback; } },
      onInstalled: ignoredEvent,
      connectNative: () => native,
      getContexts: async () => [{}],
      getURL: (path) => path,
      sendMessage: async ({ base, titles }) => {
        if (titles) return titles.map((title) => title.replaceAll("&amp;", "&"));
        return base === stalledParser ? new Promise(() => {}) : pages.get(base);
      },
    },
    action: { onClicked: ignoredEvent },
  };
  t.mock.method(globalThis, "fetch", async (input, { signal, method, body }) => {
    const url = String(input);
    if (new URL(url).pathname === "/lib/ajax/service.php") {
      assert.equal(method, "POST");
      assert.deepEqual(JSON.parse(body), [{ index: 0, methodname: "core_courseformat_get_state", args: { courseid: 17 } }]);
      fetched.push("course index");
      const response = new Response(JSON.stringify([{ error: false, data: state }]));
      Object.defineProperty(response, "url", { value: url });
      return response;
    }
    assert.ok(pages.has(url));
    fetched.push(url);
    if (flaky.delete(url)) throw new TypeError("Failed to fetch");
    if (stalled.has(url)) {
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    const html = state === undefined ? "Course" : 'M.cfg = {"sesskey":"sample"}';
    const response = new Response(html, { headers: { "Content-Type": "text/html" } });
    Object.defineProperty(response, "url", { value: url });
    if (stalledBody.delete(url)) {
      response.text = () => new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Body aborted", "AbortError")), { once: true });
      });
    }
    return response;
  });

  await import(`../chrome/worker.js?${encodeURIComponent(t.name)}`);
  connect();
  async function run(restart = false) {
    const reply = await new Promise((resolve) => {
      finish = resolve;
      receive({
        id: "sections", op: "materials",
        args: { course_id: 17, deep, target_filename: targetFilename, restart_scan: restart },
      });
    });
    if (reply.error) throw new Error(reply.error);
    return reply.result;
  }
  return { result: await run(), fetched, run };
}

test("course scans discover nested week tabs and fill missing section names", { timeout: 2000 }, async (t) => {
  const pages = new Map([
    [course, { sections: [project], materials: [{ ...resource, section: "" }] }],
    [project, { sections: [project, week], materials: [] }],
    [week, { sections: [project], materials: [{ ...resource, section: "Week 8" }] }],
  ]);
  const { result, fetched } = await scan(t, pages);
  assert.deepEqual(result, { materials: [{ ...resource, section: "Week 8" }], warnings: [] });
  assert.deepEqual(fetched, [course, project, week]);
});

test("a stalled page does not prevent the scan reaching later sections", { timeout: 2000 }, async (t) => {
  const stalled = new Set([`${course}&section=1`, `${course}&section=2`, `${course}&section=3`]);
  const pages = new Map([
    [course, { sections: [...stalled, week], materials: [] }],
    ...[...stalled].map((url) => [url, null]),
    [week, { sections: [], materials: [{ ...resource, section: "Week 8" }] }],
  ]);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", () => timeout(20));
  const stalledParser = [...stalled][0];
  stalled.delete(stalledParser);
  const { result } = await scan(t, pages, { stalled, stalledParser });
  assert.deepEqual(result.materials, [{ ...resource, section: "Week 8" }]);
  assert.deepEqual(result.warnings, ["Moodle did not load 3 linked pages. Results may be partial."]);
});

test("the Moodle index finds titled activities without opening each section", { timeout: 2000 }, async (t) => {
  const initialLink = { title: "File in the main course page", kind: "file", section: "",
    url: "https://moodle.ucl.ac.uk/pluginfile.php/3/course/section/4/notes.pdf" };
  const pages = new Map([[course, { sections: [week], materials: [initialLink] }]]);
  const data = { course: { id: 17 }, section: [{ id: 32, title: "Week 8" }], cm: [
    { uservisible: true, sectionid: 32, name: "Lab notes &amp; guide", url: resource.url },
    { uservisible: false, sectionid: 32, name: "Restricted file", url: resource.url + "1" },
    { uservisible: true, sectionid: 32, name: "Unrelated origin",
      url: "https://example.invalid/mod/resource/view.php?id=51" },
  ] };
  const { result, fetched } = await scan(t, pages, { state: JSON.stringify(data) });
  assert.deepEqual(result, {
    materials: [{ ...resource, title: "Lab notes & guide", section: "Week 8" }, initialLink], warnings: [],
  });
  assert.deepEqual(fetched, [course, "course index"]);
});

test("an unavailable Moodle index preserves section traversal", { timeout: 2000 }, async (t) => {
  const pages = new Map([
    [course, { sections: [week], materials: [] }],
    [week, { sections: [], materials: [resource] }],
  ]);
  const { result, fetched } = await scan(t, pages, { state: null });
  assert.deepEqual(result, { materials: [{ ...resource, section: "" }], warnings: [] });
  assert.deepEqual(fetched, [course, "course index", week]);
});

test("deep scans find indexed folder files before visiting section pages", { timeout: 2000 }, async (t) => {
  const folder = "https://moodle.ucl.ac.uk/mod/folder/view.php?id=72";
  const file = { title: "Folder notes", kind: "file",
    url: "https://moodle.ucl.ac.uk/pluginfile.php/5/mod_folder/content/0/notes.pdf" };
  const inline = { title: "Inline notes", kind: "file",
    url: "https://moodle.ucl.ac.uk/pluginfile.php/3/course/section/4/notes.pdf" };
  const pages = new Map([
    [course, { sections: [], materials: [] }],
    [folder, { sections: [], chapters: [], materials: [file] }],
    [week, { sections: [], materials: [inline] }],
  ]);
  const state = {
    course: { id: 17 },
    section: [{ id: 32, title: "Week 8", sectionurl: week }],
    cm: [{ uservisible: true, sectionid: 32, name: "Lab folder", url: folder }],
  };
  const { result, fetched } = await scan(t, pages, { state, deep: true });
  assert.deepEqual(fetched, [course, "course index", folder, week]);
  assert.deepEqual(result.materials[1], { ...file, activity: "Lab folder", section: "Week 8" });
  assert.ok(result.materials.some((item) => item.url === inline.url));
  assert.deepEqual(result.warnings, []);
});

test("an exact filename lookup can finish without waiting for unrelated pages", { timeout: 2000 }, async (t) => {
  const folder = "https://moodle.ucl.ac.uk/mod/folder/view.php?id=72";
  const other = "https://moodle.ucl.ac.uk/mod/page/view.php?id=81";
  const file = { title: "Lab guide", kind: "file", filename: "Lab Guide.pdf",
    url: "https://moodle.ucl.ac.uk/pluginfile.php/5/mod_folder/content/0/Lab%20Guide.pdf" };
  const pages = new Map([
    [course, { sections: [week], materials: [] }],
    [folder, { sections: [], chapters: [], materials: [file] }],
    [other, null],
  ]);
  const state = {
    course: { id: 17 },
    section: [{ id: 32, title: "Week 8", sectionurl: week }],
    cm: [
      { uservisible: true, sectionid: 32, name: "Unresponsive activity", url: other },
      { uservisible: true, sectionid: 32, name: "Lab folder", url: folder },
    ],
  };
  const { result, fetched } = await scan(t, pages, {
    state, deep: true, targetFilename: "lab guide.PDF", stalled: new Set([other]),
  });
  assert.deepEqual(fetched, [course, "course index", folder, other]);
  assert.ok(result.materials.some((item) => item.url === file.url));
  assert.deepEqual(result.warnings, ["Found the requested filename. Use deep=True to check every activity for other copies."]);
});

test("a deadline preserves completed section pages for the next scan", { timeout: 2000 }, async (t) => {
  const inline = { title: "Week 8 file", kind: "file", url: "https://moodle.ucl.ac.uk/pluginfile.php/3/course/section/4/notes.pdf" };
  const pages = new Map([
    [course, { sections: [project, week], materials: [] }],
    [project, { sections: [], materials: [resource] }],
    [week, { sections: [], materials: [inline] }],
  ]);
  const stalled = new Set([week]);
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, delay, ...args) => setTimer(fn, delay === 50_000 ? 80 : delay, ...args));
  const { result, fetched, run } = await scan(t, pages, { state: null, deep: true, stalled });
  assert.equal(result.scan_pending, true);
  assert.deepEqual(result.materials.map((item) => item.title), ["Lab notes"]);
  stalled.clear();
  const resumed = await run();
  assert.equal(resumed.scan_pending, undefined);
  assert.deepEqual(resumed.warnings, []);
  assert.deepEqual(resumed.materials.map((item) => item.title), ["Lab notes", "Week 8 file"]);
  assert.equal(fetched.filter((url) => url === project).length, 1);
  assert.equal(fetched.filter((url) => url === week).length, 2);
});

test("a transient page failure gets one retry and a refresh starts over", { timeout: 2000 }, async (t) => {
  const pages = new Map([
    [course, { sections: [project, week], materials: [] }],
    [project, { sections: [], materials: [resource] }],
    [week, { sections: [], materials: [] }],
  ]);
  const { result, fetched, run } = await scan(t, pages, { state: null, deep: true, flaky: new Set([week]) });
  assert.equal(result.scan_pending, true);
  assert.equal((await run()).scan_pending, undefined);
  assert.equal(fetched.filter((url) => url === project).length, 1);
  assert.equal(fetched.filter((url) => url === week).length, 2);
  await run(true);
  assert.equal(fetched.filter((url) => url === project).length, 2);
  assert.equal(fetched.filter((url) => url === week).length, 3);
});

test("a body that stalls after response headers gets the longer retry", { timeout: 2000 }, async (t) => {
  const pages = new Map([
    [course, { sections: [week], materials: [] }],
    [week, { sections: [], materials: [resource] }],
  ]);
  const timeouts = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (delay) => {
    timeouts.push(delay);
    return timeout(40);
  });
  const { result, run } = await scan(t, pages, { state: null, deep: true, stalledBody: new Set([week]) });
  assert.equal(result.scan_pending, true);
  assert.deepEqual(await run(), { materials: [{ ...resource, section: "" }], warnings: [] });
  assert.equal(timeouts.at(-1), 24_000);
});

test("nested section.php links reach files and reject another course", async (t) => {
  const section = "https://moodle.ucl.ac.uk/course/section.php?id=";
  const pages = new Map([
    [course, { sections: [section+111], materials: [] }],
    [section+111, { courseId: 17, sections: [section+222, section+333], materials: [] }],
    [section+222, { courseId: 17, sections: [section+111], materials: [resource] }],
    [section+333, { courseId: 18, sections: [], materials: [{...resource, url: resource.url+"9"}] }],
  ]);
  const { result } = await scan(t, pages, { deep: true });
  assert.deepEqual(result.materials, [{...resource, section: ""}]);
  assert.match(result.warnings[0], /verify/);
});
