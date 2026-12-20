const fs = require("node:fs");
const path = require("node:path");
const { WeirClient } = require("./weir-client");
const { UrlExpander } = require("./url-expander");
const { WorldIdExtractor } = require("./world-id-extractor");
const { VRChatApiClient, resolveProxyAuthToken } = require("./vrchat-client");
const { loadState, saveState, applyStateOverrides } = require("./state-manager");
const { collectWorldIntroductions } = require("./collector");
const { parseBlackList, sanitizeConsoleText } = require("./utils");

function escapeMarkdownCell(value) {
  return sanitizeConsoleText(value ?? "-")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "'");
}

function appendStepSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) {
    return;
  }
  try {
    fs.appendFileSync(summaryPath, `${markdown}\n`, "utf8");
  } catch (err) {
    console.warn("Failed to write GITHUB_STEP_SUMMARY:", sanitizeConsoleText(err?.message ?? err));
  }
}

function buildDiagnosticsMarkdown({ title, errorDiagnostics, accountDiagnostics }) {
  const lines = [`### ${title}`, ""];

  if (errorDiagnostics) {
    lines.push("| Field | Value |", "| :--- | :--- |");
    const rows = [
      ["Type", errorDiagnostics.type],
      ["HTTP Status", errorDiagnostics.status],
      ["Code", errorDiagnostics.code],
      ["Reason (`details.reason`)", errorDiagnostics.reason],
      ["Retryable", errorDiagnostics.retryable],
      ["Retry-After (s)", errorDiagnostics.retryAfterSeconds],
      ["Rate Limit Headers", errorDiagnostics.headers ? JSON.stringify(errorDiagnostics.headers) : null],
      ["Error Name", errorDiagnostics.errorName],
      ["Elapsed (ms)", errorDiagnostics.elapsedMs],
      ["Attempts", errorDiagnostics.attempts],
      ["Total Waited (s)", errorDiagnostics.totalWaitedSec],
      ["Request ID", errorDiagnostics.requestId],
      ["Message", errorDiagnostics.message],
    ];
    for (const [label, value] of rows) {
      if (value !== undefined && value !== null && value !== "") {
        lines.push(`| ${label} | \`${escapeMarkdownCell(value)}\` |`);
      }
    }
    lines.push("");
  }

  if (accountDiagnostics) {
    lines.push("#### Weir Account Diagnostics (`/v1/limits`, `/v1/usage`)", "");
    lines.push("| Endpoint | Summary |", "| :--- | :--- |");
    lines.push(`| \`/v1/limits\` | \`${escapeMarkdownCell(JSON.stringify(accountDiagnostics.limits))}\` |`);
    lines.push(`| \`/v1/usage\` | \`${escapeMarkdownCell(JSON.stringify(accountDiagnostics.usage))}\` |`);
    lines.push("");
  }

  return lines.join("\n");
}

async function main() {
  const weirApiKey = process.env.WEIR_API_KEY || "";
  const proxyUrl = process.env.VRC_PROXY_URL || "";
  const authToken = resolveProxyAuthToken({
    authToken: process.env.VRC_PROXY_AUTH_TOKEN,
    proxyTokensJson: process.env.VRC_PROXY_TOKENS,
  });
  const blackList = parseBlackList(process.env.BLACKLIST);
  const resetLastTweetId = process.env.RESET_LAST_TWEET_ID === "true";
  const debugDiagnostics = process.env.WEIR_DEBUG_DIAGNOSTICS === "true";

  const stateInputPath = path.join("work", "posterState.json");
  const stateOutputPath = path.join("work", "nextPosterState.json");
  const posterDataOutputPath = path.join("work", "posterData.json");

  const rawState = loadState(stateInputPath);
  const state = applyStateOverrides(rawState, { resetLastTweetId });
  if (resetLastTweetId && rawState.lastTweetId !== null) {
    console.log("RESET_LAST_TWEET_ID=true: ignoring saved lastTweetId and keeping worldCache.");
  }
  console.log(
    `Loaded poster state: lastTweetId=${state.lastTweetId ?? "none"}, cachedWorlds=${Object.keys(state.worldCache).length}`
  );

  const weirClient = new WeirClient({ apiKey: weirApiKey });
  const expander = new UrlExpander();
  const extractor = new WorldIdExtractor(expander);
  const vrchatClient = new VRChatApiClient({ proxyUrl, authToken });

  if (!vrchatClient.isConfigured()) {
    console.log("VRChat proxy is not configured; Quest auto-detection will be skipped.");
  }

  if (debugDiagnostics) {
    const accountDiagnostics = await weirClient.fetchAccountDiagnostics();
    console.log("Weir account diagnostics (debug):", JSON.stringify(accountDiagnostics));
    appendStepSummary(
      buildDiagnosticsMarkdown({
        title: "Weir API Diagnostics (Debug Mode)",
        errorDiagnostics: null,
        accountDiagnostics,
      })
    );
  }

  try {
    const { posterData, nextState, stats } = await collectWorldIntroductions(
      { weirClient, extractor, vrchatClient },
      { state, blackList }
    );

    fs.mkdirSync("work", { recursive: true });
    fs.writeFileSync(posterDataOutputPath, JSON.stringify(posterData, null, 2));
    saveState(stateOutputPath, nextState);

    console.log("Collection completed:", JSON.stringify(stats));
  } catch (err) {
    if (err?.weirDiagnostics) {
      console.error("Weir API error diagnostics:", JSON.stringify(err.weirDiagnostics));
    }
    const accountDiagnostics = await weirClient.fetchAccountDiagnostics();
    console.error("Weir account diagnostics:", JSON.stringify(accountDiagnostics));
    appendStepSummary(
      buildDiagnosticsMarkdown({
        title: "Weir API Collection Failed",
        errorDiagnostics: err?.weirDiagnostics || null,
        accountDiagnostics,
      })
    );
    throw err;
  }
}

main().catch((err) => {
  console.error("Collection failed:", sanitizeConsoleText(err?.message ?? err));
  process.exit(1);
});
