import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker, { ActivityFeed, eventUpdate, publicPresentation, publicPullRequestNumber } from "./worker.mjs";

test("queues each public merge, reuses repository threads, and keeps private updates anonymous", async t => {
  const messages = [];
  let now = Date.now();
  let alarmTime = null;
  const threeDays = 3 * 24 * 60 * 60 * 1000;
  t.mock.method(Date, "now", () => now);
  let rejectDiscord = false;
  let deletedThread;
  let githubReset = 0;
  let pageEvidence = null;
  const publicIds = { example: 10, second: 11, "example-renamed": 10 };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "manual");
    if (new URL(url).hostname === "api.github.com") {
      if (githubReset) {
        return new Response(null, { status: 403, headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(githubReset),
        } });
      }
      const id = publicIds[new URL(url).pathname.split("/").at(-1)];
      return id ? Response.json({ id, description: id === 10 ? "Tools for editing game files." : null, visibility: "public", private: false, owner: { login: "kolto-labs" } }) :
        new Response(null, { status: 404 });
    }
    if (new URL(url).hostname === "github.com") {
      return pageEvidence ? new Response(pageEvidence, { headers: { "content-type": "text/html" } }) : new Response(null, { status: 403 });
    }
    if (new URL(url).searchParams.get("thread_id") === deletedThread) {
      return Response.json({ code: 10003 }, { status: 404 });
    }
    if (rejectDiscord) return Response.json({ retry_after: 2.25 }, { status: 429 });
    messages.push({ url: new URL(url), ...JSON.parse(init.body) });
    return Response.json({ channel_id: new URL(url).searchParams.get("thread_id") ?? String(100 + messages.length), id: String(1000 + messages.length) });
  });
  const feeds = new Map();
  const env = {
    GITHUB_ORG: "kolto-labs",
    GITHUB_WEBHOOK_SECRET: "local-test",
    DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/local-test",
    FEED: {
      getByName(name) {
        if (!feeds.has(name)) {
          const db = new DatabaseSync(":memory:");
          const storage = {
            sql: {
              exec(sql, ...args) {
                const rows = db.prepare(sql).all(...args);
                return { toArray: () => rows };
              },
            },
            transactionSync(run) {
              db.exec("BEGIN");
              try {
                const result = run();
                db.exec("COMMIT");
                return result;
              } catch (error) {
                db.exec("ROLLBACK");
                throw error;
              }
            },
            getAlarm: async () => alarmTime,
            setAlarm: async time => { alarmTime = time; },
          };
          feeds.set(name, new ActivityFeed({ storage }, env));
        }
        return { fetch: (url, init) => feeds.get(name).fetch(new Request(url, init)) };
      },
    },
  };
  const publicRepo = { id: 10, name: "example", private: false, visibility: "public", owner: { login: "kolto-labs" }, default_branch: "main" };
  const note = "A modder can now spot conflicting changes before starting a new playthrough.";
  function deliver(repo, { id = randomUUID(), secret = env.GITHUB_WEBHOOK_SECRET, event = "pull_request",
    action = "closed", markdown = `## Discord update\n${note}`, label, title, number = 42, merged = true } = {}) {
    const body = JSON.stringify({
      repository: repo, action, number,
      pull_request: { merged, base: { ref: "main" }, labels: label ? [{ name: label }] : [], title, body: markdown },
      release: { draft: false, prerelease: false, tag_name: "v1.0.0", body: markdown },
    });
    return worker.fetch(new Request("https://relay.example/github", {
      method: "POST",
      headers: {
        "x-github-event": event,
        "x-github-delivery": id,
        "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
      },
      body,
    }), env);
  }
  assert.equal((await deliver(publicRepo, { secret: "incorrect" })).status, 401);
  assert.equal((await deliver(publicRepo, { event: "ping" })).status, 204);
  assert.equal((await deliver({ ...publicRepo, private: true })).status, 204);
  assert.equal((await deliver({ ...publicRepo, visibility: "internal" })).status, 204);
  assert.equal((await deliver({ ...publicRepo, owner: { login: "someone-else" } })).status, 204);
  assert.equal((await deliver(publicRepo, { event: "push" })).status, 204);
  assert.equal((await deliver(publicRepo, { action: "synchronize" })).status, 204);
  assert.equal((await deliver(publicRepo, { merged: false })).status, 204);
  assert.equal(feeds.size, 0);
  const id = randomUUID();
  const first = await Promise.all([deliver(publicRepo, { id }), deliver(publicRepo, { id })]);
  assert.deepEqual(first.map(response => response.status), [202, 202]);
  assert.equal(messages.length, 0);
  const feed = feeds.get("kolto-labs");
  async function fire(at = alarmTime) {
    now = at;
    alarmTime = null;
    await feed.alarm();
  }
  await fire();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].thread_name, "📦 example · PRs");
  assert.match(messages[0].content, /^Tools for editing game files\./);
  assert.match(messages[0].content, /example>\n\n🔧 A modder can now spot conflicting changes/);
  assert.match(messages[0].content, /pull\/42>/);
  assert.equal(messages[0].embeds, undefined);
  assert.deepEqual(messages[0].allowed_mentions, { parse: [] });
  assert.equal(messages[0].flags, 4096);
  const receipt = await deliver(publicRepo, { id });
  assert.equal(receipt.status, 204);
  assert.equal(receipt.headers.get("X-Kolto-Discord-Thread"), "101");
  assert.equal(receipt.headers.get("X-Kolto-Discord-Message"), "1001");
  assert.equal(receipt.headers.get("X-Kolto-PR-Summary"), "confirmed");
  const newDeliveryForSamePull = await deliver(publicRepo);
  assert.equal(newDeliveryForSamePull.status, 204);
  assert.equal(newDeliveryForSamePull.headers.get("X-Kolto-Discord-Message"), "1001");
  assert.equal(messages.length, 1);

  const second = { ...publicRepo, id: 11, name: "second" };
  const secondId = randomUUID();
  assert.equal((await deliver(second, { id: secondId, title: "fix(setup): improve setup", markdown: "" })).status, 202);
  assert.equal((await deliver(second, { number: 43, title: "Simplify setup", markdown: "" })).status, 202);
  assert.equal((await deliver(second, { id: secondId })).status, 202);
  assert.equal(messages.length, 1);
  rejectDiscord = true;
  await fire();
  assert.equal(messages.length, 1);
  assert.equal(feed.sql.exec("SELECT ready_at FROM public_queue WHERE delivery = ?",
    secondId).toArray()[0].ready_at, now + 2250);
  rejectDiscord = false;
  await fire();
  assert.equal(messages.length, 2);
  assert.match(messages[1].content, /Simplify setup/);
  assert.match(messages[1].content, /pull\/43>/);
  assert.equal(messages[1].embeds, undefined);
  assert.equal(messages[1].thread_name, "📦 second · PRs");
  await fire();
  assert.equal(messages.length, 3);
  assert.match(messages[2].content, /^🔧 Improve setup \(merged\)\n/);
  assert.match(messages[2].content, /pull\/42>/);
  assert.equal(messages[2].url.searchParams.get("thread_id"), "102");
  assert.doesNotMatch(messages[2].content, /\*\*GitHub\*\*/);
  assert.equal(messages[2].flags, 4096);

  const formerlyPublic = { ...publicRepo, id: 12, name: "became-private" };
  assert.equal((await deliver(formerlyPublic)).status, 202);
  await fire();
  assert.equal(messages.length, 3);
  const renamed = { ...publicRepo, name: "example-renamed" };
  assert.equal((await deliver(renamed, { number: 44 })).status, 202);
  githubReset = Math.ceil((now + 45000) / 1000);
  await fire();
  assert.equal(messages.length, 3);
  assert.equal(alarmTime, githubReset * 1000 + 5000);
  githubReset = 0;
  await fire();
  assert.equal(messages[3].url.searchParams.get("thread_id"), "101");

  assert.equal((await deliver(second, { event: "release", action: "published" })).status, 204);
  assert.equal(messages.length, 4);
  now += threeDays;
  const privateRepo = { ...publicRepo, id: 98765, name: "secret-project", private: true, visibility: "private" };
  const clueOptions = { label: "discord-hint-mix-and-match", markdown: "Internal ticket and secret feature title" };
  assert.equal((await deliver(privateRepo, { markdown: "Internal ticket and secret feature title", title: "secret title" })).status, 202);
  assert.ok(alarmTime >= now + 12 * 60 * 60 * 1000);
  await fire(now + 1000);
  assert.equal(messages.length, 4);
  rejectDiscord = true;
  await fire();
  assert.equal(alarmTime, now + 2250);
  rejectDiscord = false;
  await fire();
  assert.equal(messages.length, 5);
  assert.equal(messages[4].thread_name, "Workshop notes");
  assert.equal(messages[4].embeds, undefined);
  assert.equal(messages[4].flags, 4096);
  assert.match(messages[4].content, /another piece of the workshop/);
  assert.doesNotMatch(messages[4].content, /secret|98765|github\.com|ticket/);
  now += threeDays;
  assert.equal((await deliver(privateRepo, clueOptions)).status, 202);
  await fire();
  assert.equal(messages.length, 6);
  assert.match(messages[5].content, /combinations easier to try/);
  assert.equal(messages[5].url.searchParams.get("thread_id"), "105");
  assert.equal((await deliver(privateRepo, clueOptions)).status, 204);

  const longerNote = "Modders can now move a room into another kit without rebuilding its collision layout. That keeps the pieces that make a room playable together while they iterate.";
  assert.equal((await deliver(publicRepo, { number: 51, markdown: `## Discord update\n${longerNote}` })).status, 202);
  await fire();
  assert.equal(messages.at(-1).content,
    "🧱 " + longerNote + "\n[PR #51 on GitHub](<https://github.com/kolto-labs/example/pull/51>)");

  assert.equal((await deliver(publicRepo, { number: 52, title: "@everyone", markdown: "" })).status, 202);
  await fire();
  assert.match(messages.at(-1).content, /^🔎 PR #52 updated\./);
  // A new merge recreates a deleted project thread in the same alarm.
  deletedThread = "101";
  assert.equal((await deliver(publicRepo, { number: 60 })).status, 202);
  await fire();
  assert.equal(messages.at(-1).thread_name, "📦 example · PRs");
  const replacement = String(100 + messages.length);
  assert.equal((await deliver(publicRepo, { number: 61 })).status, 202);
  await fire();
  assert.equal(messages.at(-1).url.searchParams.get("thread_id"), replacement);

  // The cron can drain an eligible item even if its alarm was lost.
  assert.equal((await deliver(second, { number: 62 })).status, 202);
  alarmTime = null;
  await worker.scheduled(null, env);
  assert.match(messages.at(-1).content, /pull\/62>/);

  githubReset = Math.ceil((now + 45000) / 1000);
  const page = (id, isPublic) => `<html><head>
    <meta name="octolytics-dimension-repository_id" content="${id}" />
    <meta name="octolytics-dimension-repository_nwo" content="kolto-labs/example" />
    <meta name="octolytics-dimension-repository_public" content="${isPublic}" />
    </head></html>`;
  const limitedId = randomUUID();
  assert.equal((await deliver(publicRepo, { id: limitedId, number: 63 })).status, 202);
  const beforePage = messages.length;
  pageEvidence = page(999, true);
  await fire();
  assert.equal(messages.length, beforePage);
  assert.match((await deliver(publicRepo, { id: limitedId, number: 63 })).headers.get("X-Kolto-Retry-Reason"), /403/);
  pageEvidence = page(10, false);
  await fire();
  assert.equal(messages.length, beforePage);
  pageEvidence = page(10, true);
  await fire();
  assert.equal(messages.length, beforePage + 1);
  assert.match(messages.at(-1).content, /pull\/63>/);

  githubReset = 0;
  const older = randomUUID();
  const otherProject = randomUUID();
  const classifiedRetry = randomUUID();
  await deliver(publicRepo, { id: older, number: 64 });
  await deliver(second, { id: otherProject, number: 65 });
  await deliver(publicRepo, { id: classifiedRetry, number: 66 });
  const retryAt = now + 30 * 60 * 1000;
  feed.sql.exec("UPDATE public_queue SET ready_at = ? WHERE delivery IN (?, ?, ?)",
    retryAt, older, otherProject, classifiedRetry);
  feed.sql.exec("UPDATE public_queue SET last_error = ? WHERE delivery = ?", "Discord rate limited the update", classifiedRetry);
  now += 1000;
  await deliver(publicRepo, { number: 67 });
  await fire();
  assert.match(messages.at(-1).content, /pull\/67>/);
  await fire();
  assert.match(messages.at(-1).content, /pull\/64>/);
  assert.equal(feed.sql.exec("SELECT count(*) AS kept FROM public_queue WHERE ready_at = ?", retryAt).toArray()[0].kept, 2);

  await deliver(publicRepo, { number: 68, markdown: "", title: "Encode Odyssey tile AABB collision nodes" });
  await fire(now + 1000);
  assert.equal(messages.at(-1).content, [
    "🧱 Encode Odyssey tile AABB collision nodes (merged)",
    "Collision data helps the game tell where a character can move and what blocks the way.",
    "[PR #68 on GitHub](<https://github.com/kolto-labs/example/pull/68>)",
  ].join("\n"));
  await deliver(publicRepo, { number: 69, markdown: "## Summary\n- Fix archive extraction when the destination folder contains spaces.", title: "fix: update archiver" });
  await fire(now + 1000);
  assert.match(messages.at(-1).content, /Fix archive extraction when the destination folder contains spaces/);

  feed.sql.exec("DELETE FROM thread_intros WHERE id = ?", replacement);
  now += 2 * 60 * 1000;
  const patch = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const target = new URL(url);
    if (target.hostname === "api.github.com") {
      assert.equal(target.pathname, "/repos/kolto-labs/example");
      return Response.json({ id: 10, name: "example", private: false, visibility: "public",
        owner: { login: "kolto-labs" }, description: "Tools for editing game files." });
    }
    assert.equal(target.searchParams.get("thread_id"), replacement);
    assert.ok(target.pathname.endsWith(`/messages/${replacement}`));
    if (options.method === "PATCH") {
      const payload = JSON.parse(options.body);
      assert.equal(payload.embeds, undefined);
      patch.push(payload);
      return Response.json({ id: replacement, content: payload.content });
    }
    return Response.json({ id: replacement, channel_id: replacement, content: "**GitHub** · <https://github.com/kolto-labs/example>\n\nExisting opening text", embeds: [{ title: "First PR", url: "https://github.com/kolto-labs/example/pull/60" }] });
  });
  await feed.backfillIntro(10, replacement);
  await feed.backfillIntro(10, replacement, "example");
  assert.deepEqual(patch, [{
    content: "Tools for editing game files.\n\n**GitHub** · <https://github.com/kolto-labs/example>\n\nExisting opening text",
    allowed_mentions: { parse: [] },
  }]);

  const latest = feed.sql.exec("SELECT delivery, thread, message FROM public_receipts WHERE repository = 10 AND pull_number = 69").toArray()[0];
  feed.sql.exec("UPDATE public_receipts SET has_summary = 0 WHERE delivery = ?", latest.delivery);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const target = new URL(url);
    if (target.hostname === "api.github.com") return Response.json({
      id: 10, name: "example", private: false, visibility: "public", owner: { login: "kolto-labs" },
    });
    assert.equal(target.searchParams.get("thread_id"), latest.thread);
    assert.ok(target.pathname.endsWith(`/messages/${latest.message}`));
    if (options.method === "PATCH") {
      const payload = JSON.parse(options.body);
      assert.deepEqual(payload.embeds, []);
      assert.equal(payload.content, "🔧 Improve extraction\n[PR #69 on GitHub](<https://github.com/kolto-labs/example/pull/69>)");
      return Response.json({ id: latest.message, channel_id: latest.thread, content: payload.content });
    }
    return Response.json({ id: latest.message, channel_id: latest.thread, content: "",
      embeds: [{ title: "🔧 Improve extraction", url: "https://github.com/kolto-labs/example/pull/69" }] });
  });
  await feed.backfillSummary({ repository: 10, name: "example",
    content: "Improve extraction\n\nSee the change · <https://github.com/kolto-labs/example/pull/69>" }, latest);
  assert.equal(feed.sql.exec("SELECT has_summary FROM public_receipts WHERE delivery = ?", latest.delivery).toArray()[0].has_summary, 1);

});

test("reconciles an existing project title as the bot and leaves foreign and private threads alone", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE threads (repository INTEGER PRIMARY KEY, id TEXT NOT NULL)");
  db.exec("INSERT INTO threads VALUES (0, '100'), (10, '101'), (11, '102'), (12, '103'), (13, '104'), (14, '105'), (1486314273, '106')");
  db.exec("CREATE TABLE public_receipts (delivery TEXT PRIMARY KEY, thread TEXT NOT NULL, message TEXT NOT NULL)");
  db.exec("INSERT INTO public_receipts VALUES ('before-upgrade', '101', '201')");
  const calls = [];
  const savedNames = new Map([
    [101, "kotor-mcp"],
    [102, "kotor-mcp"],
    [104, "📦 odynsscomp"],
    [105, "📦 OdyPatcher"],
    [106, "ModSync.rs"],
  ]);
  const repos = new Map([
    [10, { id: 10, name: "kotor-mcp", stargazers_count: 14, archived: false, private: false, visibility: "public", owner: { login: "kolto-labs" } }],
    [11, { id: 11, name: "kotor-mcp", stargazers_count: 0, archived: false, private: false, visibility: "public", owner: { login: "kolto-labs" } }],
    [13, { id: 13, name: "odynsscomp", description: "NWScript compiler for KOTOR", stargazers_count: 0, archived: false, private: false, visibility: "public", owner: { login: "kolto-labs" } }],
    [14, { id: 14, name: "OdyPatcher", description: "TSLPatcher rewrite", stargazers_count: 1250, archived: false, private: false, visibility: "public", owner: { login: "kolto-labs" } }],
    [1486314273, { id: 1486314273, name: "ModSync.rs", description: "Mod installation tool", stargazers_count: 0, archived: false, private: false, visibility: "public", owner: { login: "kolto-labs" } }],
  ]);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([url, options.method]);
    const id = Number(url.split("/").at(-1));
    if (url.startsWith("https://api.github.com/")) {
      const repo = repos.get(id);
      return repo ? Response.json(repo) : new Response(null, { status: 404 });
    }
    assert.equal(options.headers.authorization, "Bot test-bot");
    assert.equal(options.redirect, "manual");
    assert.match(options.headers["user-agent"], /^DiscordBot /);
    if (options.method === "PATCH") {
      assert.ok([101, 104, 106].includes(id));
      savedNames.set(id, JSON.parse(options.body).name);
    }
    return Response.json({
      id: String(id),
      type: 11,
      parent_id: id === 102 ? "998" : "999",
      name: savedNames.get(id) ?? "unknown",
      thread_metadata: { archived: id === 105, locked: false },
    });
  });
  const feed = new ActivityFeed({ storage: {
    sql: { exec: (query, ...parameters) => {
      const rows = db.prepare(query).all(...parameters);
      return { toArray: () => rows };
    } },
    transactionSync: action => action(),
  } }, {
    GITHUB_ORG: "kolto-labs", DISCORD_ACTIVITY_FORUM: "999", DISCORD_BOT_TOKEN: "test-bot",
  });
  assert.deepEqual({ ...feed.publicReceipt({ delivery: "before-upgrade", repository: 10, content: "" }) },
    { thread: "101", message: "201", has_summary: 0 });
  assert.equal(feed.publicReceipt({ delivery: "before-upgrade", repository: 0, content: "" }), undefined);
  assert.deepEqual(await feed.reconcileTitles(), { renamed: 3, matched: 0, skipped: 3, failed: 0 });
  assert.equal(savedNames.get(101), "🧰 KotOR MCP · PRs · ⭐ 14");
  assert.equal(savedNames.get(104), "⚙️ odynsscomp · PRs");
  assert.equal(savedNames.get(105), "📦 OdyPatcher");
  assert.equal(savedNames.get(106), "📥 ModSync · PRs");
  // Updating star count triggers a fresh rename on the next reconciliation pass.
  repos.set(10, { ...repos.get(10), stargazers_count: 1500, archived: true });
  assert.deepEqual(await feed.reconcileTitles(), { renamed: 1, matched: 2, skipped: 3, failed: 0 });
  assert.equal(savedNames.get(101), "🧰 KotOR MCP · PRs · ⭐ 1.5k · 🗄️ Archived");
  assert.deepEqual(await feed.reconcileTitles(), { renamed: 0, matched: 3, skipped: 3, failed: 0 });
  assert.equal(calls.filter(([, method]) => method === "PATCH").length, 4);
  assert.ok(!calls.some(([url]) => url.endsWith("/100") || url.endsWith("/103")));
});

test("handles deleted threads, rate limits, and 100-character limits during title reconciliation", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE threads (repository INTEGER PRIMARY KEY, id TEXT NOT NULL)");
  db.exec("INSERT INTO threads VALUES (20, '201'), (21, '202'), (22, '203')");
  const longName = "kotor-" + "a".repeat(94);
  let patchedName = "";
  let rateLimited = false;
  const discordCalls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const id = Number(url.split("/").at(-1));
    if (url.startsWith("https://api.github.com/")) {
      const names = { 20: longName, 21: "kotor-decompiled-scripts", 22: "OdyPatcher" };
      return Response.json({
        id, name: names[id], stargazers_count: 42, private: false, visibility: "public", owner: { login: "kolto-labs" },
      });
    }
    discordCalls.push([id, options.method]);
    if (id === 202) return new Response(null, { status: 404 });
    if (id === 203 && rateLimited) return new Response(null, { status: 429 });
    if (options.method === "PATCH") {
      patchedName = JSON.parse(options.body).name;
    }
    return Response.json({ id: String(id), type: 11, parent_id: "999", name: "old-name" });
  });
  const feed = new ActivityFeed({ storage: {
    sql: { exec: (query, ...parameters) => {
      const rows = db.prepare(query).all(...parameters);
      return { toArray: () => rows };
    } },
    transactionSync: action => action(),
  } }, {
    GITHUB_ORG: "kolto-labs", DISCORD_ACTIVITY_FORUM: "999", DISCORD_BOT_TOKEN: "test-bot",
  });
  rateLimited = true;
  assert.deepEqual(await feed.reconcileTitles(), { renamed: 1, matched: 0, skipped: 1, failed: 1 });
  assert.ok(Array.from(patchedName).length <= 100);
  assert.ok(patchedName.endsWith(" · ⭐ 42"));
  assert.deepEqual(discordCalls, [[201, "GET"], [201, "PATCH"], [202, "GET"], [203, "GET"]]);
});

test("routes public GitHub activity into separate project lanes", () => {
  const repo = { id: 10, name: "bioware-formats", private: false, visibility: "public", owner: { login: "kolto-labs" } };
  const bug = eventUpdate({ repository: repo, action: "opened", number: 7, issue: {
    number: 7, title: "Crash while loading a room", body: "The room loader crashes on a valid layout.",
    labels: [{ name: "bug" }],
  } }, "issues", "kolto-labs");
  assert.equal(bug.lane, "bugs");
  assert.match(bug.content, /issues\/7>$/);
  const discussion = eventUpdate({ repository: repo, action: "created", discussion: {
    number: 8, title: "How should room kits be shared?", body: "I want to compare two authoring workflows.",
  } }, "discussion", "kolto-labs");
  assert.equal(discussion.lane, "discussion");
  assert.match(discussion.content, /discussions\/8>$/);
  const pr = eventUpdate({ repository: repo, action: "opened", number: 9, pull_request: {
    title: "feat: add room kit export", body: "A new workflow is ready.", merged: false,
  } }, "pull_request", "kolto-labs");
  assert.equal(pr.lane, "prs");
  assert.match(pr.content, /pull\/9>$/);
});

test("includes ModSync.rs and announces passing public PR workflow runs without blocking merge receipts", async t => {
  const modsync = { id: 1486314273, name: "ModSync.rs", private: false, visibility: "public", owner: { login: "kolto-labs" } };
  const modsyncMerge = eventUpdate({ repository: modsync, action: "closed", number: 12, pull_request: {
    title: "feat: verify mod checksums", body: "", merged: true,
  } }, "pull_request", "kolto-labs");
  assert.equal(modsyncMerge.repository, 1486314273);
  assert.equal(modsyncMerge.lane, "prs");
  const modsyncView = publicPresentation(modsyncMerge.name, modsyncMerge.lane, modsyncMerge.content);
  assert.equal(modsyncView.threadName, "📥 ModSync · PRs");

  const repo = { id: 10, name: "bioware-formats", private: false, visibility: "public", owner: { login: "kolto-labs" } };
  const ci = eventUpdate({
    repository: repo,
    action: "completed",
    workflow_run: {
      name: "CI Validation",
      conclusion: "success",
      head_sha: "b3535a19abcdef0123456789",
      pull_requests: [{ number: 38 }],
    },
  }, "workflow_run", "kolto-labs");
  assert.equal(ci.lane, "prs");
  assert.match(ci.content, /CI Validation passed on PR #38 \(b3535a1\) \(pre-merge validation\)/);
  assert.match(ci.content, /pull\/38>$/);
  assert.equal(publicPullRequestNumber(ci.content), null);
  const ciView = publicPresentation(ci.name, ci.lane, ci.content);
  assert.match(ciView.message.content, /^✅ CI Validation passed on PR #38 \(b3535a1\) \(pre-merge validation\)\n/);

  assert.equal(eventUpdate({
    repository: { ...repo, private: true, visibility: "private" },
    action: "completed",
    workflow_run: { name: "Secret CI", conclusion: "success", head_sha: "abcdef0", pull_requests: [{ number: 1 }] },
  }, "workflow_run", "kolto-labs"), undefined);
  assert.equal(eventUpdate({
    repository: repo,
    action: "completed",
    workflow_run: { name: "CI", conclusion: "failure", head_sha: "abcdef0", pull_requests: [{ number: 38 }] },
  }, "workflow_run", "kolto-labs"), undefined);
  assert.equal(eventUpdate({
    repository: repo,
    action: "completed",
    workflow_run: { name: "CI", conclusion: "cancelled", head_sha: "abcdef0", pull_requests: [{ number: 38 }] },
  }, "workflow_run", "kolto-labs"), undefined);
  assert.equal(eventUpdate({
    repository: repo,
    action: "completed",
    workflow_run: { name: "CI", conclusion: "success", head_sha: "abcdef0", pull_requests: [] },
  }, "workflow_run", "kolto-labs"), undefined);

  // Confirm pre-merge validation receipt does not collide with the subsequent PR #38 merge.
  const db = new DatabaseSync(":memory:");
  let alarmTime = null;
  const messages = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname === "api.github.com") {
      return Response.json({ id: 10, name: "bioware-formats", private: false, visibility: "public", owner: { login: "kolto-labs" } });
    }
    messages.push(JSON.parse(init.body));
    return Response.json({ channel_id: "501", id: String(600 + messages.length) });
  });
  const feed = new ActivityFeed({ storage: {
    sql: { exec: (sql, ...args) => {
      const rows = db.prepare(sql).all(...args);
      return { toArray: () => rows };
    } },
    transactionSync(run) {
      db.exec("BEGIN");
      try { const res = run(); db.exec("COMMIT"); return res; } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
    getAlarm: async () => alarmTime,
    setAlarm: async time => { alarmTime = time; },
  } }, {
    GITHUB_ORG: "kolto-labs",
    DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/local-test",
  });
  await feed.accept({ delivery: randomUUID(), ...ci });
  await feed.alarm();
  const merged = eventUpdate({ repository: repo, action: "closed", number: 38, pull_request: {
    title: "chore: release main", body: "", merged: true,
  } }, "pull_request", "kolto-labs");
  await feed.accept({ delivery: randomUUID(), ...merged });
  await feed.alarm();
  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /✅ CI Validation passed on PR #38 \(b3535a1\) \(pre-merge validation\)/);
  assert.match(messages[1].content, /Release main \(merged\)/);
  assert.equal(db.prepare("SELECT pull_number FROM public_receipts WHERE message = '601'").get().pull_number, null);
  assert.equal(db.prepare("SELECT pull_number FROM public_receipts WHERE message = '602'").get().pull_number, 38);
});

test("reconciles thread titles during GitHub API rate limits and even when intro updates fail", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE threads (repository INTEGER NOT NULL, lane TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(repository, lane))");
  db.exec("INSERT INTO threads VALUES (30, 'prs', '301')");
  let renamedTo = null;
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const target = new URL(url);
    if (target.hostname === "api.github.com") {
      return new Response(null, { status: 403, headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.ceil((Date.now() + 60000) / 1000)),
      } });
    }
    if (target.hostname === "github.com" && target.pathname === "/kolto-labs/odynsscomp") {
      return new Response(`<html><head>
        <meta name="octolytics-dimension-repository_id" content="30" />
        <meta name="octolytics-dimension-repository_nwo" content="kolto-labs/odynsscomp" />
        <meta name="octolytics-dimension-repository_public" content="true" />
      </head></html>`, { headers: { "content-type": "text/html" } });
    }
    if (target.pathname.includes("/webhooks/")) {
      return Response.json({
        id: "301",
        channel_id: "301",
        content: "**GitHub** · <https://github.com/kolto-labs/odynsscomp>",
      });
    }
    if (options.method === "PATCH") {
      renamedTo = JSON.parse(options.body).name;
    }
    return Response.json({ id: "301", type: 11, parent_id: "999", name: renamedTo ?? "📦 odynsscomp" });
  });
  const feed = new ActivityFeed({ storage: {
    sql: { exec: (sql, ...args) => {
      const rows = db.prepare(sql).all(...args);
      return { toArray: () => rows };
    } },
    transactionSync: run => run(),
    getAlarm: async () => null,
    setAlarm: async () => {},
  } }, {
    GITHUB_ORG: "kolto-labs",
    DISCORD_ACTIVITY_FORUM: "999",
    DISCORD_BOT_TOKEN: "test-bot",
    DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/local-test",
  });
  const calls = [];
  const stubEnv = {
    DISCORD_ACTIVITY_FORUM: "999",
    DISCORD_BOT_TOKEN: "test-bot",
    FEED: {
      getByName() {
        return {
          async fetch(url, init) {
            const path = new URL(url).pathname;
            calls.push(path);
            if (path === "/intros") return Response.json({ failed: 1 }, { status: 502 });
            return feed.fetch(new Request(url, init));
          },
        };
      },
    },
  };
  await assert.rejects(() => worker.scheduled(null, stubEnv), /thread descriptions/);
  assert.deepEqual(calls, ["/drain", "/intros", "/titles"]);
  assert.equal(renamedTo, "⚙️ odynsscomp · PRs");
  assert.equal(db.prepare("SELECT name FROM threads WHERE repository = 30 AND lane = 'prs'").get().name, "odynsscomp");
});

test("preserves existing badges during GitHub rate limits and reports public reconcile status on signed ping", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE threads (repository INTEGER NOT NULL, lane TEXT NOT NULL, id TEXT NOT NULL, name TEXT, PRIMARY KEY(repository, lane))");
  db.exec("INSERT INTO threads VALUES (0, 'prs', '100', 'Workshop notes'), (10, 'prs', '101', 'kotor-mcp'), (30, 'prs', '301', 'odynsscomp'), (31, 'prs', '302', 'foreign-repo')");
  const saved = new Map([
    ["101", "🧰 KotOR MCP · PRs · ⭐ 14"],
    ["301", "📦 odynsscomp"],
    ["302", "📦 foreign-repo"],
  ]);
  const patches = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const target = new URL(url);
    if (target.hostname === "api.github.com") {
      return new Response(null, { status: 403, headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.ceil((Date.now() + 60000) / 1000)),
      } });
    }
    if (target.hostname === "github.com") {
      const repoName = target.pathname.split("/").at(-1);
      const idMap = { "kotor-mcp": "10", odynsscomp: "30", "foreign-repo": "31" };
      return new Response(`<html><head>
        <meta name="octolytics-dimension-repository_id" content="${idMap[repoName]}" />
        <meta name="octolytics-dimension-repository_nwo" content="kolto-labs/${repoName}" />
        <meta name="octolytics-dimension-repository_public" content="true" />
      </head></html>`, { headers: { "content-type": "text/html" } });
    }
    const id = target.pathname.split("/").at(-1);
    if (options.method === "PATCH") {
      const next = JSON.parse(options.body).name;
      patches.push([id, next]);
      saved.set(id, next);
    }
    return Response.json({
      id,
      type: 11,
      parent_id: id === "302" ? "998" : "999",
      name: saved.get(id),
    });
  });
  const feed = new ActivityFeed({ storage: {
    sql: { exec: (sql, ...args) => {
      const rows = db.prepare(sql).all(...args);
      return { toArray: () => rows };
    } },
    transactionSync: run => run(),
  } }, {
    GITHUB_ORG: "kolto-labs",
    DISCORD_ACTIVITY_FORUM: "999",
    DISCORD_BOT_TOKEN: "test-bot",
  });
  const env = {
    GITHUB_WEBHOOK_SECRET: "ping-secret",
    DISCORD_ACTIVITY_FORUM: "999",
    DISCORD_BOT_TOKEN: "test-bot",
    FEED: { getByName: () => ({ fetch: (url, init) => feed.fetch(new Request(url, init)) }) },
  };
  const sign = body => "sha256=" + createHmac("sha256", "ping-secret").update(body).digest("hex");

  // Unsigned ping is rejected.
  const unsigned = await worker.fetch(new Request("https://example.invalid/github", {
    method: "POST",
    headers: { "x-github-event": "ping", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
    body: "{}",
  }), env);
  assert.equal(unsigned.status, 401);

  // Signed ping before any reconciliation reports pending.
  const before = await worker.fetch(new Request("https://example.invalid/github", {
    method: "POST",
    headers: { "x-github-event": "ping", "x-hub-signature-256": sign("{}") },
    body: "{}",
  }), env);
  assert.equal(before.status, 204);
  assert.equal(before.headers.get("X-Kolto-Title-Reconcile"), "pending");

  // Rate-limited reconciliation preserves ⭐ 14 on 101, migrates legacy 301, skips foreign 302 and private 100.
  assert.deepEqual(await feed.reconcileTitles(), { renamed: 1, matched: 1, skipped: 1, failed: 0 });
  assert.deepEqual(patches, [["301", "⚙️ odynsscomp · PRs"]]);

  const after = await worker.fetch(new Request("https://example.invalid/github", {
    method: "POST",
    headers: { "x-github-event": "ping", "x-hub-signature-256": sign("{}") },
    body: "{}",
  }), env);
  assert.equal(after.status, 204);
  const summaryHeader = after.headers.get("X-Kolto-Title-Reconcile");
  const threadsHeader = after.headers.get("X-Kolto-Title-Reconcile-Threads");
  assert.match(summaryHeader, /^[\x20-\x7e]+$/);
  assert.match(threadsHeader, /^[\x20-\x7e]+$/);
  const summary = JSON.parse(summaryHeader);
  assert.equal(summary.renamed, 1);
  assert.equal(summary.matched, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.failed, 0);
  assert.deepEqual(JSON.parse(threadsHeader), [
    { id: "101", name: "🧰 KotOR MCP · PRs · ⭐ 14" },
    { id: "301", name: "⚙️ odynsscomp · PRs" },
  ]);
});


test("opened PR with Discord update summary does not block subsequent merge announcement", async t => {
  const repo = { id: 20, name: "kotor-decompiled-scripts", private: false, visibility: "public", owner: { login: "kolto-labs" }, default_branch: "main" };
  const db = new DatabaseSync(":memory:");
  let alarmTime = null;
  const messages = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname === "api.github.com") {
      return Response.json(repo);
    }
    messages.push(JSON.parse(init.body));
    return Response.json({ channel_id: "701", id: String(800 + messages.length) });
  });
  const feed = new ActivityFeed({ storage: {
    sql: { exec: (sql, ...args) => {
      const rows = db.prepare(sql).all(...args);
      return { toArray: () => rows };
    } },
    transactionSync(run) {
      db.exec("BEGIN");
      try { const res = run(); db.exec("COMMIT"); return res; } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
    getAlarm: async () => alarmTime,
    setAlarm: async time => { alarmTime = time; },
  } }, {
    GITHUB_ORG: "kolto-labs",
    DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/local-test",
  });

  const opened = eventUpdate({
    repository: repo,
    action: "opened",
    number: 265,
    pull_request: { title: "feat: decompile script", body: "## Discord update\nAdds decompiled script.", merged: false },
  }, "pull_request", "kolto-labs");
  const openedRes = await feed.accept({ delivery: randomUUID(), ...opened });
  assert.equal(openedRes.status, 202);
  await feed.alarm();

  const merged = eventUpdate({
    repository: repo,
    action: "closed",
    number: 265,
    pull_request: { title: "feat: decompile script", body: "## Discord update\nAdds decompiled script.", merged: true },
  }, "pull_request", "kolto-labs");
  const mergedRes = await feed.accept({ delivery: randomUUID(), ...merged });
  assert.equal(mergedRes.status, 202);
  await feed.alarm();

  const dupMergedRes = await feed.accept({ delivery: randomUUID(), ...merged });
  assert.equal(dupMergedRes.status, 204);
  assert.equal(dupMergedRes.headers.get("X-Kolto-PR-Summary"), "confirmed");

  assert.equal(messages.length, 2);
  assert.equal(db.prepare("SELECT pull_number FROM public_receipts WHERE message = '801'").get().pull_number, null);
  assert.equal(db.prepare("SELECT pull_number FROM public_receipts WHERE message = '802'").get().pull_number, 265);
});
