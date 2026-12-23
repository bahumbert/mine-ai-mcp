import type { NotificationSummary } from "../bot-data/event-log.js";

/**
 * The notice read after a call has run. A read that fails is one log line and no notice: answering the call as failed
 * would have the model run a finished action again. The events stay unread and the next call tells them.
 */
export async function notificationsAfterCall(read: () => Promise<NotificationSummary>): Promise<NotificationSummary> {
  try {
    return await read();
  } catch (error) {
    process.stderr.write(`[mine-ai-mcp] Notifications not read after the call: ${error instanceof Error ? error.message : String(error)}\n`);
    return { unreadCount: 0 };
  }
}

export function formatNotifications(notifications: NotificationSummary): string | null {
  if (notifications.unreadCount === 0) return null;
  const previews = notifications.recentPreview?.map((preview) => `- ${preview}`) ?? [];
  return [
    "## Notifications",
    `**${notifications.unreadCount} unread notification${notifications.unreadCount === 1 ? "" : "s"}.**`,
    ...(previews.length ? [previews.join("\n")] : []),
    notifications.hint,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n\n");
}
