// Read only a selected team conversation. The host supplies provider-specific root and
// lane checks, since providers encode their thread and event handles differently.
export async function discoverReplies(prisma, config) {
  const { botId, provider, workspaceId, conversationId, senderId, since, prefix } = config;
  if (
    !botId ||
    !provider ||
    !workspaceId ||
    !conversationId ||
    !senderId ||
    !prefix ||
    !Number.isFinite(since?.getTime())
  )
    throw new Error("Missing report scope");
  const events = await prisma.externalMessage.findMany({
    where: {
      externalConversationId: conversationId,
      externalConversation: { provider, workspaceId, botId },
      kind: "mention",
      senderId,
      senderIsBot: false,
      createdAt: { gte: since },
    },
    select: {
      providerEventId: true,
      replyThreadId: true,
      content: true,
      status: true,
      run: {
        select: { id: true, status: true, trigger: true, botId: true, messagingMirroredAt: true },
      },
    },
    take: 101,
  });
  if (events.length > 100) throw new Error("Narrow the report window");
  const reports = [];
  let pending = false;
  for (const event of events) {
    const { run, replyThreadId: root, content: text } = event;
    if (!root || !text.startsWith(prefix) || config.isRoot(event.providerEventId, root) !== true)
      continue;
    if (
      event.status !== "delivered" ||
      !run ||
      run.status !== "completed" ||
      !run.messagingMirroredAt
    ) {
      pending ||= !["failed", "cancelled"].includes(run?.status);
      continue;
    }
    if (run.trigger !== "messaging" || run.botId !== botId) continue;
    const replies = await prisma.message.findMany({
      where: { runId: run.id, role: "bot" },
      select: { id: true },
    });
    const sends = await prisma.messagingOutbound.findMany({
      where: { sourceMessageId: { in: replies.map((r) => r.id) } },
      select: {
        provider: true,
        threadId: true,
        kind: true,
        status: true,
        deliveryStatus: true,
        providerHandle: true,
        body: true,
      },
      take: 2,
    });
    const [out] = sends;
    if (sends.length > 1 || out?.status === "failed") continue;
    if (!out?.providerHandle || out.status !== "sent") {
      pending = true;
      continue;
    }
    if (
      !out.threadId ||
      out.provider !== provider ||
      out.kind !== "team" ||
      out.threadId !== config.lane(root) ||
      !["accepted", "sent", "delivered", "read"].includes(out.deliveryStatus)
    )
      continue;
    reports.push({ root, sender: senderId, text, body: out.body, receipt: out.providerHandle });
  }
  return { reports, pending };
}
