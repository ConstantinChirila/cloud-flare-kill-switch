// Spending guard for D1 and R2, which Cloudflare's own spending limits do not cover.
// Every few minutes: estimate the last 30 days of cost, and pause whatever uses D1 or R2 if it is over budget.

const API = "https://api.cloudflare.com/client/v4";
const DAY = 864e5;

// USD. https://developers.cloudflare.com/d1/platform/pricing/ and https://developers.cloudflare.com/r2/pricing/
// shortcut: R2 Infrequent Access is priced as Standard, add its higher rates if you use that storage class.
const PRICES = {
  d1RowsRead: { included: 25e9, per: 1e6, usd: 0.001 },
  d1RowsWritten: { included: 50e6, per: 1e6, usd: 1 },
  d1Storage: { included: 5e9, per: 1e9, usd: 0.75 },
  r2ClassA: { included: 1e6, per: 1e6, usd: 4.5 },
  r2ClassB: { included: 10e6, per: 1e6, usd: 0.36 },
  r2Storage: { included: 10e9, per: 1e9, usd: 0.0185 },
};
const R2_FREE = /^(DeleteObjects?|DeleteBucket|AbortMultipartUpload)$/;
const R2_CLASS_B =
  /^(HeadBucket|HeadObject|GetObject|UsageSummary|GetBucketEncryption|GetBucketLocation|GetBucketCors|GetBucketLifecycleConfiguration)$/;

const USAGE_QUERY = `query ($account: string!, $day: Date, $time: Time, $recentDay: Date, $recentTime: Time) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      d1: d1AnalyticsAdaptiveGroups(limit: 10000, filter: { date_geq: $day }) { sum { rowsRead rowsWritten } }
      d1Size: d1StorageAdaptiveGroups(limit: 10000, filter: { date_geq: $recentDay }) {
        max { databaseSizeBytes } dimensions { databaseId }
      }
      r2: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $time }) {
        sum { requests } dimensions { actionType }
      }
      r2Size: r2StorageAdaptiveGroups(limit: 10000, filter: { datetime_geq: $recentTime }) {
        max { payloadSize metadataSize } dimensions { bucketName }
      }
    }
  }
}`;

async function cf(env, path, { method = "GET", body, headers } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json", ...headers },
    body: body && JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  // GraphQL reports failures with HTTP 200 and an errors array.
  if (!res.ok || json.errors?.length) {
    throw new Error(`${method} ${path}: HTTP ${res.status} ${JSON.stringify(json.errors ?? "")}`);
  }
  return json;
}

const total = (rows, value) => rows.reduce((sum, row) => sum + value(row), 0);

export function cost(usage) {
  const lines = Object.entries(PRICES).map(([name, p]) => [
    name,
    (Math.max(0, usage[name] - p.included) / p.per) * p.usd,
  ]);
  return { ...Object.fromEntries(lines), total: total(lines, ([, usd]) => usd) };
}

async function estimate(env) {
  // A rolling 30 days needs no billing date, and never resets in the middle of a billing period.
  const since = new Date(Date.now() - 30 * DAY).toISOString();
  const recent = new Date(Date.now() - 2 * DAY).toISOString();
  const { data } = await cf(env, "/graphql", {
    method: "POST",
    body: {
      query: USAGE_QUERY,
      variables: {
        account: env.CF_ACCOUNT_ID,
        day: since.slice(0, 10),
        time: since,
        recentDay: recent.slice(0, 10),
        recentTime: recent,
      },
    },
  });
  const account = data?.viewer?.accounts?.[0];
  if (!account) throw new Error("No usage data: check CF_ACCOUNT_ID and the token's Account Analytics permission");

  const r2Ops = (wanted) =>
    total(account.r2.filter((row) => wanted(row.dimensions.actionType)), (row) => row.sum.requests);
  return cost({
    d1RowsRead: total(account.d1, (row) => row.sum.rowsRead),
    d1RowsWritten: total(account.d1, (row) => row.sum.rowsWritten),
    d1Storage: total(account.d1Size, (row) => row.max.databaseSizeBytes),
    // Unknown operations count as class A, the expensive one.
    r2ClassA: r2Ops((type) => !R2_FREE.test(type) && !R2_CLASS_B.test(type)),
    r2ClassB: r2Ops((type) => R2_CLASS_B.test(type)),
    r2Storage: total(account.r2Size, (row) => row.max.payloadSize + row.max.metadataSize),
  });
}

// The stub keeps queued messages and Durable Object alarms waiting instead of failing them.
export const stubCode = (classes) => `import { DurableObject } from "cloudflare:workers";
const paused = () => new Response("Paused by the spending guard.", { status: 503, headers: { "Retry-After": "3600" } });
export default {
  fetch: paused,
  scheduled() {},
  queue(batch) { batch.retryAll({ delaySeconds: 86400 }); },
};
class Paused extends DurableObject {
  fetch() { return paused(); }
  alarm() { return this.ctx.storage.setAlarm(Date.now() + 36e5); }
}
${classes.map((name) => `export class ${name} extends Paused {}`).join("\n")}
`;

async function pauseWorker(env, worker, dryRun) {
  const account = `/accounts/${env.CF_ACCOUNT_ID}/workers`;
  const { result } = await cf(env, `${account}/scripts/${worker.name}/deployments`);
  const live = result.deployments[0]?.versions ?? [];
  const versions = [];
  for (const { version_id } of live) {
    versions.push((await cf(env, `${account}/workers/${worker.id}/versions/${version_id}`)).result);
  }
  // Already paused Workers stop here too: the stub has no D1 or R2 binding.
  if (!versions.some((v) => v.bindings?.some((b) => b.type === "d1" || b.type === "r2_bucket"))) return;

  const main = live.reduce((a, b) => (b.percentage > a.percentage ? b : a)).version_id;
  const { bindings = [], exports = {} } = versions.find((v) => v.id === main);
  const restore = `npx wrangler rollback ${main} --name ${worker.name}`;
  if (dryRun) return `Worker ${worker.name}`;

  const durable = Object.entries(exports).filter(([, e]) => e.type === "durable-object");
  const ownClasses = bindings
    .filter((b) => b.type === "durable_object_namespace" && (!b.script_name || b.script_name === worker.name))
    .map((b) => b.class_name);
  const classes = [...new Set([...durable.map(([name]) => name), ...ownClasses])];
  await cf(env, `${account}/workers/${worker.id}/versions?deploy=true`, {
    method: "POST",
    body: {
      annotations: { "workers/message": `Paused by the spending guard. Restore: ${restore}` },
      compatibility_date: "2026-12-01",
      main_module: "index.js",
      modules: [
        { name: "index.js", content_type: "application/javascript+module", content_base64: btoa(stubCode(classes)) },
      ],
      // Without these, the next `wrangler deploy` after a pause would lose the Worker's secrets.
      bindings: bindings
        .filter((b) => b.type === "secret_text" || b.type === "secret_key")
        .map((b) => ({ type: "inherit", name: b.name, version_id: main })),
      ...(durable.length && { exports: Object.fromEntries(durable) }),
    },
  });
  const done = `Worker ${worker.name} (restore: ${restore})`;
  // Preview URLs keep serving old versions, which still have their D1 and R2 bindings.
  if (worker.subdomain?.previews_enabled) {
    try {
      await cf(env, `${account}/workers/${worker.id}`, {
        method: "PATCH",
        body: { subdomain: { enabled: worker.subdomain.enabled, previews_enabled: false } },
      });
    } catch (error) {
      return `${done}, but its preview URLs are STILL ON, turn them off by hand: ${error.message}`;
    }
  }
  return done;
}

async function closeBucket(env, bucket, headers, dryRun) {
  const path = `/accounts/${env.CF_ACCOUNT_ID}/r2/buckets/${bucket}/domains`;
  const managed = (await cf(env, `${path}/managed`, { headers })).result;
  const custom = (await cf(env, `${path}/custom`, { headers })).result.domains;
  const open = [
    ...(managed.enabled ? [[managed.domain, `${path}/managed`]] : []),
    ...custom.filter((d) => d.enabled).map((d) => [d.domain, `${path}/custom/${d.domain}`]),
  ];
  for (const [, url] of open) {
    if (!dryRun) await cf(env, url, { method: "PUT", headers, body: { enabled: false } });
  }
  if (open.length) return `Public access to bucket ${bucket} (${open.map(([domain]) => domain).join(", ")})`;
}

async function pauseAll(env, dryRun) {
  const paused = [];
  const failed = [];
  // One failure must not stop the rest from being paused.
  const attempt = async (label, action) => {
    try {
      const done = await action();
      if (done) paused.push(done);
    } catch (error) {
      failed.push(`${label}: ${error.message}`);
    }
  };

  // shortcut: Workers Free allows 50 API calls per run, about 15 Workers and buckets together. Workers Paid allows 10,000.
  // Oldest deployment first, so Workers paused in this run go to the back of the queue for the next one.
  await attempt("List Workers", async () => {
    for (let page = 1, pages = 1; page <= pages; page++) {
      const list = await cf(
        env,
        `/accounts/${env.CF_ACCOUNT_ID}/workers/workers?per_page=100&order_by=deployed_on&order=asc&page=${page}`,
      );
      pages = list.result_info?.total_pages ?? 1;
      for (const worker of list.result) await attempt(`Worker ${worker.name}`, () => pauseWorker(env, worker, dryRun));
    }
  });
  for (const jurisdiction of ["default", "eu", "us"]) {
    const headers = { "cf-r2-jurisdiction": jurisdiction };
    await attempt(`List ${jurisdiction} R2 buckets`, async () => {
      // shortcut: first 1,000 buckets per jurisdiction, follow result_info.cursor if you ever have more.
      const { result } = await cf(env, `/accounts/${env.CF_ACCOUNT_ID}/r2/buckets?per_page=1000`, { headers });
      for (const { name } of result.buckets) {
        await attempt(`Bucket ${name}`, () => closeBucket(env, name, headers, dryRun));
      }
    });
  }
  return { paused, failed };
}

async function alert(env, message) {
  console.warn(message);
  if (!env.ALERT_WEBHOOK) return;
  try {
    // Slack reads "text", Discord reads "content" (2,000 characters at most).
    const body = JSON.stringify({ text: message, content: message.slice(0, 1900) });
    const res = await fetch(env.ALERT_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    if (!res.ok) console.error(`Alert webhook failed: HTTP ${res.status}`);
  } catch (error) {
    console.error(`Alert webhook failed: ${error.message}`);
  }
}

export default {
  async scheduled(_event, env) {
    try {
      // An empty or mistyped budget must stop the run, not become $0 or "never".
      if (!/^\d+(\.\d+)?$/.test(env.BUDGET_USD)) throw new Error("BUDGET_USD must be a number like 100");
      const budget = Number(env.BUDGET_USD);
      const dryRun = String(env.DRY_RUN) !== "false";

      const spend = await estimate(env);
      console.log(JSON.stringify({ budget, dryRun, estimatedUsd: spend }));
      if (spend.total < budget) return;

      const { paused, failed } = await pauseAll(env, dryRun);
      if (!paused.length && !failed.length) return;
      await alert(
        env,
        [
          `Cloudflare D1 + R2: about $${spend.total.toFixed(2)} in 30 days, budget $${budget}.`,
          ...paused.map((item) => `${dryRun ? "DRY RUN, would pause" : "Paused"}: ${item}`),
          ...failed.map((item) => `FAILED, check this by hand: ${item}`),
        ].join("\n"),
      );
    } catch (error) {
      await alert(env, `Spending guard is NOT protecting you: ${error.message}`);
      throw error;
    }
  },
};
