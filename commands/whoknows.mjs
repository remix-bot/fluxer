/**
 * @module commands/whoknows
 * @description Native listening analytics command replacing Last.fm:
 * who-knows (artist & track), server crowns, top artists, DJ leaderboard, and recent plays.
 * Powered 100% by Remix's own MySQL GuildStats engine (zero external/paid APIs).
 */

import { CommandBuilder } from "../src/commands/index.mjs";
import { EmbedBuilder } from "@fluxerjs/core";
import { GuildStats } from "../src/music/GuildStats.mjs";
import { cleanId, Utils } from "../src/utils/Utils.mjs";
import { getGlobalColor, getMessageGuildId } from "../src/ui/index.mjs";

const MEDALS = ["🥇", "🥈", "🥉", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];

/** @type {CommandBuilder} */
export const command = new CommandBuilder()
  .setName("whoknows")
  .setDescription("See top listeners, artist crowns, top artists, DJ leaderboard, or recent plays from Remix stats.", "commands.whoknows")
  .addAliases("wk", "wka", "wkt", "crowns", "topartists", "djlb", "recent")
  .setCategory("music")
  .addTextOption((o) =>
    o
      .setName("query")
      .setDescription("Artist/song name, or subcommand: track, crowns, artists, dj, recent.", "options.whoknows.query")
      .setRequired(false)
  );

/**
 * Parse timeframe keyword from a token list.
 * @private
 * @param {string[]} tokens
 * @returns {string}
 */
function parseTimeframe(tokens) {
  for (const raw of tokens) {
    const t = raw.toLowerCase();
    if (t === "day" || t === "today" || t === "24h" || t === "d") return "day";
    if (t === "week" || t === "7d" || t === "w") return "week";
    if (t === "month" || t === "30d" || t === "m") return "month";
    if (t === "year" || t === "365d" || t === "y") return "year";
    if (t === "all" || t === "alltime" || t === "total") return "all";
    if (t === "global" || t === "network") return "global";
  }
  return "month";
}

/**
 * Resolve the currently playing track for the guild if any.
 * @private
 * @param {object} ctx
 * @param {string} guildId
 * @returns {object|null}
 */
function getCurrentTrackForGuild(ctx, guildId) {
  const guildPlayers = ctx?.players?.getGuildPlayers?.(guildId) ?? [];
  for (const [, player] of guildPlayers) {
    const cur = player?.queue?.getCurrent?.();
    if (cur) return cur;
  }
  return null;
}

/**
 * Run handler for the native whoknows / crowns / topartists / djlb / recent command.
 * @param {object} message
 * @param {object} [data]
 * @returns {Promise<void>}
 */
export async function run(message, data) {
  const guildId = cleanId(getMessageGuildId(message));
  const prefix = this.handler.getPrefix(guildId) || "%";

  const fullContent = (message.message?.content || message.content || "").trim();
  const firstWord = (fullContent.split(/\s+/)[0] || "").toLowerCase();
  const invoked = firstWord.startsWith(prefix.toLowerCase())
    ? firstWord.slice(prefix.length)
    : firstWord.replace(/^[^\w]+/, "");

  const rawArg = (
    data?.get?.("query")?.value ??
    fullContent.split(/\s+/).slice(1).join(" ")
  ).trim();
  const tokens = rawArg.split(/\s+/).filter(Boolean);
  const firstArg = (tokens[0] || "").toLowerCase();

  const playsLabel = this.t(message, "responses.top.plays");

  /* Determine sub-mode from alias used or first argument */
  let mode = "artist";
  let argText = rawArg;
  if (invoked === "crowns" || firstArg === "crowns" || firstArg === "crown") {
    mode = "crowns";
    argText = firstArg === "crowns" || firstArg === "crown" ? tokens.slice(1).join(" ") : rawArg;
  } else if (invoked === "wkt" || firstArg === "track" || firstArg === "song") {
    mode = "track";
    argText = firstArg === "track" || firstArg === "song" ? tokens.slice(1).join(" ") : rawArg;
  } else if (invoked === "topartists" || firstArg === "artists" || firstArg === "artist-chart") {
    mode = "artists";
    argText = firstArg === "artists" || firstArg === "artist-chart" ? tokens.slice(1).join(" ") : rawArg;
  } else if (invoked === "djlb" || firstArg === "dj" || firstArg === "djs" || firstArg === "listeners") {
    mode = "dj";
    argText = (firstArg === "dj" || firstArg === "djs" || firstArg === "listeners") ? tokens.slice(1).join(" ") : rawArg;
  } else if (invoked === "recent" || firstArg === "recent" || firstArg === "history") {
    mode = "recent";
    argText = (firstArg === "recent" || firstArg === "history") ? tokens.slice(1).join(" ") : rawArg;
  }

  /* 1. Server Crowns leaderboard */
  if (mode === "crowns") {
    const crowns = await GuildStats.getServerCrowns(guildId, 10);
    if (!crowns.length) {
      return message.reply({
        embeds: [new EmbedBuilder()
          .setColor(getGlobalColor())
          .setAuthor({ name: `👑 ${this.t(message, "responses.whoknows.crownsAuthor")}` })
          .setTitle(this.t(message, "responses.whoknows.crownsTitle"))
          .setDescription(this.t(message, "responses.top.noData", { prefix }))
          .setFooter({ text: this.t(message, "responses.whoknows.footer", { prefix }) })]
      });
    }
    const lines = crowns.map((c, i) => {
      const sample = c.topArtists.length ? ` — *${c.topArtists.map(a => Utils.truncate(a, 18)).join(", ")}*` : "";
      return `${MEDALS[i] || "•"} <@${c.userId}> — **${c.crowns}** 👑${sample}`;
    });
    return message.reply({
      embeds: [new EmbedBuilder()
        .setColor(getGlobalColor())
        .setAuthor({ name: `👑 ${this.t(message, "responses.whoknows.crownsAuthor")}` })
        .setTitle(this.t(message, "responses.whoknows.crownsTitle"))
        .setDescription(lines.join("\n"))
        .setFooter({ text: this.t(message, "responses.whoknows.footer", { prefix }) })]
    });
  }

  /* 2. Top Artists leaderboard */
  if (mode === "artists") {
    const argTokens = argText.split(/\s+/).filter(Boolean);
    const timeframe = argTokens.length ? parseTimeframe(argTokens) : "month";
    const isGlobal = timeframe === "global";
    const artists = await GuildStats.getTopArtists(isGlobal ? "global" : guildId, timeframe, 10);
    if (!artists.length) {
      return message.reply({
        embeds: [new EmbedBuilder()
          .setColor(getGlobalColor())
          .setAuthor({ name: `🎤 ${this.t(message, "responses.whoknows.artistsAuthor")}` })
          .setTitle(this.t(message, "responses.whoknows.artistsTitle"))
          .setDescription(this.t(message, "responses.top.noData", { prefix }))
          .setFooter({ text: this.t(message, "responses.whoknows.footer", { prefix }) })]
      });
    }
    const lines = artists.map((a, i) =>
      `${MEDALS[i] || "•"} **${Utils.truncate(a.artist, 32)}** — \`${Utils.formatNumber(a.count)} ${playsLabel}\``
    );
    return message.reply({
      embeds: [new EmbedBuilder()
        .setColor(getGlobalColor())
        .setAuthor({ name: isGlobal ? `🌐 ${this.t(message, "responses.whoknows.artistsGlobalAuthor")}` : `🎤 ${this.t(message, "responses.whoknows.artistsAuthor")}` })
        .setTitle(this.t(message, "responses.whoknows.artistsTitle"))
        .setDescription(lines.join("\n"))
        .setFooter({ text: this.t(message, "responses.whoknows.footer", { prefix }) })]
    });
  }

  /* 3. Server DJ / Listeners leaderboard */
  if (mode === "dj") {
    const argTokens = argText.split(/\s+/).filter(Boolean);
    const timeframe = argTokens.length ? parseTimeframe(argTokens) : "all";
    const djs = await GuildStats.getListenerLeaderboard(guildId, timeframe === "global" ? "all" : timeframe, 10);
    if (!djs.length) {
      return message.reply({
        embeds: [new EmbedBuilder()
          .setColor(getGlobalColor())
          .setAuthor({ name: `🎧 ${this.t(message, "responses.whoknows.djAuthor")}` })
          .setTitle(this.t(message, "responses.whoknows.djTitle"))
          .setDescription(this.t(message, "responses.top.noData", { prefix }))
          .setFooter({ text: this.t(message, "responses.whoknows.footer", { prefix }) })]
      });
    }
    const lines = djs.map((d, i) =>
      `${MEDALS[i] || "•"} <@${d.userId}> — \`${Utils.formatNumber(d.count)} ${playsLabel}\` • **${d.totalHours}h**`
    );
    return message.reply({
      embeds: [new EmbedBuilder()
        .setColor(getGlobalColor())
        .setAuthor({ name: `🎧 ${this.t(message, "responses.whoknows.djAuthor")}` })
        .setTitle(this.t(message, "responses.whoknows.djTitle"))
        .setDescription(lines.join("\n"))
        .setFooter({ text: this.t(message, "responses.whoknows.footer", { prefix }) })]
    });
  }

  /* 4. Recent tracks (guild or mentioned user) */
  if (mode === "recent") {
    const mentionMatch = argText.match(/<@!?(\d+)>/) || argText.match(/\b(\d{17,20})\b/);
    const filterUserId = mentionMatch?.[1] ? cleanId(mentionMatch[1]) : null;
    const recent = await GuildStats.getRecentTracks(guildId, filterUserId, 10);
    if (!recent.length) {
      return message.reply({
        embeds: [new EmbedBuilder()
          .setColor(getGlobalColor())
          .setAuthor({ name: `🕒 ${this.t(message, "responses.whoknows.recentAuthor")}` })
          .setTitle(this.t(message, "responses.whoknows.recentTitle"))
          .setDescription(this.t(message, "responses.top.noData", { prefix }))
          .setFooter({ text: this.t(message, "responses.whoknows.footer", { prefix }) })]
      });
    }
    const lines = recent.map((r, i) => {
      const ts = `<t:${Math.floor((r.playedAt || Date.now()) / 1000)}:R>`;
      const who = r.userId && r.userId !== "system" ? ` • <@${r.userId}>` : "";
      return `\`${i + 1}.\` **${Utils.truncate(r.title, 34)}** — *${Utils.truncate(r.artist, 22)}* (${ts})${who}`;
    });
    return message.reply({
      embeds: [new EmbedBuilder()
        .setColor(getGlobalColor())
        .setAuthor({ name: `🕒 ${this.t(message, "responses.whoknows.recentAuthor")}` })
        .setTitle(filterUserId ? `<@${filterUserId}> — ${this.t(message, "responses.whoknows.recentTitle")}` : this.t(message, "responses.whoknows.recentTitle"))
        .setDescription(lines.join("\n"))
        .setFooter({ text: this.t(message, "responses.whoknows.footer", { prefix }) })]
    });
  }

  /* 5. WhoKnows Track */
  if (mode === "track") {
    let query = argText.trim();
    if (!query) {
      const cur = getCurrentTrackForGuild(this, guildId);
      query = cur?.requestedTitle || cur?.title || "";
    }
    if (!query) {
      return message.reply({
        embeds: [new EmbedBuilder()
          .setColor(getGlobalColor())
          .setAuthor({ name: `🎵 ${this.t(message, "responses.whoknows.trackAuthor")}` })
          .setDescription(this.t(message, "responses.whoknows.noQuery", { prefix }))]
      });
    }
    const res = await GuildStats.getWhoKnowsTrack(guildId, query, 10);
    if (!res || !res.listeners.length) {
      return message.reply({
        embeds: [new EmbedBuilder()
          .setColor(getGlobalColor())
          .setAuthor({ name: `🎵 ${this.t(message, "responses.whoknows.trackAuthor")}` })
          .setDescription(this.t(message, "responses.whoknows.noMatches", { query }))]
      });
    }
    const lines = res.listeners.map((l, i) =>
      `${i === 0 ? "👑" : (MEDALS[i] || "•")} <@${l.userId}> — \`${Utils.formatNumber(l.count)} ${playsLabel}\``
    );
    return message.reply({
      embeds: [new EmbedBuilder()
        .setColor(getGlobalColor())
        .setAuthor({ name: `🎵 ${this.t(message, "responses.whoknows.trackAuthor")}` })
        .setTitle(`${Utils.truncate(res.title, 45)} — ${Utils.truncate(res.artist, 30)}`)
        .setDescription(lines.join("\n"))
        .setFooter({ text: this.t(message, "responses.whoknows.totalFooter", { total: Utils.formatNumber(res.totalPlays), prefix }) })]
    });
  }

  /* 6. Default: WhoKnows Artist */
  let artistQuery = argText.trim();
  if (!artistQuery) {
    const cur = getCurrentTrackForGuild(this, guildId);
    artistQuery = cur?.requestedArtist || cur?.artist || (typeof cur?.author === "object" ? cur.author?.name : cur?.author) || "";
  }
  if (!artistQuery) {
    return message.reply({
      embeds: [new EmbedBuilder()
        .setColor(getGlobalColor())
        .setAuthor({ name: `👑 ${this.t(message, "responses.whoknows.artistAuthor")}` })
        .setDescription(this.t(message, "responses.whoknows.noQuery", { prefix }))]
    });
  }

  const res = await GuildStats.getWhoKnowsArtist(guildId, artistQuery, 10);
  if (!res || !res.listeners.length) {
    return message.reply({
      embeds: [new EmbedBuilder()
        .setColor(getGlobalColor())
        .setAuthor({ name: `👑 ${this.t(message, "responses.whoknows.artistAuthor")}` })
        .setDescription(this.t(message, "responses.whoknows.noMatches", { query: artistQuery }))]
    });
  }

  const lines = res.listeners.map((l, i) =>
    `${i === 0 ? "👑" : (MEDALS[i] || "•")} <@${l.userId}> — \`${Utils.formatNumber(l.count)} ${playsLabel}\``
  );
  return message.reply({
    embeds: [new EmbedBuilder()
      .setColor(getGlobalColor())
      .setAuthor({ name: `👑 ${this.t(message, "responses.whoknows.artistAuthor")}` })
      .setTitle(Utils.truncate(res.artist, 60))
      .setDescription(lines.join("\n"))
      .setFooter({ text: this.t(message, "responses.whoknows.totalFooter", { total: Utils.formatNumber(res.totalPlays), prefix }) })]
  });
}
