import assert from "node:assert/strict";
import test from "node:test";

const course = "https://moodle.ucl.ac.uk/course/view.php?id=17";
const project = `${course}&section=4`;
const week = `${course}&section=8`;
const resource = { title: "Lab notes", kind: "resource", url: "https://moodle.ucl.ac.uk/mod/resource/view.php?id=24" };

async function scan(t, pages, stalled = new Set(), stalledParser) {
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
      sendMessage: async ({ base }) => base === stalledParser ? new Promise(() => {}) : pages.get(base),
    },
    action: { onClicked: ignoredEvent },
  };
  t.mock.method(globalThis, "fetch", async (input, { signal }) => {
    const url = String(input);
    assert.ok(pages.has(url));
    fetched.push(url);
    if (stalled.has(url)) {
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    const response = new Response("Course", { headers: { "Content-Type": "text/html" } });
    Object.defineProperty(response, "url", { value: url });
    return response;
  });

  await import(`../chrome/worker.js?${encodeURIComponent(t.name)}`);
  connect();
  const reply = await new Promise((resolve) => {
    finish = resolve;
    receive({ id: "sections", op: "materials", args: { course_id: 17, deep: false } });
  });
  return { result: reply.result, fetched };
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
  const { result } = await scan(t, pages, stalled, stalledParser);
  assert.deepEqual(result.materials, [{ ...resource, section: "Week 8" }]);
  assert.deepEqual(result.warnings, ["Moodle did not load 3 linked pages. Results may be partial."]);
});
