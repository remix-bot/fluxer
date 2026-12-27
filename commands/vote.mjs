/**
 * @module commands/vote
 * @description View voting info, check your vote status, or browse voter lists for a server/bot on FluxerList.
 */

import { CommandBuilder } from "../src/commands/index.mjs";
import { EmbedBuilder } from "@fluxerjs/core";
import { getGlobalColor } from "../src/ui/index.mjs";
import { Utils } from "../src/utils/Utils.mjs";
import { FLUXERLIST, buildVoteLink } from "../src/utils/API.mjs";
import { ERROR_COLOR, EMOJI_REMOVE_TIMEOUT } from "../src/utils/UI.mjs";
import { logger } from "../src/core/Logger.mjs";

/** @type {CommandBuilder} @description Command definition for the vote command. */
export const command = new CommandBuilder()
  .setName("vote")
  .setDescription("View voting info or check your vote status on FluxerList", "commands.vote")
  .setCategory("util")
  .addAliases("voters")
  .addChoiceOption(o =>
    o.setName("action")
      .setDescription("The action to perform: info, check, voters, bumps", "options.vote.action")
      .addChoices("info", "check", "voters", "bumps")
      .setRequired(false)
  )
  .addChoiceOption(o =>
    o.setName("type")
      .setDescription("Resource type: server or bot", "options.vote.type")
      .addChoices("server", "bot")
      .setRequired(false)
  )
  .addStringOption(o =>
    o.setName("id")
      .setDescription("The server or bot ID or slug (uses config default if not provided)")
      .setRequired(false)
  )
  .addNumberOption(o =>
    o.setName("page")
      .setDescription("Page number for voter list pagination")
      .setRequired(false)
  );

/**
 * @private
 * Build an error embed when FluxerList is not configured.
 * @param {Function} t - Translation function.
 * @param {string} guildId - The guild ID for localization.
 * @returns {object} Embed payload.
 */
function notConfigured(t, guildId) {
  return {
    embeds: [new EmbedBuilder()
      .setColor(ERROR_COLOR)
      .setAuthor({ name: t(guildId, "responses.vote.voteAuthor") })
      .setTitle(t(guildId, "responses.vote.notConfiguredTitle"))
      .setDescription(t(guildId, "responses.vote.notConfigured"))
      .setFooter({ text: t(guildId, "responses.vote.voteFooterHint", { prefix: "%" }) })]
  };
}

/**
 * @private
 * Build an error embed when no resource ID is available for the vote lookup.
 * @param {string} type - The resource type ("server" or "bot").
 * @param {string} prefix - The guild command prefix.
 * @param {Function} t - Translation function.
 * @param {string} guildId - The guild ID for localization.
 * @returns {object} Embed payload.
 */
function noResourceId(type, prefix, t, guildId) {
  return {
    embeds: [new EmbedBuilder()
      .setColor(ERROR_COLOR)
      .setAuthor({ name: t(guildId, "responses.vote.voteAuthor") })
      .setTitle(t(guildId, "responses.vote.noResourceIdTitle"))
      .setDescription(t(guildId, "responses.vote.noResourceId", { type, prefix }))
      .setFooter({ text: t(guildId, "responses.vote.voteFooterHint", { prefix }) })]
  };
}

/**
 * @private
 * Build a paginated voters embed with ranked voter list.
 * @param {Array<object>} voters - Array of voter objects.
 * @param {number} total - Total number of voters across all pages.
 * @param {number} page - Current page number (1-based).
 * @param {number} limit - Voters per page.
 * @param {string} type - Resource type ("server" or "bot").
 * @param {string} resourceId - The server or bot ID.
 * @param {boolean} [expired=false] - Whether navigation controls have expired.
 * @param {Function} t - Translation function.
 * @param {string} guildId - The guild ID for localization.
 * @returns {object} Embed payload.
 */
function buildVotersEmbed(voters, total, page, limit, type, resourceId, expired = false, t, guildId) {
  const totalPages = Math.max(1, Math.ceil(total / limit));

  const lines = voters.map((v, i) => {
    const rank = (page - 1) * limit + i + 1;
    const num = String(rank).padStart(2, " ");
    const username = v.username || t(guildId, "responses.vote.unknownUser", { id: v.fluxerId });
    const dateStr = v.votedAt
      ? new Date(v.votedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
      : t(guildId, "responses.vote.unknownDate");
    return `\`${num}.\` **${username}** — ${t(guildId, "responses.vote.votedDate", { date: dateStr })}`;
  });

  const desc = lines.length > 0
    ? lines.join("\n").slice(0, 4096)
    : t(guildId, "responses.vote.noVotersOnPage");

  const title = type === "server" ? t(guildId, "responses.vote.serverVoters") : t(guildId, "responses.vote.botVoters");
  const footerText = expired
    ? t(guildId, "responses.vote.controlsExpired")
    : totalPages > 1
      ? t(guildId, "responses.vote.pageInfo", { page, totalPages, total: Utils.formatNumber(total) })
      : t(guildId, "responses.vote.voterTotal", { total: Utils.formatNumber(total) });

  const embed = new EmbedBuilder()
    .setColor(getGlobalColor())
    .setAuthor({ name: t(guildId, "responses.vote.voteVotersAuthor") })
    .setTitle(`${title}`)
    .setDescription(desc)
    .setFooter({ text: footerText });

  return { embeds: [embed] };
}

/**
 * @async
 * Run handler for the vote command.
 * Handles info, check, and voters subcommands with optional pagination.
 * @param {object} msg - The command message wrapper.
 * @param {object} data - Parsed command data containing action, type, id, and page options.
 * @returns {Promise<void>}
 */
export async function run(msg, data) {
  const fluxerlist = this.fluxerlist;
  const prefix = this.handler.getPrefix(msg.message?.guildId);
  const action = data.get("action")?.value ?? "info";
  const type = data.get("type")?.value ?? "bot";
  const resourceId = data.get("id")?.value || null;
  const page = data.get("page")?.value ?? 1;
  const t = this.locale?.translate?.bind(this.locale);
  const guildId = msg.message?.guildId;

  switch (action) {
    case "info": {
      const resolvedType = type || "bot";
      const id = resourceId || (resolvedType === "server" ? fluxerlist?.serverId : fluxerlist?.botId);

      if (!id) {
        return msg.reply({
          embeds: [new EmbedBuilder()
            .setColor(getGlobalColor())
            .setAuthor({ name: this.t(msg, "responses.vote.voteAuthor") })
            .setTitle(this.t(msg, "responses.vote.infoTitle"))
            .setDescription(this.t(msg, "responses.vote.infoDescription", { siteUrl: FLUXERLIST.SITE_URL, prefix }))
            .setFooter({ text: this.t(msg, "responses.vote.voteFooterHint", { prefix }) })]
        });
      }

      const slug = resourceId || (resolvedType === "server" ? fluxerlist?.serverSlug : fluxerlist?.botSlug);
      const voteUrl = slug ? buildVoteLink(resolvedType, slug) : null;

      const descLines = [
        this.t(msg, "responses.vote.supportDesc", { type: resolvedType }),
        ``,
      ];

      if (voteUrl) {
        descLines.push(this.t(msg, "responses.vote.voteLink", { url: voteUrl }), ``);
      } else {
        descLines.push(this.t(msg, "responses.vote.findLink", { siteUrl: FLUXERLIST.SITE_URL, type: resolvedType }), ``);
      }

      descLines.push(this.t(msg, "responses.vote.helpGrow", { type: resolvedType }));

      const embed = new EmbedBuilder()
        .setColor(getGlobalColor())
        .setAuthor({ name: this.t(msg, "responses.vote.voteAuthor") })
        .setTitle(this.t(msg, "responses.vote.voteTitle"))
        .setDescription(descLines.join("\n"))
        .setFooter({ text: this.t(msg, "responses.vote.voteFooterHint", { prefix }) });

      return msg.reply({ embeds: [embed] });
    }

    case "check": {
      if (!fluxerlist || !fluxerlist.enabled) return msg.reply(notConfigured(t, guildId));

      const userId = msg.author?.id ?? msg.message?.author?.id;
      if (!userId) {
        return msg.reply({
          embeds: [new EmbedBuilder()
            .setColor(ERROR_COLOR)
            .setDescription(this.t(msg, "responses.vote.checkUnknown"))]
        });
      }

      const resolvedType = type || "bot";
      const voted = await fluxerlist.hasVoted(userId, resolvedType, resourceId);

      const embed = new EmbedBuilder()
        .setColor(getGlobalColor())
        .setAuthor({ name: this.t(msg, "responses.vote.voteCheckAuthor") })
        .setTitle(this.t(msg, "responses.vote.voteCheckTitle"));

      if (voted === null) {
        embed.setDescription(this.t(msg, "responses.vote.checkUnknown"));
      } else if (voted) {
        embed.setDescription(this.t(msg, "responses.vote.voteCheckYesDesc", { type: resolvedType }));
      } else {
        const slug = resourceId || (resolvedType === "server" ? fluxerlist.serverSlug : fluxerlist.botSlug);
        const voteUrl = slug ? buildVoteLink(resolvedType, slug) : FLUXERLIST.SITE_URL;
        embed.setDescription(this.t(msg, "responses.vote.voteCheckNoDesc", { type: resolvedType, url: voteUrl }));
      }
      embed.setFooter({ text: this.t(msg, "responses.vote.voteCheckFooter", { prefix }) });
      return msg.reply({ embeds: [embed] });
    }

    case "voters": {
      if (!fluxerlist || !fluxerlist.enabled) return msg.reply(notConfigured(t, guildId));

      const resolvedType = type || "bot";
      const id = resourceId || (resolvedType === "server" ? fluxerlist.serverId : fluxerlist.botId);

      if (!id) return msg.reply(noResourceId(resolvedType, prefix, t, guildId));

      let voterData;
      try {
        voterData = await fluxerlist.getVoters(resolvedType, id, { page, limit: 20 });
      } catch (err) {
        return msg.reply({
          embeds: [new EmbedBuilder()
            .setColor(ERROR_COLOR)
            .setDescription(this.t(msg, "responses.vote.fetchVotersFailed", { error: err.message }))]
        });
      }

      if (voterData.total === 0) {
        return msg.reply({
          embeds: [new EmbedBuilder()
            .setColor(getGlobalColor())
            .setAuthor({ name: this.t(msg, "responses.vote.voteVotersAuthor") })
            .setTitle(this.t(msg, "responses.vote.noVotersTitle"))
            .setDescription(this.t(msg, "responses.vote.noVotersYet", { type: resolvedType }))
            .setFooter({ text: this.t(msg, "responses.vote.voteFooterHint", { prefix }) })]
        });
      }

      const totalPages = Math.max(1, Math.ceil(voterData.total / 20));

      if (totalPages <= 1) {
        const embed = buildVotersEmbed(voterData.voters, voterData.total, voterData.page, 20, resolvedType, id, false, t, guildId);
        return msg.reply(embed);
      }

      let currentPage = voterData.page;

      /**
       * @private
       * Build a voter page embed from fetched voter data.
       * @param {number} pageIdx - Page number (1-based).
       * @param {object} data - Voter data from FluxerList API.
       * @param {boolean} [expired=false] - Whether controls have expired.
       * @returns {object} Embed payload.
       */
      const buildPage = (pageIdx, data, expired = false) => {
        return buildVotersEmbed(data.voters, data.total, pageIdx, 20, resolvedType, id, expired, t, guildId);
      };

      const replyMsg = await msg.reply(buildPage(currentPage, voterData));
      if (!replyMsg?.message) return;

      const navEmojis = ["◀️", "▶️", "❌"];
      for (const emoji of navEmojis) {
        await replyMsg.message.react(emoji).catch(() => {});
      }

      /**
       * @private
       * Remove all navigation reactions from the voter list message.
       * @returns {Promise<void>}
       */
      const clearReactions = async () => {
        try {
          await replyMsg.message.removeAllReactions();
        } catch {
          for (const emoji of navEmojis) {
            try { await replyMsg.message.removeReaction(emoji); } catch(e) { logger.warn("[Vote] Error:", e?.message); }
          }
        }
      };

      let emojiTimeout = null;
      /**
       * @private
       * Reset the emoji removal timeout timer for the voter pagination session.
       * @returns {void}
       */
      const resetTimer = () => {
        clearTimeout(emojiTimeout);
        emojiTimeout = setTimeout(async () => {
          unobserve?.();
          await clearReactions();
          await replyMsg.edit(buildPage(currentPage, voterData, true)).catch(() => {});
        }, EMOJI_REMOVE_TIMEOUT);
      };

      const unobserve = replyMsg.onReaction(navEmojis, async (e) => {
        if (e.emoji_id === "❌") {
          clearTimeout(emojiTimeout);
          unobserve?.();
          await replyMsg.message.delete().catch(() => {});
          return;
        }

        resetTimer();

        if (e.emoji_id === "◀️") {
          currentPage = currentPage > 1 ? currentPage - 1 : totalPages;
        } else if (e.emoji_id === "▶️") {
          currentPage = currentPage < totalPages ? currentPage + 1 : 1;
        }

        try {
          voterData = await fluxerlist.getVoters(resolvedType, id, { page: currentPage, limit: 20 });
        } catch (e) {
          logger.warn("[Vote] Re-fetch failed for page " + currentPage + ":", e?.message);
        }

        if (!voterData) return;
        await replyMsg.edit(buildPage(currentPage, voterData)).catch(() => {});
      });

      resetTimer();
      break;
    }

    case "bumps": {
      if (!fluxerlist || !fluxerlist.enabled) return msg.reply(notConfigured(t, guildId));

      const id = resourceId || fluxerlist.serverId;
      if (!id) return msg.reply(noResourceId("server", prefix, t, guildId));

      let bumpData;
      try {
        bumpData = await fluxerlist.getServerBumps({ id });
      } catch (err) {
        return msg.reply({
          embeds: [new EmbedBuilder()
            .setColor(ERROR_COLOR)
            .setDescription(this.t(msg, "responses.vote.bumpsFetchFailed", { error: err.message }))]
        });
      }

      const totalBumps = Number(bumpData?.totalBumps) || 0;
      const streak = Number(bumpData?.streak) || 0;
      const canBumpAtMs = bumpData?.canBumpAt ? Date.parse(bumpData.canBumpAt) : NaN;
      const bumpStatus = Number.isFinite(canBumpAtMs)
        ? (canBumpAtMs <= Date.now()
            ? this.t(msg, "responses.vote.bumpsReadyNow")
            : this.t(msg, "responses.vote.bumpsNextAt", { time: `<t:${Math.floor(canBumpAtMs / 1000)}:R>` }))
        : "—";

      const history = Array.isArray(bumpData?.history) ? bumpData.history.slice(0, 5) : [];
      const historyLines = history.length > 0
        ? history.map(h => {
            const name = h?.username || (h?.fluxerId ? `<@${h.fluxerId}>` : "Unknown");
            const ts = h?.bumpedAt ? Date.parse(h.bumpedAt) : NaN;
            return Number.isFinite(ts)
              ? `• **${name}** — <t:${Math.floor(ts / 1000)}:R>`
              : `• **${name}**`;
          })
        : [this.t(msg, "responses.vote.bumpsNoneYet")];

      const embed = new EmbedBuilder()
        .setColor(getGlobalColor())
        .setAuthor({ name: this.t(msg, "responses.vote.bumpsAuthor") })
        .setTitle(this.t(msg, "responses.vote.bumpsTitle"))
        .setDescription([
          `**${this.t(msg, "responses.vote.bumpsStatusLabel")}:** ${bumpStatus}`,
          `**${this.t(msg, "responses.vote.bumpsTotalLabel")}:** \`${Utils.formatNumber(totalBumps)}\``,
          `**${this.t(msg, "responses.vote.bumpsStreakLabel")}:** \`${streak}\``,
          ``,
          `**${this.t(msg, "responses.vote.bumpsRecentTitle")}**`,
          ...historyLines,
        ].join("\n"))
        .setFooter({ text: this.t(msg, "responses.vote.bumpsFooter", { prefix }) });

      return msg.reply({ embeds: [embed] });
    }

    default:
      return msg.reply({
        embeds: [new EmbedBuilder()
          .setColor(getGlobalColor())
          .setAuthor({ name: this.t(msg, "responses.vote.voteAuthor") })
          .setTitle(this.t(msg, "responses.vote.defaultTitle"))
          .setDescription([
            this.t(msg, "responses.vote.defaultCommandsTitle"),
            "",
            this.t(msg, "responses.vote.defaultCommandsList", { prefix }),
            "",
            this.t(msg, "responses.vote.optionsTitle"),
            this.t(msg, "responses.vote.optionsList", { prefix }),
          ].join("\n"))
          .setFooter({ text: this.t(msg, "responses.vote.voteFooterHint", { prefix }) })]
      });
  }
}
