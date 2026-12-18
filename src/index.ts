#!/usr/bin/env node

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ReporterClient } from "./client.js";
import { createServer } from "./server.js";

async function main() {
  const token = process.env.APPLE_PODCASTS_ACCESS_TOKEN || "";
  const vendorId = process.env.APPLE_PODCASTS_VENDOR_ID || "";
  // Optional. Only tokens with access to several Apple accounts need it, and
  // Reporter rejects an empty account field, so it stays out of the payload
  // unless it is set. Reporter code 214 is what tells you that you need it.
  const accountId = process.env.APPLE_PODCASTS_ACCOUNT_ID || "";

  const client = new ReporterClient(token, vendorId, { accountId });

  // Lazy auth: the server starts and answers tools/list without credentials so
  // a client can inspect it. Each tool call fails with a specific message.
  // Decided from the client, which trims, so a whitespace-only value warns too.
  const missing = client.missingCredentials;
  if (missing.length) {
    console.error(
      `Warning: ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set. Tools will error until configured.`,
    );
    const sources = [
      missing.includes("APPLE_PODCASTS_ACCESS_TOKEN")
        ? "The access token comes from Reporter's generateToken command and expires after 180 days."
        : null,
      missing.includes("APPLE_PODCASTS_VENDOR_ID")
        ? "The vendor number comes from the vendor relationship an Apple Podcasters Program membership creates."
        : null,
    ].filter(Boolean);
    console.error(
      `${sources.join(" ")} Both credentials require an Apple Podcasters Program membership; a free Podcasts Connect account has neither. See README.md.`,
    );
  } else if (!client.vendorIdLooksValid) {
    console.error(
      "Warning: APPLE_PODCASTS_VENDOR_ID is not digits only. Tools will error until it is a Reporter vendor number, e.g. 87654321. See README.md.",
    );
  }

  // Opt-in, stdio only. Dynamic import so the default server never loads the
  // file-writing module. See docs/agent-feedback.md.
  let beforeRegistration: ((server: McpServer) => void) | undefined;
  if (process.env.APPLE_PODCASTS_AGENT_FEEDBACK === "1") {
    const { enableAgentFeedback, FeedbackLog, feedbackDir } = await import("./agent-feedback.js");
    const log = new FeedbackLog(feedbackDir());
    beforeRegistration = (s) => enableAgentFeedback(s, log);
  }
  const server = createServer(client, { beforeRegistration });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Apple Podcasts MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
