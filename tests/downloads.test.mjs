import assert from 'node:assert/strict';
import test from 'node:test';

const origin = 'https://moodle.ucl.ac.uk';
const activity = `${origin}/mod/resource/view.php?id=42`;
const file = `${origin}/pluginfile.php/123/mod_resource/content/1/Guide.pdf`;
const storageHost = 'https://ucl-eu-west-2-moodle-sitedata.s3.eu-west-2.amazonaws.com';
const signedQuery = `X-Amz-Signature=${'a'.repeat(64)}`;
const storage = `${storageHost}/object-key?${signedQuery}`;
let connect;
let receive;
let replies;

const native = {
  onMessage: { addListener(callback) { receive = callback; } },
  onDisconnect: { addListener() {} },
  postMessage(message) { replies.push(message); },
};

globalThis.chrome = {
  runtime: {
    onStartup: { addListener(callback) { connect = callback; } },
    onInstalled: { addListener() {} },
    connectNative() { return native; },
    getContexts: async () => [{}],
    getURL: (path) => path,
    sendMessage: async () => ({ materials: [{ kind: 'file', url: file }, { kind: 'file', url: file }] }),
  },
  action: { onClicked: { addListener() {} } },
};

await import('../chrome/worker.js');
connect();

function response(url, body, headers = {}) {
  const result = new Response(body, { headers });
  Object.defineProperty(result, 'url', { value: url });
  return result;
}

async function download(url, fetch) {
  globalThis.fetch = fetch;
  replies = [];
  receive({ id: 'test', op: 'download', args: { url } });
  for (let tries = 0; tries < 50; tries++) {
    if (replies.some((reply) => reply.done || reply.error)) return replies;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail('The worker did not complete the download');
}

function checkFile(replies) {
  assert.equal(replies[0].file?.name, 'Guide.pdf');
  assert.equal(Buffer.from(replies[1].chunk, 'base64').toString(), '%PDF');
  assert.equal(replies[2].done, true);
}

test('activity download accepts Moodle’s signed S3 response', async () => {
  checkFile(await download(activity, async (url) => {
    assert.equal(String(url), `${activity}&redirect=1`);
    return response(storage, '%PDF', { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="Guide.pdf"' });
  }));
});

test('retries the unmodified URLs when the forced requests fail', async () => {
  const requests = [];
  checkFile(await download(activity, async (url) => {
    const href = String(url);
    requests.push(href);
    if (url.searchParams.has('redirect') || url.searchParams.has('forcedownload')) {
      throw new TypeError('Failed to fetch');
    }
    if (href === activity) return response(href, '<a>Guide</a>', { 'content-type': 'text/html' });
    return response(storage, '%PDF', { 'content-type': 'application/pdf' });
  }));
  assert.deepEqual(requests, [`${activity}&redirect=1`, activity, `${file}?forcedownload=1`, file]);
});

test('rejects signed links supplied directly and redirects to other buckets', async () => {
  const direct = await download(storage, async () => assert.fail('A signed URL must never be used as an MCP input'));
  assert.match(direct[0].error, /Choose a Moodle file URL/);
  const foreign = `https://unrelated-bucket.s3.eu-west-2.amazonaws.com/object?${signedQuery}`;
  const redirected = await download(activity, async () => response(foreign, '%PDF'));
  assert.match(redirected[0].error, /redirected .+ different site/);
});

test('retains Chrome error codes without echoing query parameters', async () => {
  const result = await download(file, async () => {
    throw new TypeError(`net::ERR_CONNECTION_RESET ${storage}`);
  });
  assert.match(result[0].error, /ERR_CONNECTION_RESET/);
  assert.match(result[0].error, /forcedownload=1/);
  assert.doesNotMatch(result[0].error, /X-Amz-Signature=/);
});

test('matching strong entity tag stops the transfer before sending file data', async () => {
  globalThis.fetch = async () => response(file, '%PDF', {etag: '"abc"'});
  replies = [];
  receive({ id: 'reuse', op: 'download', args: { url: file, etag: '"abc"' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(replies, [{id: 'reuse', done: true, unchanged: true}]);
});

test('course list scopes cached data without returning the Moodle key', async () => {
  let key = 'exampleSessionA';
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('/my/courses.php')) {
      return response(url, `<script>M.cfg = {"userid":42,"sesskey":"${key}"};</script>`, {'content-type':'text/html'});
    }
    return response(url, JSON.stringify([{data:{courses:[{id:17,shortname:'CODE',fullname:'Example'}]}}]));
  };
  async function courses() {
    replies = [];
    receive({id:'courses', op:'courses', args:{}});
    for (let i=0; i<100 && !replies.length; i++) await new Promise(resolve => setTimeout(resolve, 1));
    assert.ok(replies[0]?.result);
    return replies[0].result;
  }
  const first = await courses();
  assert.ok(first.account);
  assert.equal(first.courses[0].code, 'CODE');
  assert.ok(!JSON.stringify(first).includes(key));
  key = 'exampleSessionB';
  const second = await courses();
  assert.equal(first.account, second.account);
  assert.notEqual(first.session, second.session);
});
