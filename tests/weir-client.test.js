const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { WeirClient } = require("../src/weir-client");
const { parseRetryAfterSeconds } = require("../src/utils");

describe("WeirClient & parseRetryAfterSeconds", () => {
  it("throws if apiKey is missing", () => {
    assert.throws(() => new WeirClient({ apiKey: "" }), /WEIR_API_KEY is required/);
  });

  it("parses Retry-After integer seconds and HTTP-dates without misinterpreting ISO dates", () => {
    assert.equal(parseRetryAfterSeconds("12", 5, 60), 12);
    assert.equal(parseRetryAfterSeconds("120", 5, 60), 60);
    // ISO日付の先頭年(2026)を秒数と誤認しないこと
    const pastIso = "2020-01-01T00:00:00Z";
    assert.equal(parseRetryAfterSeconds(pastIso, 5, 60), 0);
  });

  it("paginates using meta.nextCursor and passes sinceId", async () => {
    const capturedBodies = [];
    let callCount = 0;
    const client = new WeirClient({
      apiKey: "weir_live_secret_token",
      fetchImpl: async (_url, init) => {
        callCount++;
        capturedBodies.push(JSON.parse(init.body));
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              data: [{ id: "200" }],
              meta: { nextCursor: "cursor_1" },
            }),
            { status: 200, headers: { "x-credits-charged": "2", "x-credits-remaining": "4998" } }
          );
        }
        return new Response(
          JSON.stringify({
            data: [{ id: "199" }],
            meta: {},
          }),
          { status: 200 }
        );
      },
    });

    const posts = await client.searchPosts({
      query: "#VRChat_world紹介",
      sinceId: "150",
      since: "2026-11-17T00:00:00.000Z",
      maxPages: 3,
    });

    assert.equal(posts.length, 2);
    assert.equal(capturedBodies[0].sinceId, "150");
    assert.equal(capturedBodies[0].since, undefined);
    assert.equal(capturedBodies[1].cursor, "cursor_1");
  });

  it("stops pagination when cursor repeats or default maxPages (1) is reached", async () => {
    let repeatCalls = 0;
    const repeatClient = new WeirClient({
      apiKey: "weir_live_secret",
      fetchImpl: async () => {
        repeatCalls++;
        return new Response(
          JSON.stringify({ data: [{ id: String(repeatCalls) }], meta: { nextCursor: "same" } }),
          { status: 200 }
        );
      },
    });

    const repeatPosts = await repeatClient.searchPosts({ query: "test", maxPages: 5 });
    assert.equal(repeatCalls, 2);
    assert.equal(repeatPosts.length, 2);

    let defaultMaxCalls = 0;
    const defaultClient = new WeirClient({
      apiKey: "weir_live_secret",
      fetchImpl: async () => {
        defaultMaxCalls++;
        return new Response(
          JSON.stringify({ data: [{ id: String(defaultMaxCalls) }], meta: { nextCursor: `c_${defaultMaxCalls}` } }),
          { status: 200 }
        );
      },
    });

    const defaultPosts = await defaultClient.searchPosts({ query: "test" });
    assert.equal(defaultMaxCalls, 1);
    assert.equal(defaultPosts.length, 1);

    let explicitMaxCalls = 0;
    const explicitBodies = [];
    const explicitClient = new WeirClient({
      apiKey: "weir_live_secret",
      fetchImpl: async (_url, init) => {
        explicitMaxCalls++;
        explicitBodies.push(JSON.parse(init.body));
        return new Response(
          JSON.stringify({ data: [{ id: String(explicitMaxCalls) }], meta: { nextCursor: `c_${explicitMaxCalls}` } }),
          { status: 200 }
        );
      },
    });

    const explicitPosts = await explicitClient.searchPosts({ query: "test", maxPages: 2 });
    assert.equal(explicitMaxCalls, 2);
    assert.equal(explicitPosts.length, 2);
    assert.equal(explicitBodies[1].cursor, "c_1");
  });

  it("logs truncation warning only when pageItems reaches effectiveLimit and handles empty/invalid bounds", async () => {
    const warnMock = mock.method(console, "warn", () => {});
    try {
      // 1. limit=2 で 2件 + nextCursor あり -> 警告が出る
      const fullClient = new WeirClient({
        apiKey: "weir_live_secret",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ data: [{ id: "1" }, { id: "2" }], meta: { nextCursor: "c_next" } }),
            { status: 200 }
          ),
      });
      await fullClient.searchPosts({ query: "test", limit: 2 });
      assert.equal(warnMock.mock.callCount(), 1);
      assert.match(warnMock.mock.calls[0].arguments[0], /reached maxPages \(1\)/);

      // 2. limit=50 (デフォルト) で 1件 + nextCursor あり -> 警告は出ない
      warnMock.mock.resetCalls();
      const partialClient = new WeirClient({
        apiKey: "weir_live_secret",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ data: [{ id: "1" }], meta: { nextCursor: "c_next" } }),
            { status: 200 }
          ),
      });
      await partialClient.searchPosts({ query: "test" });
      assert.equal(warnMock.mock.callCount(), 0);

      // 3. maxPages=2 でも 1ページ目が空なら 1回で終了し警告も出ない
      let emptyCalls = 0;
      const emptyClient = new WeirClient({
        apiKey: "weir_live_secret",
        fetchImpl: async () => {
          emptyCalls++;
          return new Response(
            JSON.stringify({ data: [], meta: { nextCursor: "c_next" } }),
            { status: 200 }
          );
        },
      });
      const emptyPosts = await emptyClient.searchPosts({ query: "test", maxPages: 2 });
      assert.equal(emptyCalls, 1);
      assert.equal(emptyPosts.length, 0);
      assert.equal(warnMock.mock.callCount(), 0);

      // 4. maxPages や limit に不正値が渡された場合はデフォルト値 (1 / 50) にフォールバックする
      const invalidPayloads = [];
      const fallbackClient = new WeirClient({
        apiKey: "weir_live_secret",
        fetchImpl: async (_url, init) => {
          invalidPayloads.push(JSON.parse(init.body));
          return new Response(
            JSON.stringify({ data: [{ id: "1" }], meta: { nextCursor: "c_next" } }),
            { status: 200 }
          );
        },
      });
      await fallbackClient.searchPosts({ query: "test", limit: Number.NaN, maxPages: 0 });
      await fallbackClient.searchPosts({ query: "test", limit: 0, maxPages: Number.NaN });
      assert.equal(invalidPayloads.length, 2);
      assert.equal(invalidPayloads[0].limit, 50);
      assert.equal(invalidPayloads[1].limit, 50);
      assert.equal(warnMock.mock.callCount(), 0);
    } finally {
      warnMock.mock.restore();
    }
  });

  it("retries on 429 and network/parse errors", async () => {
    let attempts = 0;
    const slept = [];
    const client = new WeirClient({
      apiKey: "weir_live_secret",
      sleepFn: async (ms) => slept.push(ms),
      fetchImpl: async () => {
        attempts++;
        if (attempts === 1) {
          return new Response("rate limited", { status: 429, headers: { "Retry-After": "3" } });
        }
        if (attempts === 2) {
          return new Response("not json", { status: 200 });
        }
        return new Response(JSON.stringify({ data: [{ id: "10" }], meta: {} }), { status: 200 });
      },
    });

    const posts = await client.searchPosts({ query: "test" });
    assert.equal(posts.length, 1);
    assert.equal(attempts, 3);
    assert.deepEqual(slept, [3000, 4000]);
  });

  it("does not leak apiKey in thrown errors", async () => {
    const secret = "weir_live_super_secret_12345";
    const client = new WeirClient({
      apiKey: secret,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { code: "unauthorized" } }), { status: 401 }),
    });

    await assert.rejects(
      () => client.searchPosts({ query: "test" }),
      (err) => {
        assert.match(err.message, /HTTP 401/);
        assert.equal(err.message.includes(secret), false);
        return true;
      }
    );
  });
});
