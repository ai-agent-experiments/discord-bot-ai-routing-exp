const encoder = new TextEncoder();
const reply = content => Response.json({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });

export async function verifyDiscord(publicKey, signature, timestamp, raw, now = Date.now()) {
  if (!/^[0-9a-f]{64}$/i.test(publicKey ?? "") || !/^[0-9a-f]{128}$/i.test(signature ?? "") ||
      !/^\d{10}$/.test(timestamp ?? "") || Math.abs(now - Number(timestamp) * 1000) > 300000) return false;
  const bytes = hex => Uint8Array.from(hex.match(/../g), value => parseInt(value, 16));
  const key = await crypto.subtle.importKey("raw", bytes(publicKey), { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify("Ed25519", key, bytes(signature), encoder.encode(timestamp + raw));
}

export function ownMessage(interaction, env) {
  const member = interaction.member;
  const channel = interaction.channel;
  const message = interaction.data?.resolved?.messages?.[interaction.data.target_id];
  const roles = (env.DISCORD_GITHUB_REPLY_ROLES ?? "").split(",").filter(role => /^\d{17,20}$/.test(role));
  if (interaction.type !== 2 || interaction.data?.type !== 3 ||
      interaction.data.name !== "Send to GitHub" || interaction.application_id !== env.DISCORD_BRIDGE_APPLICATION ||
      !member?.roles?.some(role => roles.includes(role)) || channel?.type !== 11 ||
      !message?.author || message.author.id !== member.user?.id || message.author.bot === true ||
      message.webhook_id || message.channel_id !== interaction.channel_id ||
      (message.type !== 0 && message.type !== 19) || message.attachments?.length ||
      !/^[\d]{17,20}$/.test(message.id ?? "") || !/^\d{17,20}$/.test(interaction.channel_id ?? "")) return;
  return {
    id: message.id,
    thread: { id: interaction.channel_id, guild_id: interaction.guild_id, type: 11, parent_id: channel.parent_id },
    user: { id: member.user.id, bot: false, username: member.user.username, display_name: member.nick ?? member.user.global_name },
    text: message.content,
  };
}

export async function discordReplyRequest(request, env, context) {
  if (!env.DISCORD_BRIDGE_PUBLIC_KEY) return new Response(null, { status: 404 });
  if (Number(request.headers.get("content-length")) > 65536) return new Response(null, { status: 413 });
  const raw = await request.text();
  if (raw.length > 65536) return new Response(null, { status: 413 });
  if (!await verifyDiscord(env.DISCORD_BRIDGE_PUBLIC_KEY, request.headers.get("x-signature-ed25519"),
    request.headers.get("x-signature-timestamp"), raw)) return new Response(null, { status: 401 });
  let interaction;
  try { interaction = JSON.parse(raw); } catch { return new Response(null, { status: 400 }); }
  if (interaction?.type === 1) return Response.json({ type: 1 });
  const command = interaction && ownMessage(interaction, env);
  if (!command || !env.GITHUB_BRIDGE_TOKEN || !env.DISCORD_BOT_TOKEN || !env.CONVERSATION_DESTINATIONS ||
      !/^[\w.-]+$/.test(interaction.token ?? "")) {
    return reply("Send to GitHub is available for your own text in an opted-in public project thread.");
  }
  context.waitUntil((async () => {
    let content = "GitHub did not confirm the reply. Check the linked GitHub conversation before retrying.";
    try {
      const result = await env.FEED.getByName("kolto-labs").fetch("https://repository.internal/discord-reply",
        { method: "POST", body: JSON.stringify(command) });
      if (result.ok) {
        const { url } = await result.json();
        if (/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+#issuecomment-\d+$/.test(url ?? "")) {
          content = `Sent to GitHub via the project relay: <${url}>`;
        }
      } else if (result.status === 403) {
        content = "This Discord thread is not linked to an opted-in public GitHub conversation.";
      }
    } catch { /* The user receives the bounded failure above. */ }
    await fetch(`https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      redirect: "manual", signal: AbortSignal.timeout(5000),
    }).catch(() => undefined);
  })());
  return Response.json({ type: 5, data: { flags: 64 } });
}
