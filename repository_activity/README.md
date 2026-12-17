# Kolto Labs repository activity

The Cloudflare Worker verifies signed GitHub organization webhook deliveries. It handles merged pull requests and posts to the Discord repository-activity forum. It creates a forum post for a public repository when the first eligible update is sent and reuses that post later.

The feed queues one public update per merged pull request. Updates for the same repository are posted as replies in its existing thread. Before publishing a queued public update, the relay verifies that the repository is still publicly accessible and belongs to Kolto Labs. A public PR can include a `## Discord update` paragraph about what someone can now do or understand. When that paragraph is absent or unsuitable, the relay uses the public PR title or a generic line and adds a link. It disables Discord mentions. Public updates use a linked project heading and the merged PR number. A positive GitHub star count is shown as a snapshot at posting time. New forum threads use a stable title with an icon and a short project label where available. Releases, unmerged and open PRs, and events with inconsistent repository visibility are ignored.

## Private work

Private merges use a shared **Workshop notes** post after a randomized 12–36 hour delay, with at least 48 hours between private updates. The default text describes general progress. Maintainers may optionally use one of the labels below to choose a prewritten public clue that better fits the work.

- `discord-hint-fewer-steps`
- `discord-hint-mix-and-match`
- `discord-hint-closer-look`

The relay publishes each reviewed clue once and queues one private update at a time. It never puts private PR titles, text, author information, URLs, branches, or repository identity into a Discord post. GitHub sends the signed raw event to Cloudflare so the Worker can filter it before passing a post to the feed.

## Deployment

1. Run `node --test worker.test.mjs` and `wrangler deploy`.
2. Use the GitHub organization-owner account. For GitHub CLI OAuth, `gh auth refresh -h github.com -s admin:org_hook` adds the organization webhook scope if it is missing. An installation or fine-grained token needs organization **Webhooks: write**.
3. Generate a random signing secret. Store it as the Worker’s `GITHUB_WEBHOOK_SECRET` and use the same value in the organization webhook’s secret field. Configure JSON, TLS verification, and the `pull_request` event at the Worker's `/github` endpoint. Stage the hook inactive while Discord delivery is unconfigured.
4. Create an incoming webhook for the Kolto Labs repository-activity forum. Store its URL as the Worker’s `DISCORD_WEBHOOK_URL`. Keep both secrets out of logs and source.
5. Verify a GitHub ping returns 204, enable the organization hook, and verify delivery to Discord. A GitHub ping checks signing and routing without producing a Discord message. Confirm a post separately and check GitHub's delivery record.

The Worker returns HTTP 202 when it durably queues an eligible merge. The alarm retries transient GitHub or Discord errors after an hour. GitHub supports manual redelivery for ingestion failures. The Worker keeps delivery IDs for deduplication and forum post IDs for reuse.

## Automated title updates

The Worker reconciles existing repository threads every 15 minutes. Set
`DISCORD_ACTIVITY_FORUM` to the destination forum ID and install a dedicated
bot with View Channel, Send Messages in Threads and Manage Threads scoped to
that forum. Set its credential with `wrangler secret put DISCORD_BOT_TOKEN`.
The existing webhook continues to post announcements. The bot handles title
changes, preserving the thread ID and replies.

The reconciliation checks current repository visibility and verifies each
thread's ID, type and parent forum before changing a title. Private notes and
threads outside the configured forum are skipped. An unavailable bot credential
leaves posting available while title reconciliation is disabled.

## Roadmap notices

Subscribe the organization hook to `issues` alongside `pull_request`.
On a public repository, label an open planning issue `roadmap-request` when
a plan is needed before coding starts. Label the resulting roadmap issue
`roadmap-announce` when it is ready to share. The relay sends the issue link
and fixed wording to the existing project thread. Issue edits and progress
updates do not send announcements. Keep the issue current in GitHub and link
implementation PRs there.

An issue labeled `roadmap-announce` is mirrored as a complete Markdown
attachment. Edits fetch the current issue, compare its content hash and
update the same Discord message. An unchanged redelivery sends no extra
message. The public relay logs the message and channel IDs and content hash
after publishing, and independently compares the saved attachment with GitHub.

## Opt-in conversation bridge

The roadmap remains [ModSync issue 40](https://github.com/kolto-labs/ModSync.rs/issues/40)
and its [complete Discord mirror](https://discord.com/channels/1555565744207696038/1582955693722439882/1582955693722439882).
The bridge leaves the roadmap and release-announcement thread in place.

- Configure `CONVERSATION_DESTINATIONS` with the real public guild and forum IDs.
  A project entry has `guild`, `since` (UTC cutover), and
  `forums: { bugs, pr, discussion }`. A library uses one `engineering` forum
  instead. Use one public Discord category per end-user project, and verify
  its forums are visible to ordinary members before adding their IDs.
- The code catalog binds repositories by numeric ID and canonical slug. For a
  repository with multiple end-user projects use a distinct project label on
  each catalog entry. Ambiguous or unlabelled multi-project sources are ignored.
  BioWare Formats uses the shared engineering route and is linked as a ModSync
  dependency.
- Subscribe to `issue_comment` and `pull_request_review_comment` only when
  destinations and the scoped bot are ready. Apply `discord-sync` to the GitHub
  work item. Issues must also carry `bug`; PR comments and reviews go to the
  PR forum. Only comments created on or after the configured cutover can relay.
  There is no history import. GitHub Discussions are reserved in the route
  contract and still need a transport adapter.
- The relay records repository/item → Discord thread and source-comment →
  Discord-message IDs. New comments append one reply, edits patch it in place,
  deletes remove it and leave a tombstone, and redelivery uses the recorded IDs
  and source revision. GitHub state is fetched again before posting. Private,
  renamed, transferred, and out-of-scope inputs are rejected.
- For the reverse route, configure the Discord app's Ed25519 public key, app
  ID, and explicit `DISCORD_GITHUB_REPLY_ROLES`. Register the message context
  command **Send to GitHub** at `/discord/interactions`. Provide a dedicated bot
  credential for the mapped forums and a GitHub service credential restricted
  to commenting on the mapped repository. Only a member's own text is accepted,
  from a linked public thread on an opted-in open item. Discord authorship
  and a source link appear in the GitHub comment, under the relay account.
  Reverse copies are explicit snapshots. Edit or remove them on GitHub directly. Bot or relay-authored messages are excluded to prevent echoes.
- An ambiguous GitHub write retains its reservation. Find the stable
  `kolto-relay:discord` marker in the GitHub conversation before clearing that
  reservation. Do not replay writes blindly. Start the live pilot with one
  already-tracked ModSync bug or PR and reuse any existing thread with a
  verified binding. Compare message and comment IDs before expanding access.

Run `node --test repository_activity/*.test.mjs` from the repository root.
Without the destination configuration, signed comment events leave the
existing release and roadmap relay behavior intact.
