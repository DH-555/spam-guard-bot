import "dotenv/config";
import { resolve } from "node:path";
import {
  ActivityType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
} from "discord.js";
import { loadConfig } from "./config.js";
import { createMessageHandler } from "./moderation.js";
import { MALICIOUS_GUILD_IDS } from "./malicious-servers.js";
import { NSFW_SERVER_KEYWORDS } from "./nsfw-servers.js";
import { resolveLocale, t } from "./i18n.js";
import { OcrService } from "./ocr.js";
import { SettingsStore } from "./settings-store.js";
import {
  buildVisualReferenceMatcher,
  loadVisualReferenceManifest,
} from "./visual-matching.js";
import {
  buildEasterEggMatcher,
  loadEasterEggPhotoManifest,
} from "./easter-egg-matching.js";
import {
  createSetupCommandHandler,
  registerSetupCommandForGuild,
  registerSetupCommands,
} from "./setup-command.js";
import { handleDetectionFeedback } from "./detection-feedback.js";
import { handleSpamReportMessage } from "./spam-report.js";
import { AnalyticsStore } from "./analytics.js";

const config = loadConfig();
const ocrService = new OcrService();
const settingsStore = new SettingsStore(resolve("data/settings.json"));
const analyticsStore = new AnalyticsStore(
  resolve("data/analytics.json"),
  config.sendFeedback,
);
await settingsStore.load();
await analyticsStore.load();

const visualReferenceHashes = await loadVisualReferenceManifest(
  config.visualReferenceManifestPath,
);
const visualMatcher = visualReferenceHashes.length > 0
  ? await buildVisualReferenceMatcher(
      visualReferenceHashes,
      config.visualMatchThreshold,
      { maxImagePixels: config.maxImagePixels },
  )
  : null;
const easterEggReferences = await loadEasterEggPhotoManifest(
  config.easterEggPhotoManifestPath,
);
const easterEggMatcher = easterEggReferences.length > 0
  ? await buildEasterEggMatcher(
      easterEggReferences,
      0,
      { maxImagePixels: config.maxImagePixels },
    )
  : null;

if (visualReferenceHashes.length === 0) {
  console.warn(
    `[Visual matching] No reference hashes found at ${config.visualReferenceManifestPath}.`,
  );
} else if (visualReferenceHashes.length > 0) {
  console.log(
    `[Visual matching] Loaded ${visualReferenceHashes.length} reference hash(es).`,
  );
}

if (easterEggReferences.length === 0) {
  console.warn(
    `[Easter eggs] No hash signatures found at ${config.easterEggPhotoManifestPath}.`,
  );
} else {
  console.log(
    `[Easter eggs] Loaded ${easterEggReferences.length} hash signature(s).`,
  );
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.AutoModerationExecution,
  ],
});
const autoModeratedMessageIds = new Map();
const autoModerationMessageTtlMs = 60_000;
let autoModerationEventsSinceCleanup = 0;

function markAutoModeratedMessage(messageId) {
  if (!messageId) return;

  const now = Date.now();
  autoModerationEventsSinceCleanup += 1;
  if (autoModerationEventsSinceCleanup >= 256) {
    for (const [id, expiresAt] of autoModeratedMessageIds) {
      if (expiresAt <= now) autoModeratedMessageIds.delete(id);
    }
    autoModerationEventsSinceCleanup = 0;
  }
  autoModeratedMessageIds.set(messageId, now + autoModerationMessageTtlMs);
}

function wasAutoModeratedMessage(messageId) {
  const expiresAt = autoModeratedMessageIds.get(messageId);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    autoModeratedMessageIds.delete(messageId);
    return false;
  }
  return true;
}

const handleMessage = createMessageHandler({
  client,
  config,
  ocrService,
  settingsStore,
  visualMatcher,
  easterEggMatcher,
  maliciousGuildIds: MALICIOUS_GUILD_IDS,
  nsfwServerKeywords: NSFW_SERVER_KEYWORDS,
  analytics: analyticsStore,
  wasAutoModeratedMessage,
});
const handleSetupCommand = createSetupCommandHandler({
  settingsStore,
  config,
  analytics: analyticsStore,
});

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`Bot connected as ${readyClient.user.tag}.`);
  readyClient.user.setPresence({
    activities: [{ name: "Protecting this server", type: ActivityType.Watching }],
    status: "online",
  });

  try {
    await registerSetupCommands(readyClient);
    console.log("Setup commands registered.");
  } catch (error) {
    console.error("[Discord] Could not register setup commands:", error);
  }
});

client.on(Events.GuildCreate, (guild) => {
  void registerSetupCommandForGuild(guild).catch((error) => {
    console.error(
      `[Discord] Could not register setup commands in guild ${guild.id}:`,
      error,
    );
  });
});

client.on(Events.MessageCreate, (message) => {
  void handleSpamReportMessage(message, config, analyticsStore).catch((error) => console.error("[Spam report] Failed:", error));
  void handleMessage(message).catch((error) => {
    console.error(
      `[Moderation] Failed to process message ${message.id}:`,
      error,
    );
  });
});

client.on(Events.MessageUpdate, (_oldMessage, newMessage) => {
  void handleMessage(newMessage).catch((error) => {
    console.error(
      `[Moderation] Failed to process updated message ${newMessage.id}:`,
      error,
    );
  });
});

client.on(Events.AutoModerationActionExecution, (execution) => {
  markAutoModeratedMessage(execution.messageId);
});

client.on(Events.InteractionCreate, (interaction) => {
  if (interaction.isButton() && interaction.customId.startsWith("detection-feedback:")) {
    void handleDetectionFeedback(interaction, config, analyticsStore).catch((error) => {
      console.error("[Detection feedback] Failed to process feedback:", error);
      if (!interaction.replied && !interaction.deferred) {
        void interaction.reply({ content: "No se pudo enviar el feedback.", ephemeral: true });
      }
    });
    return;
  }
  void handleSetupCommand(interaction).catch((error) => {
    console.error("[Discord] Failed to process setup command:", error);

    const response = {
      content: t(resolveLocale(interaction), "setup", "configError"),
      flags: MessageFlags.Ephemeral,
    };

    if (interaction.replied || interaction.deferred) {
      void interaction.followUp(response);
    } else if (interaction.isRepliable()) {
      void interaction.reply(response);
    }
  });
});

client.on(Events.Error, (error) => {
  console.error("[Discord] Client error:", error);
});

async function shutdown(signal) {
  console.log(`Received ${signal}. Shutting down...`);
  client.destroy();
  await analyticsStore.flush();
  await ocrService.terminate();
  process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

await client.login(config.discordToken);
