import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { ownMessage, verifyDiscord } from "./discord_reply.mjs";

test("requires authentic and fresh Discord interaction signatures", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  const now = 1797476400000, timestamp = String(now / 1000), body = '{"type":1}';
  const signature = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
  assert.equal(await verifyDiscord(key, signature, timestamp, body, now), true);
  assert.equal(await verifyDiscord(key, signature, timestamp, body + " ", now), false);
  assert.equal(await verifyDiscord(key, signature, timestamp, body, now + 301000), false);
});

test("requires the configured app, role and a self-authored message", () => {
  const role = "1583000000000000001", channel = "1583000000000000002", source = "1583000000000000003";
  const env = { DISCORD_GITHUB_REPLY_ROLES: role, DISCORD_BRIDGE_APPLICATION: "1583000000000000004" };
  const author = { id: "1583000000000000005", username: "reporter" };
  const interaction = {
    type: 2, application_id: env.DISCORD_BRIDGE_APPLICATION, channel_id: channel,
    guild_id: "1555565744207696038", member: { roles: [role], user: author },
    channel: { type: 11, parent_id: "1583000000000000006" },
    data: { type: 3, name: "Send to GitHub", target_id: source, resolved: { messages: {
      [source]: { id: source, type: 0, channel_id: channel, author, content: "One public reply" },
    } } },
  };
  assert.equal(ownMessage(interaction, env).text, "One public reply");
  assert.equal(ownMessage({ ...interaction, application_id: "other" }, env), undefined);
  assert.equal(ownMessage({ ...interaction, member: { ...interaction.member, roles: [] } }, env), undefined);
  assert.equal(ownMessage({ ...interaction, member: { ...interaction.member, user: { id: "other" } } }, env), undefined);
});
