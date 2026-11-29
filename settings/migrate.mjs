/**
 * @module settings/migrate
 * @description One-shot migration script that copies all server settings from one
 * RemoteSettingsManager instance to another (e.g. between databases or bot IDs).
 * Reads `config.json` for MySQL credentials and runs once on the "ready" event.
 */

import { RemoteSettingsManager } from "../src/db/Settings.mjs";
import fs from "node:fs";
import { logger } from "../src/core/Logger.mjs";

const configPath = process.env.CONFIG_PATH || new URL("../config.json", import.meta.url);
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

const botId = config.botId ?? null;

const sm = new RemoteSettingsManager(config.mysql, "./storage/defaults.json", botId);
const rsm = new RemoteSettingsManager(config.mysql, "./storage/defaults.json", botId);

let migrationStarted = false;

sm.on("ready", async () => {
  if (migrationStarted) return;
  migrationStarted = true;

  const servers = [...sm.guilds.entries()];

  if (!rsm.guilds.size) {
    await new Promise(resolve => rsm.on("ready", resolve));
  }

  for (const [id, s] of servers) {
    logger.settings("[migrate] Processing server:", id);
    if (rsm.hasServer(id)) {
      await rsm.remoteSave(s);
      continue;
    }
    await rsm.create(id, s);
  }
  process.exit(0);
});
