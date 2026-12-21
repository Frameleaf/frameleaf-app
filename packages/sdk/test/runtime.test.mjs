import assert from "node:assert/strict";
import test from "node:test";
import {
  createFrameleafClient,
  createFrameleafTransport,
  defaults,
  encodeQuery,
  fetchBlob,
  fetchJson,
  fetchText,
  formRequest,
  HttpError,
  isHttpError,
  joinUrl,
  jsonRequest,
  mergeHeaders,
  multipartRequest,
  unwrap,
} from "../build/index.js";

test("joinUrl normalizes slashes and preserves absolute URLs", () => {
  assert.equal(joinUrl("/api", "/assets/1"), "/api/assets/1");
  assert.equal(joinUrl("https://photos.test/api/", "/assets/1"), "https://photos.test/api/assets/1");
  assert.equal(joinUrl("https://photos.test/api///", "assets/1"), "https://photos.test/api/assets/1");
  assert.equal(joinUrl("/api", "https://cdn.test/blob"), "https://cdn.test/blob");
  assert.equal(joinUrl("/api", "?q=1"), "/api?q=1");
});

test("mergeHeaders merges case-insensitively without mutating sources", () => {
  const base = { "Content-Type": "application/json", "X-One": "1" };
  const merged = mergeHeaders(
    base,
    [["content-type", "application/octet-stream"]],
    new Headers({ "x-two": "2" }),
    { "x-optional": undefined, "x-null": null, "x-num": 42 },
  );
  assert.deepEqual(merged, {
    "X-One": "1",
    "content-type": "application/octet-stream",
    "x-two": "2",
    "x-num": "42",
  });
  assert.deepEqual(base, { "Content-Type": "application/json", "X-One": "1" });
});

test("encodeQuery serializes scalars, arrays, dates, and omits undefined/null", () => {
  assert.equal(encodeQuery({ a: undefined, b: null }), "");
  assert.equal(
    encodeQuery({
      tag: ["a", "b & c"],
      page: 2,
      flag: true,
      skip: undefined,
      since: new Date("2026-01-01T00:00:00.000Z"),
    }),
    "?tag=a&tag=b%20%26%20c&page=2&flag=true&since=2026-01-01T00%3A00%3A00.000Z",
  );
});

test("request builders encode json, multipart, and urlencoded bodies", async () => {
  const json = jsonRequest({ method: "POST", body: { ok: true } });
  assert.equal(json.body, '{"ok":true}');
  assert.equal(json.headers["Content-Type"], "application/json");

  const file = new File([new Uint8Array([1, 2, 3])], "a.bin", { type: "application/octet-stream" });
  const multi = multipartRequest({
    method: "POST",
    body: { file, tags: ["one", "two"], meta: { nested: 1 }, omitted: undefined },
  });
  assert.ok(multi.body instanceof FormData);
  assert.equal(multi.body.get("file").name, "a.bin");
  assert.deepEqual(multi.body.getAll("tags"), ["one", "two"]);
  assert.equal(multi.body.get("meta"), '{"nested":1}');
  assert.equal(multi.body.get("omitted"), null);

  const form = formRequest({ method: "POST", body: { token: "abc", list: ["1", "2"] } });
  assert.equal(form.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(form.body, "token=abc&list=1&list=2");
});

test("fetchJson, fetchText, fetchBlob, and unwrap handle 204, JSON, Blob, and HttpError", async () => {
  const emptyRes = await unwrap(
    fetchJson("/empty", {
      fetch: async () => new Response(null, { status: 204 }),
    }),
  );
  assert.equal(emptyRes, "");

  const textRes = await fetchText("/hello", {
    fetch: async () => new Response("ok", { status: 200 }),
  });
  assert.equal(textRes.data, "ok");

  const blobRes = await unwrap(
    fetchBlob("/bin", {
      fetch: async () => new Response(new Uint8Array([9, 8, 7]), { status: 200 }),
    }),
  );
  assert.deepEqual(new Uint8Array(await blobRes.arrayBuffer()), new Uint8Array([9, 8, 7]));

  await assert.rejects(
    unwrap(
      fetchJson("/fail", {
        fetch: async () =>
          new Response(JSON.stringify({ message: "bad", statusCode: 400 }), {
            status: 400,
            statusText: "Bad Request",
            headers: { "content-type": "application/json" },
          }),
      }),
    ),
    (error) => {
      assert.ok(error instanceof HttpError);
      assert.equal(isHttpError(error), true);
      assert.equal(error.status, 400);
      assert.equal(error.statusText, "Bad Request");
      assert.deepEqual(error.data, { message: "bad", statusCode: 400 });
      return true;
    },
  );
});

test("createFrameleafTransport and createFrameleafClient stay isolated from global defaults", async () => {
  const prevBaseUrl = defaults.baseUrl;
  const transport = createFrameleafTransport({
    baseUrl: "https://isolated.test/api",
    headers: { "X-Client": "transport" },
    fetch: async (url, init) => {
      assert.equal(url, "https://isolated.test/api/ping");
      assert.equal(new Headers(init.headers).get("x-client"), "transport");
      return new Response(JSON.stringify({ pong: true }), {
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.deepEqual(await transport.unwrap(transport.fetchJson("/ping")), { pong: true });
  assert.equal(defaults.baseUrl, prevBaseUrl);

  const client = createFrameleafClient({
    baseUrl: "https://client.test/api",
    apiKey: "secret-key",
    fetch: async (url, init) => {
      assert.equal(url, "https://client.test/api/server/ping");
      const headers = new Headers(init.headers);
      assert.equal(headers.get("x-api-key"), "secret-key");
      return new Response(JSON.stringify({ res: "pong" }), {
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.deepEqual(await client.pingServer(), { res: "pong" });
  assert.equal(defaults.baseUrl, prevBaseUrl);
  assert.equal(defaults.headers["x-api-key"], undefined);

  // Verify an isolated client without an apiKey never inherits a globally configured x-api-key.
  const prevHeaders = { ...defaults.headers };
  try {
    defaults.baseUrl = "https://global.test/api";
    defaults.headers["x-api-key"] = "global-secret";
    const unauthenticatedClient = createFrameleafClient({
      baseUrl: "https://other.test/api",
      fetch: async (url, init) => {
        assert.equal(url, "https://other.test/api/server/ping");
        const headers = new Headers(init.headers);
        assert.equal(headers.get("x-api-key"), null);
        return new Response(JSON.stringify({ res: "pong" }), {
          headers: { "content-type": "application/json" },
        });
      },
    });
    assert.deepEqual(await unauthenticatedClient.pingServer(), { res: "pong" });
  } finally {
    defaults.baseUrl = prevBaseUrl;
    defaults.headers = prevHeaders;
  }
});

test("createFrameleafClient keeps client-level request options such as redirect", async () => {
  let seen;
  const client = createFrameleafClient({
    baseUrl: "https://client.test/api",
    apiKey: "secret-key",
    redirect: "error",
    cache: "no-store",
    fetch: async (_url, init) => {
      seen = init;
      return new Response(JSON.stringify({ res: "pong" }), {
        headers: { "content-type": "application/json" },
      });
    },
  });
  await client.pingServer();
  assert.equal(seen.redirect, "error");
  assert.equal(seen.cache, "no-store");
});
