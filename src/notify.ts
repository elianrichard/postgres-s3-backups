import { redact } from "./util.js";

export type BackupEvent = {
  status: "success" | "failure";
  message: string;
  database?: string;
  key?: string;
  size?: string;
  durationMs?: number;
  warnings?: string[];
};

const kindOf = (url: URL): "slack" | "discord" | "generic" => {
  if (url.hostname === "hooks.slack.com") return "slack";
  if (/(^|\.)discord(app)?\.com$/.test(url.hostname) && url.pathname.startsWith("/api/webhooks")) {
    return "discord";
  }
  return "generic";
};

const summarize = (event: BackupEvent) => {
  const icon = event.status === "success" ? "✅" : "🚨";
  const title = event.status === "success" ? "Postgres backup succeeded" : "Postgres backup FAILED";

  const lines = [`${icon} *${title}*${event.database ? ` — ${event.database}` : ""}`];
  if (event.key) lines.push(`File: ${event.key}${event.size ? ` (${event.size})` : ""}`);
  if (event.durationMs !== undefined) lines.push(`Duration: ${Math.round(event.durationMs / 1000)}s`);
  lines.push("", event.message);
  for (const warning of event.warnings ?? []) lines.push(`⚠️ ${warning}`);

  return redact(lines.join("\n"));
};

/**
 * Post an event to WEBHOOK_URL. Never throws and never takes longer than
 * ~10 seconds, so a broken webhook can't mask the backup result or hang the job.
 */
export const notify = async (webhookUrl: string | undefined, event: BackupEvent) => {
  if (!webhookUrl) return;

  let url: URL;
  try {
    url = new URL(webhookUrl);
  } catch {
    return;
  }

  const text = summarize(event);
  // Discord rejects messages over 2000 chars, Slack truncates around 40k.
  const truncated = text.length > 1900 ? `${text.slice(0, 1900)}\n…(truncated, see logs)` : text;

  const kind = kindOf(url);
  const body =
    kind === "slack"
      ? { text: truncated }
      : kind === "discord"
        ? { content: truncated }
        : {
            // `text` makes this work out of the box with Mattermost, Google Chat,
            // Rocket.Chat and similar; the rest is for custom integrations.
            text: truncated,
            event: `backup.${event.status}`,
            ...event,
            message: redact(event.message),
            timestamp: new Date().toISOString(),
          };

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      console.warn(`Webhook notification failed with HTTP ${response.status}`);
    }
  } catch (error) {
    console.warn(`Webhook notification failed: ${redact((error as Error).message)}`);
  }
};
