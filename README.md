# Cloudflare spending guard

Stops a runaway Cloudflare bill. The goal is "a $100 budget stops at about $150, not at $15,000". It is not exact to the dollar.

> **Not yet tested on a real Cloudflare account.** It has only run against a fake account and Cloudflare's local runtime. Do steps 5 and 6 below before you rely on it.

| What can cost money | What stops it |
| --- | --- |
| Workers, Durable Objects | Cloudflare's own [spending limits](https://developers.cloudflare.com/billing/manage/spend-management/) (step 2) |
| D1, R2 | The guard Worker in this repo (steps 3 to 6) |
| Everything else (KV, Queues, Workers AI, ...) | Nothing. You only get a budget alert email (step 2) |

Want an AI to do the setup? Point it at this repo and say "follow AGENTS.md".

## How the guard works

Every 5 minutes it:

1. Reads the last 30 days of D1 and R2 usage for the whole account and estimates the cost.
2. Does nothing if that is under `BUDGET_USD`.
3. If it is over:
   - Replaces every Worker that has a D1 or R2 binding with a small "paused" page (HTTP 503). New projects are covered automatically.
   - Turns off those Workers' preview URLs.
   - Turns off public access to all R2 buckets (`r2.dev` and custom domains).
   - Sends you the restore commands, if you set a webhook.

It never deletes data. Your old version, its bindings and its secrets stay in Cloudflare, ready to roll back to.

## Do you need it yet?

- **Workers Free:** D1 and Workers stop at fixed free limits. They cannot bill you.
- **R2 subscription:** R2 can bill you as soon as you add it, even on Workers Free.
- **Workers Paid:** D1 can bill you too.

Set this up before you turn on R2 or Workers Paid. The guard itself runs on the free plan.

## Setup

You need Node 22.19 or newer.

### 1. Split your budget

Every limit counts separately, so split the total. For $100 a month:

| Limit | Example |
| --- | --- |
| Workers | $40 |
| Durable Objects | $20 |
| D1 + R2 (`BUDGET_USD`) | $40 |

The Workers Paid fee ($5 a month) is on top.

### 2. Turn on Cloudflare's own limits

Spending limits are in beta and only for pay-as-you-go accounts. On the free plan, come back to this step when you upgrade.

1. Open **[Billing](https://dash.cloudflare.com/?to=/:account/billing)** > **Spend Management**.
2. Set the **Workers** and **Durable Objects** limits from step 1. Check that each one says **On**.
3. Open **Billing** > **Billable Usage** > **Create budget alert**. Set it to about half of your total budget.

The budget alert is an email only, but it covers every product. It is also your backup if the guard breaks.

### 3. Create an API token

1. Open **[Account API tokens](https://dash.cloudflare.com/?to=/:account/settings/api-tokens)** > **Create token** > **Start from scratch**.
2. Limit it to the one account and add these account permissions:

   | Permission | Level | Why |
   | --- | --- | --- |
   | Account Analytics | Read | Read usage |
   | Workers Scripts | Edit | Pause Workers |
   | Workers R2 Storage | Edit | Turn off public buckets |

3. Choose **No expiration**. If the token expires, the guard stops protecting you.

**Keep this token safe.** It can change every Worker and read every R2 file in the account.

### 4. Add your settings

```sh
npm install
cp .dev.vars.example .dev.vars
```

Fill in `.dev.vars`. Git ignores this file.

- `CF_ACCOUNT_ID`: [how to find it](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/).
- `CF_API_TOKEN`: the token from step 3.
- `ALERT_WEBHOOK`: optional but recommended, a Slack or Discord incoming webhook. Without it you only see alerts in the Worker's logs.

Then set `BUDGET_USD` in `wrangler.jsonc`.

### 5. Check it

```sh
npm run check
```

This changes nothing. It pretends the budget is $0, prints the current cost and lists what it would pause. The list also goes to your webhook, so you can see that it works.

- `FAILED ... R2 buckets` is expected while you have no R2 subscription.
- Any other `FAILED` line means something the guard could not pause. Fix that first.

### 6. Prove it on a throwaway Worker

**`npm run pause-now` pauses every Worker with D1 or R2 in the account.** Only do this test when nothing important is live, or in a separate account.

```sh
npx wrangler login
npx wrangler deploy --cwd test-worker
echo kept | npx wrangler secret put TEST_SECRET --cwd test-worker
```

1. Open the URL it printed. You should see `{"alive":true,"secretKept":true}`.
2. Run `npm run pause-now`. After a short wait the URL shows `Paused by the spending guard.`
3. Run the `npx wrangler rollback ...` command it printed. The URL should show the same text as in 1.
4. Clean up with `npx wrangler delete --cwd test-worker`. Then delete the test database on the [D1 page](https://dash.cloudflare.com/?to=/:account/workers/d1).

Repeat this with a copy of any Worker that uses Durable Objects or Workflows. Those are the likeliest to refuse the pause.

### 7. Turn it on

1. Set `"DRY_RUN": "false"` in `wrangler.jsonc`. Until you do, it only reports.
2. Run `npm run deploy`.
3. Ten minutes later, open **Workers & Pages** > `spending-guard` > **Logs**. You should see a line every 5 minutes with `"dryRun":false` and the estimated cost.

## When it goes off

1. Find and fix the cause first. The log line shows which of D1 or R2 cost the money.
2. Raise `BUDGET_USD` above the estimate and run `npm run deploy`. Otherwise the guard pauses everything again within 5 minutes, because it counts the last 30 days.
3. Restore each Worker with the command from the alert. You also find it in the dashboard: your Worker > **Deployments**, in the message of the paused version.
4. Turn these back on by hand if you used them:
   - Bucket access: **R2** > your bucket > **Settings**.
   - Preview URLs: your Worker > **Settings** > **Domains & Routes**.

Want to stop everything yourself right now? `npm run pause-now`.

## Limits you should know

- **It is late by design.** Expect 5 minutes plus Cloudflare's analytics delay, which Cloudflare does not state for D1 or R2.
- **It estimates.** Cloudflare says analytics are not billing data. Storage is priced as if today's size lasts all month. R2 Infrequent Access is priced too low. Prices are in `src/index.js` and need a manual update when Cloudflare changes them.
- **It cannot stop:**
  - Anything using R2 S3 keys or the Cloudflare API directly. Revoke those tokens by hand.
  - Pages projects with D1 or R2. Use Workers instead.
  - The cost of data already stored. Only deleting data stops that.
- **Paused Workers drop some work:**
  - Cron runs are skipped.
  - Queue messages wait, retrying once a day. They are lost when their retries or retention run out.
  - Running Workflows can fail.
- **Cloudflare's Workers limit also stops the guard.** Workers can no longer reach D1 or R2 then, but public buckets stay open.
- **The free plan allows about 15 Workers and buckets together.** After that, one run is too short to check them all.

## Development

`npm test` runs the tests against a fake Cloudflare account.

## License

[MIT](LICENSE)
