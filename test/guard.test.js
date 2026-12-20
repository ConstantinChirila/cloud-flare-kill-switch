import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import guard, { cost } from "../src/index.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const env = {
  CF_ACCOUNT_ID: "acc",
  CF_API_TOKEN: "t",
  BUDGET_USD: "100",
  DRY_RUN: "false",
  ALERT_WEBHOOK: "https://hook.test/",
};

const usage = (rowsWritten) => ({
  data: {
    viewer: {
      accounts: [
        {
          d1: [{ sum: { rowsRead: 0, rowsWritten } }],
          d1Size: [{ max: { databaseSizeBytes: 0 } }],
          r2: [{ sum: { requests: 5 }, dimensions: { actionType: "PutObject" } }],
          r2Size: [{ max: { payloadSize: 1, metadataSize: 1 } }],
        },
      ],
    },
  },
});

const versions = {
  shop: {
    id: "v-shop",
    bindings: [
      { type: "d1", name: "DB" },
      { type: "secret_text", name: "KEY" },
      { type: "durable_object_namespace", name: "ROOM", class_name: "Room" },
      { type: "durable_object_namespace", name: "OTHER", class_name: "Elsewhere", script_name: "other" },
    ],
    exports: { Room: { type: "durable-object", storage: "sqlite" }, default: { type: "worker" } },
  },
  files: { id: "v-files", bindings: [{ type: "r2_bucket", name: "B" }] },
  plain: { id: "v-plain", bindings: [{ type: "kv_namespace", name: "KV" }] },
};

// A fake Cloudflare account. Records everything that would change it, and every alert.
function fakeCloudflare(graphql, broken) {
  const writes = [];
  const alerts = [];
  globalThis.fetch = async (url, init) => {
    const { pathname, search, hostname } = new URL(url);
    const body = init.body && JSON.parse(init.body);
    if (hostname === "hook.test") {
      alerts.push(body.text);
      return new Response("ok");
    }
    const path = pathname.replace("/client/v4", "");
    if (path === "/graphql") return Response.json(graphql);
    if (broken && path.includes(broken)) return Response.json({ errors: [{ message: "nope" }] }, { status: 403 });
    if (init.method !== "GET") {
      writes.push({ method: init.method, path: path + search, body });
      return Response.json({ success: true, result: {} });
    }
    const result = (value) => Response.json({ success: true, errors: [], result: value });
    if (path === "/accounts/acc/workers/workers") {
      return result(
        Object.keys(versions).map((name) => ({ id: `id-${name}`, name, subdomain: { enabled: true, previews_enabled: name === "shop" } })),
      );
    }
    const deployment = path.match(/scripts\/(\w+)\/deployments$/);
    if (deployment) {
      return result({ deployments: [{ versions: [{ percentage: 100, version_id: versions[deployment[1]].id }] }] });
    }
    const version = path.match(/versions\/v-(\w+)$/);
    if (version) return result(versions[version[1]]);
    if (path.endsWith("/r2/buckets")) {
      return result({ buckets: init.headers["cf-r2-jurisdiction"] === "default" ? [{ name: "photos" }] : [] });
    }
    if (path.endsWith("/domains/managed")) return result({ domain: "pub.r2.dev", enabled: true });
    if (path.endsWith("/domains/custom")) {
      return result({ domains: [{ domain: "cdn.example.com", enabled: true }, { domain: "off.example.com", enabled: false }] });
    }
    throw new Error(`Unexpected call: ${path}`);
  };
  return { writes, alerts };
}

const OVER = usage(200e6); // 150M rows over the included 50M = $150

test("prices usage above the included amounts", () => {
  const free = { d1RowsRead: 25e9, d1RowsWritten: 50e6, d1Storage: 5e9, r2ClassA: 1e6, r2ClassB: 10e6, r2Storage: 10e9 };
  assert.equal(cost(free).total, 0);
  const over = cost({ d1RowsRead: 35e9, d1RowsWritten: 60e6, d1Storage: 7e9, r2ClassA: 3e6, r2ClassB: 20e6, r2Storage: 1010e9 });
  assert.ok(Math.abs(over.total - (10 + 10 + 1.5 + 9 + 3.6 + 18.5)) < 1e-9);
});

test("changes nothing under budget", async () => {
  const { writes, alerts } = fakeCloudflare(usage(60e6));
  await guard.scheduled(null, env);
  assert.deepEqual([writes, alerts], [[], []]);
});

test("over budget, pauses only what uses D1 or R2 and says how to restore it", async () => {
  const { writes, alerts } = fakeCloudflare(OVER);
  await guard.scheduled(null, env);
  assert.deepEqual(
    writes.map((w) => `${w.method} ${w.path}`),
    [
      "POST /accounts/acc/workers/workers/id-shop/versions?deploy=true",
      "PATCH /accounts/acc/workers/workers/id-shop",
      "POST /accounts/acc/workers/workers/id-files/versions?deploy=true",
      "PUT /accounts/acc/r2/buckets/photos/domains/managed",
      "PUT /accounts/acc/r2/buckets/photos/domains/custom/cdn.example.com",
    ],
  );
  const stub = writes[0].body;
  assert.deepEqual(stub.bindings, [{ type: "inherit", name: "KEY", version_id: "v-shop" }]);
  assert.deepEqual(Object.keys(stub.exports), ["Room"]);
  const code = atob(stub.modules[0].content_base64);
  assert.match(code, /export class Room /);
  assert.doesNotMatch(code, /Elsewhere/);
  assert.deepEqual(writes[1].body, { subdomain: { enabled: true, previews_enabled: false } });
  assert.match(alerts[0], /npx wrangler rollback v-shop --name shop/);
});

test("dry run reports and changes nothing, and is the default", async () => {
  for (const DRY_RUN of ["true", undefined]) {
    const { writes, alerts } = fakeCloudflare(OVER);
    await guard.scheduled(null, { ...env, DRY_RUN });
    assert.deepEqual(writes, []);
    assert.match(alerts[0], /DRY RUN, would pause: Worker shop/);
  }
});

test("one failure is reported and does not save the others from being paused", async () => {
  const { writes, alerts } = fakeCloudflare(OVER, "id-shop");
  await guard.scheduled(null, env);
  assert.ok(writes.some((w) => w.path.includes("id-files")));
  assert.match(alerts[0], /FAILED, check this by hand: Worker shop/);
});

test("raises the alarm when it cannot read usage or the budget", async () => {
  const noAccount = { data: { viewer: { accounts: [] } } };
  const cases = [
    [{ data: null, errors: [{ message: "bad token" }] }, env],
    [noAccount, env],
    [OVER, { ...env, BUDGET_USD: "" }],
    [OVER, { ...env, BUDGET_USD: "$100" }],
  ];
  for (const [graphql, settings] of cases) {
    const { writes, alerts } = fakeCloudflare(graphql);
    await assert.rejects(guard.scheduled(null, settings));
    assert.deepEqual(writes, []);
    assert.match(alerts[0], /NOT protecting you/);
  }
});
