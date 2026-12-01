import assert from "node:assert/strict";
import test from "node:test";

test("course scans discover nested week tabs and fill missing section names", { timeout: 2000 }, async (t) => {
  const course = "https://moodle.ucl.ac.uk/course/view.php?id=17";
  const project = `${course}&section=4`;
  const week = `${course}&section=8`;
  const resource = { title: "Lab notes", kind: "resource", url: "https://moodle.ucl.ac.uk/mod/resource/view.php?id=24" };
  const pages = new Map([
    [course, { sections: [project], materials: [{ ...resource, section: "" }] }],
    [project, { sections: [project, week], materials: [] }],
    [week, { sections: [project], materials: [{ ...resource, section: "Week 8" }] }],
  ]);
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
      sendMessage: async ({ base }) => pages.get(base),
    },
    action: { onClicked: ignoredEvent },
  };
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = String(input);
    assert.ok(pages.has(url));
    fetched.push(url);
    const response = new Response("Course", { headers: { "Content-Type": "text/html" } });
    Object.defineProperty(response, "url", { value: url });
    return response;
  });

  await import("../chrome/worker.js");
  connect();
  const reply = await new Promise((resolve) => {
    finish = resolve;
    receive({ id: "sections", op: "materials", args: { course_id: 17, deep: false } });
  });

  assert.deepEqual(reply.result, { materials: [{ ...resource, section: "Week 8" }], warnings: [] });
  assert.deepEqual(fetched, [course, project, week]);
});
