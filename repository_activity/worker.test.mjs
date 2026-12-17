import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker, { ActivityFeed } from "./worker.mjs";

test("queues each public merge, reuses repository threads, and keeps private updates anonymous", async t => {
  const messages = [];
  let now = Date.now();
  let alarmTime = null;
  const threeDays = 3 * 24 * 60 * 60 * 1000;
  t.mock.method(Date, "now", () => now);
  let rejectDiscord = false;
  const publicIds = { example: 10, second: 11, "example-renamed": 10 };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(init.redirect, "manual");
    if (new URL(url).hostname === "api.github.com") {
      const id = publicIds[new URL(url).pathname.split("/").at(-1)];
      return id ? Response.json({ id, stargazers_count: id === 10 ? 1 : 0, visibility: "public", private: false, owner: { login: "kolto-labs" } }) :
        new Response(null, { status: 404 });
    }
    if (rejectDiscord) return new Response(null, { status: 429 });
    messages.push({ url: new URL(url), ...JSON.parse(init.body) });
    return Response.json({ channel_id: String(100 + messages.length) });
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
      label: label ? { name: label } : undefined,
      issue: { number, state: "open", title, body: markdown },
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
  assert.equal((await deliver(publicRepo, { action: "opened" })).status, 204);
  assert.equal((await deliver(publicRepo, { merged: false })).status, 204);
  assert.equal(feeds.size, 0);
  const id = randomUUID();
  const first = await Promise.all([deliver(publicRepo, { id }), deliver(publicRepo, { id })]);
  assert.deepEqual(first.map(response => response.status), [202, 204]);
  assert.equal(messages.length, 0);
  const feed = feeds.get("kolto-labs");
  async function fire(at = alarmTime) {
    now = at;
    alarmTime = null;
    await feed.alarm();
  }
  await fire();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].thread_name, "📦 example");
  assert.equal(messages[0].embeds[0].title, "📦 example · PR #42 merged");
  assert.equal(messages[0].embeds[0].description, note);
  assert.equal(messages[0].embeds[0].footer.text, "⭐ 1 GitHub star");
  assert.deepEqual(messages[0].allowed_mentions, { parse: [] });

  const second = { ...publicRepo, id: 11, name: "second" };
  const secondId = randomUUID();
  assert.equal((await deliver(second, { id: secondId, title: "Improve setup", markdown: "" })).status, 202);
  assert.equal((await deliver(second, { number: 43, title: "Simplify setup", markdown: "" })).status, 202);
  assert.equal((await deliver(second, { id: secondId })).status, 204);
  assert.equal(messages.length, 1);
  rejectDiscord = true;
  await fire();
  assert.equal(messages.length, 1);
  assert.ok(alarmTime < now + 60 * 60 * 1000);
  rejectDiscord = false;
  await fire();
  assert.equal(messages.length, 2);
  assert.match(messages[1].embeds[0].description, /Simplify setup/);
  assert.match(messages[1].embeds[0].url, /pull\/43$/);
  assert.equal(messages[1].embeds[0].footer, undefined);
  assert.equal(messages[1].thread_name, "📦 second");
  await fire();
  assert.equal(messages.length, 3);
  assert.match(messages[2].embeds[0].description, /Improve setup/);
  assert.match(messages[2].embeds[0].url, /pull\/42$/);
  assert.equal(messages[2].url.searchParams.get("thread_id"), "102");

  const formerlyPublic = { ...publicRepo, id: 12, name: "became-private" };
  assert.equal((await deliver(formerlyPublic)).status, 202);
  await fire();
  assert.equal(messages.length, 3);
  const renamed = { ...publicRepo, name: "example-renamed" };
  assert.equal((await deliver(renamed)).status, 202);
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
  assert.ok(alarmTime > now);
  rejectDiscord = false;
  await fire();
  assert.equal(messages.length, 5);
  assert.equal(messages[4].thread_name, "Workshop notes");
  assert.equal(messages[4].embeds, undefined);
  assert.match(messages[4].content, /another piece of the workshop/);
  assert.doesNotMatch(messages[4].content, /secret|98765|github\.com|ticket/);
  now += threeDays;
  assert.equal((await deliver(privateRepo, clueOptions)).status, 202);
  await fire();
  assert.equal(messages.length, 6);
  assert.match(messages[5].content, /combinations easier to try/);
  assert.equal(messages[5].url.searchParams.get("thread_id"), "105");
  assert.equal((await deliver(privateRepo, clueOptions)).status, 204);
});

test("reconciles an existing project title as the bot and leaves foreign and private threads alone", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE threads (repository INTEGER PRIMARY KEY, id TEXT NOT NULL)");
  db.exec("INSERT INTO threads VALUES (0, '100'), (10, '101'), (11, '102'), (12, '103')");
  const calls = [];
  let savedName = "kotor-mcp";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([url, options.method]);
    const id = Number(url.split("/").at(-1));
    if (url.startsWith("https://api.github.com/")) {
      return id === 12 ? new Response(null, { status: 404 }) : Response.json({
        id, name: "kotor-mcp", private: false, visibility: "public", owner: { login: "kolto-labs" },
      });
    }
    assert.equal(options.headers.authorization, "Bot test-bot");
    if (options.method === "PATCH") {
      assert.equal(id, 101);
      savedName = JSON.parse(options.body).name;
    }
    return Response.json({
      id: String(id), type: 11, parent_id: id === 101 ? "999" : "998", name: savedName,
    });
  });
  const feed = new ActivityFeed({ storage: {
    sql: { exec: (query, ...parameters) => ({
      toArray: () => db.prepare(query).all(...parameters),
    }) },
    transactionSync: action => action(),
  } }, {
    GITHUB_ORG: "kolto-labs", DISCORD_ACTIVITY_FORUM: "999", DISCORD_BOT_TOKEN: "test-bot",
  });
  assert.deepEqual(await feed.reconcileTitles(), { renamed: 1, skipped: 2, failed: 0 });
  assert.equal(savedName, "🧰 KotOR MCP · Modding tools");
  assert.deepEqual(await feed.reconcileTitles(), { renamed: 0, skipped: 3, failed: 0 });
  assert.equal(calls.filter(([, method]) => method === "PATCH").length, 1);
  assert.ok(!calls.some(([url]) => url.endsWith("/100") || url.endsWith("/103")));
});

test("signed roadmap notices are opt-in, public, and use stable issue keys", async () => {
  const queue = [];
  const env = {
    GITHUB_ORG: "kolto-labs",
    GITHUB_WEBHOOK_SECRET: "local-test",
    DISCORD_WEBHOOK_URL: "configured",
    FEED: { getByName: () => ({ fetch: async (_url, init) => {
      queue.push(JSON.parse(init.body));
      return new Response(null, { status: 202 });
    } }) },
  };
  const repo = { id: 10, name: "ModSync.rs", private: false, visibility: "public", owner: { login: "kolto-labs" } };
  const issue = { number: 40, state: "open", title: "@everyone", body: "Untrusted comment" };
  async function deliver(repository, name, action = "labeled") {
    const body = JSON.stringify({ repository, issue, action, label: { name } });
    return worker.fetch(new Request("https://relay.example/github", {
      method: "POST",
      headers: {
        "x-github-event": "issues",
        "x-github-delivery": randomUUID(),
        "x-hub-signature-256": "sha256=" + createHmac("sha256", env.GITHUB_WEBHOOK_SECRET).update(body).digest("hex"),
      },
      body,
    }), env);
  }
  assert.equal((await deliver(repo, "roadmap-announce", "edited")).status, 204);
  assert.equal((await deliver(repo, "bug")).status, 204);
  assert.equal((await deliver({ ...repo, private: true, visibility: "private" }, "roadmap-request")).status, 204);
  assert.equal((await deliver(repo, "roadmap-announce")).status, 202);
  assert.equal((await deliver(repo, "roadmap-announce")).status, 202);
  assert.equal((await deliver(repo, "roadmap-request")).status, 202);
  assert.equal(queue.length, 3);
  assert.notEqual(queue[0].delivery, queue[1].delivery);
  assert.notEqual(queue[0].delivery, queue[2].delivery);
  assert.equal(queue[0].content, "The project roadmap is available. <https://github.com/kolto-labs/ModSync.rs/issues/40>");
  assert.match(queue[2].content, /requested before implementation/);
});

test("publishes the complete roadmap and updates the same message only when content changes", async t => {
  const db = new DatabaseSync(":memory:");
  const storage = {
    sql: { exec(sql, ...args) { const rows = db.prepare(sql).all(...args); return { toArray: () => rows }; } },
    transactionSync: run => run(),
  };
  const outgoing = [];
  let body = "# Plan\n\n| Step | Acceptance |\n| --- | --- |\n| Build | Verified |";
  let state = "open";
  let updated_at = "2026-12-17T00:00:00Z";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).startsWith("https://api.github.com/")) {
      assert.equal(init.cache, "no-store");
      return Response.json({ number: 40, state, body, updated_at, labels: [{ name: "roadmap-announce" }] });
    }
    if (String(url).startsWith("https://cdn.discordapp.com/")) return new Response(outgoing.at(-1).body);
    const attachment = { filename: "modsync-roadmap.md", url: "https://cdn.discordapp.com/attachments/222/444/modsync-roadmap.md" };
    if (!init.method) return Response.json({
      id: "333", content: outgoing.at(-1).payload.content, attachments: [attachment],
    });
    const payload = JSON.parse(init.body.get("payload_json"));
    outgoing.push({ url: String(url), method: init.method, payload, body: await init.body.get("files[0]").text() });
    return Response.json({ id: "333", channel_id: "222", attachments: [attachment] });
  });
  const feed = new ActivityFeed({ storage }, {
    GITHUB_ORG: "kolto-labs", DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/test",
  });
  const entry = {
    repository: 10, name: "ModSync.rs",
    content: "The project roadmap is available. <https://github.com/kolto-labs/ModSync.rs/issues/40>",
  };
  const run = (delivery, revision) => feed.publishUpdate({
    ...entry, delivery, content: entry.content + (revision ? `\nrevision:${Date.parse(revision)}` : ""),
  }, { name: "ModSync.rs" });
  const newer = "2026-12-17T00:00:01Z";
  await assert.rejects(run("behind", newer), /revision is behind/);
  assert.equal(outgoing.length, 0);
  updated_at = newer;
  assert.equal((await run("first", newer)).status, 204);
  assert.equal((await run("duplicate")).status, 204);
  assert.equal(outgoing.length, 1);
  assert.equal(outgoing[0].body, body);
  assert.equal(outgoing[0].method, "POST");
  assert.match(outgoing[0].payload.thread_name, /ModSync/);
  assert.deepEqual(outgoing[0].payload.allowed_mentions, { parse: [] });
  body += "\n\n## Next milestone";
  assert.equal((await run("edited")).status, 204);
  assert.equal(outgoing[1].body, body);
  assert.equal(outgoing[1].method, "PATCH");
  assert.match(outgoing[1].url, /\/messages\/333\?.*thread_id=222/);
  state = "closed";
  body = "Closed roadmap";
  assert.equal((await run("closed")).status, 204);
  assert.equal(outgoing.length, 2);
});

test("opted-in GitHub replies reuse one thread and reconcile edits and deletions", async t => {
  const db = new DatabaseSync(":memory:");
  const storage = {
    sql: { exec(sql, ...args) { const rows = db.prepare(sql).all(...args); return { toArray: () => rows }; } },
    transactionSync: run => run(),
  };
  const guild = "1555565744207696038", forum = "1583000000000000001", thread = "1583000000000000002";
  const repository = { id: 1486314273, full_name: "kolto-labs/ModSync.rs", name: "ModSync.rs",
    private: false, visibility: "public" };
  const slug = repository.full_name;
  const before = "2026-12-17T00:00:00Z", after = "2026-12-17T00:00:01Z";
  const feed = new ActivityFeed({ storage }, {
    GITHUB_ORG: "kolto-labs", DISCORD_BOT_TOKEN: "fixture",
    CONVERSATION_DESTINATIONS: JSON.stringify({ modsync: { guild, since: before, forums: { bugs: forum } } }),
  });
  let revision = before;
  let writes = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const value = String(url);
    if (value.endsWith("/issues/50")) return Response.json({
      number: 50, title: "Public bug", labels: [{ name: "bug" }, { name: "discord-sync" }],
    });
    if (value.endsWith("/issues/comments/42")) return Response.json({
      id: 42, updated_at: revision, user: { login: "reporter", type: "User" },
      issue_url: `https://api.github.com/repos/${slug}/issues/50`, body: "Message @everyone",
    });
    if (value.endsWith("/channels/" + forum)) return Response.json({ id: forum, guild_id: guild, type: 15 });
    if (value.endsWith("/guilds/" + guild + "/roles")) return Response.json([{ id: guild, permissions: "1024" }]);
    if (value.endsWith("/channels/" + thread)) return Response.json({ id: thread, guild_id: guild, parent_id: forum, type: 11 });
    writes.push([init.method, value, init.body && JSON.parse(init.body)]);
    if (value.endsWith("/threads")) return Response.json({ id: thread, parent_id: forum });
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ id: "1583000000000000003" });
  });
  const event = { key: `${repository.id}:issue:50`, eventKey: `${repository.id}:issue:50:conversation:42`,
    slug, forum, kind: "issue", number: 50, surface: "conversation", author: "reporter", comment: 42 };
  const publish = (operation, timestamp) => feed.publishUpdate({
    repository: repository.id, delivery: randomUUID(), name: repository.name,
    content: "conversation:" + JSON.stringify({ ...event, operation, revision: Date.parse(timestamp) }),
  }, repository);
  assert.equal((await publish("upsert", before)).status, 204);
  await publish("upsert", before);
  revision = after;
  await publish("upsert", after);
  await publish("delete", after);
  await publish("upsert", after);
  assert.deepEqual(writes.map(([method]) => method), ["POST", "POST", "PATCH", "DELETE"]);
  assert.deepEqual(writes[1][2].allowed_mentions, { parse: [] });
  assert.match(writes[1][2].content, /by \*\*reporter\*\*/);
  assert.doesNotMatch(writes[1][2].content, /@everyone/);
  assert.match(writes[2][1], /1583000000000000003$/);
});
