/**
 * @module src/core/BotVoiceMixin
 * @description Channel & voice operations for the {@link Remix} bot class:
 * voice-channel resolution (checkVoiceChannels), 24/7 player spawning with
 * announcements, programmatic channel leave, shared-server listing, and
 * small translation/settings/pagination helpers.
 *
 * These methods are applied onto the Remix class prototype via
 * {@link applyMixins} — `this` is a Remix instance.
 */

import { EmbedBuilder } from "@fluxerjs/core";
import { getVoiceManager } from "@fluxerjs/voice";
import { getGlobalColor, PageBuilder } from "../ui/index.mjs";
import { cleanId } from "../utils/Utils.mjs";
import { remove247ChannelMode, isPlayerConnectionDead, detachPlayerFromManager, resolveChannelCached } from "../utils/Helpers247.mjs";
import { logger } from "./Logger.mjs";
import { Dashboard } from "../dashboard/Dashboard.mjs";

/**
 * @type {object}
 * @description Voice/channel mixin — applied to Remix.
 */
const BotVoiceMixin = {
  /**
   * Resolve the user's voice channel for a command invocation. Tries, in
   * order: the voice-state cache, the VoiceManager, guild voice states, a
   * cache scan, REST member fetch, and a raw REST member lookup.
   * @this {import('./Bot.mjs').Remix}
   * @param {object} message - Message wrapper.
   * @returns {Promise<{channelId: string|null, alreadyInVoice: boolean, hasHumans: boolean}>}
   */
  async _checkVoiceChannelsImpl(message) {
    const userId  = message?.author?.id   ?? message?.message?.author?.id;
    const guildId =
        message?.channel?.guildId ??
        message?.channel?.guild?.id ??
        message?.channel?.server_id ??
        message?.channel?.serverId ??
        message?.message?.guildId ??
        message?.message?.guild?.id ??
        message?.message?.channel?.guildId ??
        message?.message?.channel?.guild?.id ??
        message?.message?.channel?.server_id ??
        message?.message?.channel?.serverId;

    const _empty = { channelId: null, alreadyInVoice: false, hasHumans: false };

    if (!userId || !guildId) {
      logger.voice(`[checkVC] BAIL — missing userId or guildId`);
      return _empty;
    }

    const cleanGuild = cleanId(guildId);

    const makeResult = (channelId) => {
      const cId = cleanId(channelId);
      return {
        channelId: cId,
        alreadyInVoice: this.players.playerMap.has(cId),
        hasHumans: this.voiceCache.hasHumansInChannel(cleanGuild, cId),
      };
    };

    const seedCache = (channelId) => {
      if (!this.voiceCache.hasHumanUser(userId, cleanGuild)) {
        this.voiceCache.updateUser({ guildId: cleanGuild, userId, channelId, isBot: false });
      }
    };

    logger.voice(`[checkVC] userId=${userId} guildId=${guildId} cleanGuild=${cleanGuild}`);

    const observed = this.voiceCache.getUserLocation(cleanGuild, userId);
    if (observed && observed.channelId) {
      logger.voice(`[checkVC] HIT voiceCache → ${observed.channelId}`);
      return makeResult(observed.channelId);
    }

    try {
      const vm = getVoiceManager(this.client);
      const channelId = vm?.getVoiceChannelId?.(guildId, userId) ?? vm?.getVoiceChannelId?.(cleanGuild, userId);
      logger.voice(`[checkVC] vm.getVoiceChannelId → ${channelId}`);
      if (channelId) {
        seedCache(channelId);
        return makeResult(channelId);
      }
      if (vm && typeof vm.listParticipantsInChannel === "function") {
        const cleanUser = cleanId(userId);
        for (const ch of (this.client?.channels?.values?.() ?? [])) {
          const chGuild = cleanId(ch.guildId ?? ch.guild?.id ?? ch.server_id ?? ch.serverId);
          if (chGuild !== cleanGuild) continue;
          if (ch.type !== 2 && ch.type !== 13 && !ch.isStage?.() && !ch.isVoiceBased?.()) continue;
          const participants = vm.listParticipantsInChannel(cleanGuild, ch.id) ?? [];
          if (participants.some(pId => cleanId(pId) === cleanUser)) {
            logger.voice(`[checkVC] HIT vm.listParticipantsInChannel → ${ch.id}`);
            seedCache(ch.id);
            return makeResult(ch.id);
          }
        }
      }
    } catch (e) { logger.voice(`[checkVC] vm error: ${e.message}`); }

    try {
      const guildPlayers = this.players?.getGuildPlayers?.(cleanGuild) ?? [];
      const cleanUser = cleanId(userId);
      for (const [chId, player] of guildPlayers) {
        const remote = player?._voiceConn?.room?.remoteParticipants;
        if (!remote) continue;
        for (const [, participant] of remote) {
          const ident = String(participant?.identity ?? "");
          const m = /^m:(\d+)$/.exec(ident) ?? /^user_(\d+)_/.exec(ident);
          const pUserId = cleanId(m?.[1] ?? ident);
          if (pUserId && pUserId === cleanUser) {
            logger.voice(`[checkVC] HIT LiveKit remoteParticipants → ${chId}`);
            seedCache(chId);
            return makeResult(chId);
          }
        }
      }
    } catch (e) { logger.voice(`[checkVC] LiveKit room error: ${e.message}`); }

    try {
      const guild = this.client.guilds.get(guildId) ?? this.client.guilds.get(cleanGuild);
      const voiceStates = guild?.voice_states ?? guild?.voiceStates ?? null;
      if (voiceStates) {
        const entries = Array.isArray(voiceStates)
            ? voiceStates
            : typeof voiceStates.values === "function"
                ? [...voiceStates.values()]
                : Object.values(voiceStates);
        for (const state of entries) {
          const sid = state?.userId ?? state?.user_id ?? state?.id;
          const sch = state?.channelId ?? state?.channel_id;
          if ((sid === userId || sid === cleanId(userId)) && sch) {
            logger.voice(`[checkVC] HIT guild.voice_states → ${sch}`);
            seedCache(sch);
            return makeResult(sch);
          }
        }
      }
    } catch (e) { logger.voice(`[checkVC] guild error: ${e.message}`); }

    try {
      const loc = this.voiceCache.getHumanUser(userId, cleanGuild);
      if (loc && loc.channelId) {
        logger.voice(`[checkVC] HIT voiceCache scan → ${loc.channelId}`);
        return makeResult(loc.channelId);
      }
    } catch (e) { logger.voice(`[checkVC] scan error: ${e.message}`); }

    try {
      const guildPlayers = this.players?.getGuildPlayers?.(cleanGuild) ?? [];
      const cleanUser = cleanId(userId);
      for (const [chId, player] of guildPlayers) {
        const remote = player?._voiceConn?.room?.remoteParticipants;
        if (!remote) continue;
        for (const [, participant] of remote) {
          const ident = String(participant?.identity ?? "");
          const m = /^m:(\d+)$/.exec(ident) ?? /^user_(\d+)_/.exec(ident);
          const pUserId = cleanId(m?.[1] ?? ident);
          if (pUserId && pUserId === cleanUser) {
            logger.voice(`[checkVC] HIT LiveKit remoteParticipants → ${chId}`);
            seedCache(chId);
            return makeResult(chId);
          }
        }
      }
    } catch (e) { logger.voice(`[checkVC] LiveKit room error: ${e.message}`); }

    try {
      const guild = this.client.guilds.get(guildId) ?? this.client.guilds.get(cleanGuild);
      if (guild && typeof guild.fetchMember === "function") {
        logger.voice(`[checkVC] Trying REST fetchMember fallback for user ${userId}`);
        const member = await guild.fetchMember(userId);
        const voiceState = member?.voice ?? member?.voiceState ?? null;
        const restChannelId = voiceState?.channelId ?? voiceState?.channel_id ?? null;
        if (restChannelId) {
          logger.voice(`[checkVC] HIT REST member.voice → ${restChannelId}`);
          seedCache(restChannelId);
          return makeResult(restChannelId);
        }
      }
    } catch (e) { logger.voice(`[checkVC] REST fallback error: ${e.message}`); }

    try {
      const guildPlayers = this.players?.getGuildPlayers?.(cleanGuild) ?? [];
      const cleanUser = cleanId(userId);
      for (const [chId, player] of guildPlayers) {
        const remote = player?._voiceConn?.room?.remoteParticipants;
        if (!remote) continue;
        for (const [, participant] of remote) {
          const ident = String(participant?.identity ?? "");
          const m = /^m:(\d+)$/.exec(ident) ?? /^user_(\d+)_/.exec(ident);
          const pUserId = cleanId(m?.[1] ?? ident);
          if (pUserId && pUserId === cleanUser) {
            logger.voice(`[checkVC] HIT LiveKit remoteParticipants → ${chId}`);
            seedCache(chId);
            return makeResult(chId);
          }
        }
      }
    } catch (e) { logger.voice(`[checkVC] LiveKit room error: ${e.message}`); }

    try {
      const guild = this.client.guilds.get(guildId) ?? this.client.guilds.get(cleanGuild);
      if (guild && typeof this.client.rest?.get === "function") {
        logger.voice(`[checkVC] Trying raw REST /guilds/${cleanGuild}/members/${userId}`);
        const memberData = await this.client.rest.get(`/guilds/${cleanGuild}/members/${userId}`);
        const restChannelId = memberData?.voice_state?.channel_id ?? memberData?.channel_id ?? null;
        if (restChannelId) {
          logger.voice(`[checkVC] HIT raw REST → ${restChannelId}`);
          seedCache(restChannelId);
          return makeResult(restChannelId);
        }
      }
    } catch (e) { logger.voice(`[checkVC] raw REST error: ${e.message}`); }

    try {
      const activeStages = [];
      for (const ch of (this.client?.channels?.values?.() ?? [])) {
        const chGuild = cleanId(ch.guildId ?? ch.guild?.id ?? ch.server_id ?? ch.serverId);
        if (chGuild !== cleanGuild) continue;
        if (ch.type !== 13 && !ch.isStage?.()) continue;
        const c = ch.counts;
        const total = c ? ((c.speakers ?? 0) + (c.audience ?? 0) + (c.raisedHand ?? 0)) : 0;
        if (total > 0 || ch.isLive) {
          activeStages.push(ch.id);
        }
      }
      if (activeStages.length === 1) {
        logger.voice(`[checkVC] HIT single active StageChannel → ${activeStages[0]}`);
        return makeResult(activeStages[0]);
      }
    } catch (e) { logger.voice(`[checkVC] stage fallback error: ${e.message}`); }

    logger.voice(`[checkVC] MISS — returning empty`);
    return _empty;
  },

  /**
   * Mark a channel leave as intentional (user-initiated) to prevent the 24/7
   * auto-rejoin system from rejoining.
   * @this {import('./Bot.mjs').Remix}
   * @param {string} channelId - The channel ID.
   * @param {number|null} [ttlMs=null] - TTL in ms (default: config.timers.intentionalLeaveTTL or 10s).
   */
  markIntentionalLeave(channelId, ttlMs = null) {
    const cleanChId = cleanId(channelId);
    if (!cleanChId) return;
    this.cancel247Rejoin?.(cleanChId);
    if (ttlMs === null) ttlMs = this.config?.timers?.intentionalLeaveTTL ?? 10_000;
    const existing = this.intentionalLeaves.get(cleanChId);
    if (existing) clearTimeout(existing);
    this.intentionalLeaves.set(cleanChId, setTimeout(() => {
      this.intentionalLeaves.delete(cleanChId);
    }, ttlMs));
  },

  /**
   * Arm a BOT-LEVEL 24/7 rejoin timer for a channel. The timer lives on the
   * Remix context (not on any Player instance), so it survives player
   * destruction — the previous per-player timer was cancelled by the very
   * destroy() that the recovery required. Deduplicates per channel and
   * respects intentional leaves at arm-time and at fire-time.
   * @this {import('./Bot.mjs').Remix}
   * @param {string} channelId - The channel to rejoin.
   * @param {string} guildId - The guild ID (for the rejoin call).
   * @param {number|null} [delayMs=null] - Delay override (default: config.timers.rejoin247Delay or 3s).
   */
  schedule247Rejoin(channelId, guildId, delayMs = null) {
    const cleanCh = cleanId(channelId);
    const cleanG  = cleanId(guildId);
    if (!cleanCh || !cleanG) return;

    if (this.intentionalLeaves.has(cleanCh)) {
      logger.voice247(`[247] Rejoin for ${cleanCh} not armed — intentional leave registered`);
      return;
    }

    const guild = this.client?.guilds?.get?.(cleanG);
    if (!guild && this.client?.guilds?.size > 0 && typeof this.client?.guilds?.fetch !== "function") {
      logger.voice247(`[247] Bot is not currently in guild ${cleanG} — skipping rejoin for ${cleanCh} (setting kept intact)`);
      return;
    }

    const backoffRemaining = this.gatewayHandler?.rejoinBackoff?.remainingMs?.(cleanCh) ?? 0;
    if (backoffRemaining > 0 && delayMs === null) {
      logger.voice247(`[247] Channel ${cleanCh} in backoff cooldown (${Math.round(backoffRemaining / 1000)}s left) — skipping immediate rejoin`);
      return;
    }

    if (!this._247RejoinTimers) this._247RejoinTimers = new Map();
    if (this._247RejoinTimers.has(cleanCh)) return;

    /* Stagger multiple simultaneous rejoins to avoid overwhelming the gateway and LiveKit */
    const stagger = (this._247RejoinTimers.size) * 2_500;
    const delay = delayMs ?? ((this.config?.timers?.rejoin247Delay ?? 3_000) + stagger);
    logger.voice247(`[247] Arming bot-level rejoin for ${cleanCh} (guild ${cleanG}) in ${delay / 1000}s`);

    const timer = setTimeout(() => {
      this._247RejoinTimers?.delete(cleanCh);
      if (this.intentionalLeaves.has(cleanCh)) {
        logger.voice247(`[247] Rejoin for ${cleanCh} cancelled — intentional leave registered`);
        return;
      }
      /* Defer if gateway is reconnecting or down — voice join requires an active gateway connection */
      if (this._gatewayConnected === false) {
        logger.voice247(`[247] Gateway not connected yet — deferring rejoin for ${cleanCh} by 5s`);
        this.schedule247Rejoin(cleanCh, cleanG, 5_000);
        return;
      }
      try {
        const p = this.gatewayHandler?._rejoinChannel?.(cleanG, cleanCh);
        if (p && typeof p.catch === "function") {
          p.catch(err => logger.voice247(`[247] Rejoin failed for channel ${cleanCh}:`, err?.message ?? err));
        }
      } catch (err) {
        logger.voice247(`[247] Rejoin failed for channel ${cleanCh}:`, err?.message ?? err);
      }
    }, delay);

    this._247RejoinTimers.set(cleanCh, timer);
  },

  /**
   * Cancel a pending bot-level 24/7 rejoin timer for a channel.
   * @this {import('./Bot.mjs').Remix}
   * @param {string} channelId - The channel ID.
   */
  cancel247Rejoin(channelId) {
    const cleanCh = cleanId(channelId);
    if (!cleanCh || !this._247RejoinTimers) return;
    const timer = this._247RejoinTimers.get(cleanCh);
    if (timer) {
      clearTimeout(timer);
      this._247RejoinTimers.delete(cleanCh);
      logger.voice247(`[247] Cancelled pending rejoin for ${cleanCh}`);
    }
  },

  /**
   * Spawn a new Player for a channel. Used by 24/7 boot recovery and
   * enable247. Guards against duplicate players, missing channels, and
   * pending joins.
   * @this {import('./Bot.mjs').Remix}
   * @param {string} guildId - The guild ID.
   * @param {string} channelId - The target voice channel ID.
   * @returns {Promise<import('../music/player/Player.mjs').Player>}
   * @throws {Error} If channel not found, not a voice channel, or join fails.
   */
  async _spawnPlayer(guildId, channelId) {
    const cleanGuildId   = cleanId(guildId);
    const cleanChannelId = cleanId(channelId);

    if (!cleanChannelId) throw new Error("_spawnPlayer: invalid channelId");

    const existing = this.players.playerMap.get(cleanChannelId)
        ?? this.players.getPlayerByGuildAndChannel(cleanGuildId, cleanChannelId);
    if (existing) {
      if (!isPlayerConnectionDead(existing)) return existing;
      logger.voice247(
          `[_spawnPlayer] Existing player for ${cleanChannelId} has a dead connection — evicting and respawning.`
      );
      detachPlayerFromManager(this, existing, cleanChannelId);
      try { existing.destroy(); } catch (_) {}
    }

    if (!this.lavalink) throw new Error("Audio node not ready yet — try again in a moment");

    const channel = await resolveChannelCached(this.client, cleanChannelId);
    if (!channel) throw new Error("Channel not found");
    const isVoice = channel.type === 2 || channel.type === 13 || channel.isStage?.() || channel.isVoiceBased?.();
    if (!isVoice) throw new Error("Not a voice channel");

    if (this.players._pendingJoins?.has?.(cleanChannelId)) {
      throw new Error("Join already in progress for this channel");
    }

    const Player = (await import("../music/player/index.mjs")).default;

    const player = new Player(this.config.token, {
      client:             this.client,
      config:             this.config,
      lavalink:           this.lavalink ?? null,
      settingsMgr:        this.settingsMgr ?? this.settings ?? null,
      getPrefix:          (guildId) => this.handler.getPrefix(guildId),
      observedVoiceUsers: this.observedVoiceUsers ?? null,
      voiceCache:          this.voiceCache ?? null,
      locale:             this.locale ?? null,
      trackOptions:       this.trackOptions ?? null,
    });

    player._home247Channel = cleanChannelId;

    this.players.setupEvents(player, {
      channelId: cleanChannelId,
      guildId:   cleanGuildId,
    });

    player.on("autoleave", () => {
      const mode = player._get247Mode();
      if (mode === "on") {
        logger.inactivity(`[_spawnPlayer] autoleave suppressed for 24/7 channel ${cleanChannelId} (guild ${cleanGuildId})`);
        return;
      }
      if (player._hasHumansInChannel()) {
        logger.inactivity(`[_spawnPlayer] autoleave suppressed — humans in channel ${cleanChannelId}`);
        return;
      }
      if (player.queue?.getCurrent() || !player.queue?.isEmpty()) {
        logger.inactivity(`[_spawnPlayer] autoleave suppressed — queue has songs in channel ${cleanChannelId}`);
        return;
      }

      const activeChId = cleanId(player._channelId ?? cleanChannelId) || cleanChannelId;
      const homeChId   = cleanId(player._home247Channel ?? activeChId) || activeChId;
      this.players.playerMap.delete(activeChId);
      this.players._unindexPlayer?.(cleanGuildId, activeChId);
      const pendingScrobble = this.players._pendingScrobbleTimers?.get(cleanChannelId);
      if (pendingScrobble) { clearTimeout(pendingScrobble.timer); this.players._pendingScrobbleTimers.delete(cleanChannelId); }
      if (activeChId !== cleanChannelId) this.players.playerMap.delete(cleanChannelId);
      if (homeChId !== activeChId) this.players.playerMap.delete(homeChId);
      player.destroy();
    });

    player.on("message", async (m) => {
      try {
        const serverSettings = this.settingsMgr?.getServer?.(cleanGuildId);
        const raw = serverSettings?.get?.("songAnnouncements");
        const disabled = raw === false || raw === 0 ||
            ["false","0","no","off","disable"].includes(String(raw).toLowerCase().trim());
        if (disabled) return;

        const chMgr = this.client?.channels ?? null;
        const canPostById = (c) => !!c?.id && !!chMgr && typeof chMgr.send === "function";
        const asSendable = (c) => {
          if (!c || typeof c === "string" || typeof c.send === "function") return c;
          if (!canPostById(c)) return c;
          const target = { id: c.id, type: c.type };
          target.isTextBased = () => true;
          target.send = (options) => chMgr.send(c.id, options);
          return target;
        };
        const usable = (c) => !!c && typeof c === "object" &&
            (typeof c.send === "function" || canPostById(c));

        const _tc = player.textChannel;
        let ch = (_tc && typeof _tc === "object" && _tc.channel && typeof _tc.channel === "object")
          ? _tc.channel
          : _tc;
        if (!usable(ch)) {
          const savedAnnChId = serverSettings?.get?.("announcementChannelId");
          if (savedAnnChId) {
            ch = this.client?.channels?.get?.(cleanId(savedAnnChId)) ?? null;
          }
        }
        if (!usable(ch)) {
          const guild = this.client?.guilds?.get?.(cleanGuildId);
          if (guild?.systemChannelId) {
            ch = guild.channels?.get?.(guild.systemChannelId) ?? null;
          }
        }
        if (!usable(ch)) {
          const guild = this.client?.guilds?.get?.(cleanGuildId);
          if (guild?.channels) {
            for (const c of (guild.channels.values?.() ?? [])) {
              if (c.isTextBased?.() || c.type === 0 || c.type === "GUILD_TEXT") {
                ch = c;
                break;
              }
            }
          }
        }
        if (!usable(ch)) return;

        ch = asSendable(ch);
        if (!player.textChannel) player.textChannel = ch;

        const payload = typeof m === "object" && Array.isArray(m.embeds)
          ? { ...m, allowedMentions: { parse: [] } }
          : { embeds: [new EmbedBuilder().setColor(getGlobalColor()).setDescription(m)], allowedMentions: { parse: [] } };

        /* Send announcement with automatic single retry on transient HTTP/2 GOAWAY or network resets */
        const sendAnnouncement = async (retries = 1) => {
          try {
            await ch.send(payload);
          } catch (err) {
            const errMsg = String(err?.message || err?.cause?.message || err);
            const isTransient = /GOAWAY|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up/i.test(errMsg);
            if (isTransient && retries > 0) {
              await new Promise(r => setTimeout(r, 600));
              return sendAnnouncement(retries - 1);
            }
            if (err.code === 'MISSING_PERMISSIONS' || err.statusCode === 403) {
              player.textChannel = null;
              logger.warn(`[_spawnPlayer] Cannot send announcement in channel ${ch.id} — missing permissions`);
            } else {
              logger.warn(`[_spawnPlayer] Failed to send announcement in channel ${ch.id}:`, errMsg);
            }
          }
        };
        sendAnnouncement();
      } catch(e) {
        logger.warn("[Player] Song announcement error:", e?.message);
      }
    });

    if (this.players._pendingJoins) {
      this.players._pendingJoins.add(cleanChannelId);
    }

    try {
      await player.join(cleanChannelId);

      this.players.playerMap.set(cleanChannelId, player);
      this.players._indexPlayer(cleanGuildId, cleanChannelId);
      if (this.players._pendingJoins) {
        this.players._pendingJoins.delete(cleanChannelId);
      }

      const savedVol = this.settingsMgr?.getServer?.(cleanGuildId)?.get?.("volume");
      if (savedVol !== undefined && savedVol !== null) {
        const vol = Number(savedVol);
        if (!isNaN(vol)) player.setVolume(vol / 100);
      }

      logger.player(`[_spawnPlayer] Spawned player for channel ${cleanChannelId} in guild ${cleanGuildId}`);
      return player;
    } catch (err) {
      if (this.players._pendingJoins) {
        this.players._pendingJoins.delete(cleanChannelId);
      }
      this.players.playerMap.delete(cleanChannelId);
      try { player.destroy(); } catch(e) {}
      throw err;
    }
  },

  async _applyPlayerSnapshot(player, snap, { announce = true } = {}) {
    const tcId = cleanId(snap.textChannelId);
    if (tcId) {
      const tc = this.client?.channels?.get?.(tcId);
      if (tc) player.textChannel = tc;
    }

    if (Number.isFinite(snap.volume) && snap.volume > 0) {
      try { player.setVolume(Math.min(Number(snap.volume), 2)); } catch (_) {}
    }
    player.queue.loop     = !!snap.loop;
    player.queue.songLoop = !!snap.songLoop;

    if (snap.autoplay) {
      player._autoplay = true;
      if (Array.isArray(snap.autoplayHistory)) {
        player._autoplayHistory = [...snap.autoplayHistory];
      }
      if (snap.lastTrack && !player._lastPlayedTrack) {
        player._lastPlayedTrack = snap.lastTrack;
      }
      try {
        const { attachAutoplay } = await import("../../commands/autoplay.mjs");
        attachAutoplay(player, this);
      } catch (e) {
        logger.warn(`[Restore] Autoplay re-attach failed for guild ${player._guildId}:`, e?.message);
      }
    }

    const restoredQueue = (Array.isArray(snap.queue) ? snap.queue : [])
        .filter((t) => t && (t.url || t.encoded));

    let current = (snap.current && (snap.current.url || snap.current.encoded)) ? snap.current : null;
    let pos = Math.max(0, Number(snap.positionMs) || 0);
    const dur = Number(current?._durationMs) || 0;
    if (current && dur > 0 && pos > dur * 0.9) {
      if (snap.songLoop || snap.loop) pos = 0;
      else current = null;
    }

    if (current && !player._lastPlayedTrack) {
      player._lastPlayedTrack = current;
    }

    player.queue.data = [];
    if (current) player.queue.data.push(current);
    for (const t of restoredQueue) player.queue.data.push(t);

    const count = player.queue.data.length;
    if (!count) {
      if (snap.autoplay && player._autoplayHandler && player._lastPlayedTrack) {
        player._autoplayHandler().catch((e) => logger.warn(`[Restore] Autoplay pick failed for guild ${player._guildId}:`, e?.message));
        return { count: 1, pos: 0 };
      }
      return { count: 0, pos };
    }

    if (announce) {
      const restoreEmbed = new EmbedBuilder()
        .setColor(getGlobalColor())
        .setAuthor({ name: player._t?.("responses._common.restoreAuthor") ?? "🔄 24/7 Voice Watchdog" })
        .setTitle(player._t?.("responses._common.restoreTitle") ?? "Playback Session Restored")
        .setDescription(
          player._t?.("responses._common.queueRestored", { count })
          ?? `Bot restarted — restored **${count}** song(s) to the queue and reconnected to voice.`
        )
        .setFooter({ text: player._t?.("responses._common.restoreFooter") ?? "24/7 Voice Persistence • Playback resuming automatically" });

      player.emit("message", {
        embeds: [restoreEmbed],
        system: true,
      });
    }

    if (current && pos > 0 && dur > 0) player._resumeSeekMs = pos;
    if (!player.queue.getCurrent()) {
      player.playNext().catch((e) => logger.warn(`[Restore] playNext failed for guild ${player._guildId}:`, e?.message ?? e));
    } else if (player._resumeSeekMs > 0) {
      const seekTo = player._resumeSeekMs;
      player._resumeSeekMs = 0;
      setTimeout(() => { player.seekToPosition(seekTo).catch(() => {}); }, 800).unref?.();
    }

    return { count, pos };
  },

  async restorePlayerStateForChannel(guildId, channelId, player) {
    const store = this.playerState;
    if (!store || !player || player._destroyed) return 0;
    if (player.queue?.getCurrent?.() || !player.queue?.isEmpty?.()) return 0;

    let row = null;
    try {
      row = await store.load(guildId);
    } catch (e) {
      logger.warn("[Restore] Could not load saved player state for rejoin:", e?.message);
      return 0;
    }
    if (!row || cleanId(row.data?.channelId) !== cleanId(channelId)) return 0;

    const applied = await this._applyPlayerSnapshot(player, row.data, { announce: false });
    if (!applied.count) {
      await store.clearSnapshot(guildId);
      return 0;
    }
    logger.voice247(`[Restore] Rejoined ${channelId}: restored ${applied.count} track(s) from the previous player.`);
    return applied.count;
  },

  /**
   * Restore music players saved before a restart/crash (PlayerStateStore).
   * Called from GatewayHandler.onReady after the 24/7 boot recovery.
   * @this {import('./Bot.mjs').Remix}
   * @returns {Promise<void>}
   */
  async restorePlayerState() {
    const store = this.playerState;
    if (!store) return;

    let rows = [];
    try {
      rows = await store.loadAll();
    } catch (e) {
      logger.warn("[Restore] Could not load saved player state:", e?.message);
      return;
    }
    if (!rows.length) return;

    const lava = this.lavalink;
    if (lava?.hasConnectedNode && !lava.hasConnectedNode() && lava.waitForNode) {
      logger.player("[Restore] Waiting up to 90s for an audio node...");
      await lava.waitForNode({ timeoutMs: 90_000, intervalMs: 2_000 }).catch(() => {});
    }

    const local = rows.filter((r) => {
      try { return !!this.client?.guilds?.get?.(r.guildId); } catch (_) { return false; }
    });
    logger.player(`[Restore] ${rows.length} saved player(s) found — restoring ${local.length} on this shard.`);
    if (!local.length) return;

    for (let i = 0; i < local.length; i++) {
      const { guildId, data: snap } = local[i];
      if (i > 0) await new Promise((r) => setTimeout(r, 1_500));

      try {
        const channelId = cleanId(snap.channelId);
        if (!channelId) { await store.clearSnapshot(guildId); continue; }

        const channel = await resolveChannelCached(this.client, channelId);
        const isVoice = channel && (channel.type === 2 || channel.type === 13 || channel.isStage?.() || channel.isVoiceBased?.());
        if (!isVoice) {
          logger.player(`[Restore] Channel ${channelId} for guild ${guildId} is gone — dropping snapshot.`);
          await store.clearSnapshot(guildId);
          continue;
        }

        /* Check if bot is currently timed out in this guild before attempting to join voice */
        const guild = this.client?.guilds?.get?.(guildId);
        const me = guild?.members?.me ?? guild?.members?.get?.(this.client?.user?.id);
        const timeoutUntil = me?.communicationDisabledUntilTimestamp
          ?? (me?.communicationDisabledUntil ? new Date(me.communicationDisabledUntil).getTime() : 0);
        if (timeoutUntil && timeoutUntil > Date.now()) {
          logger.warn(`[Restore] Bot is currently timed out in guild ${guildId} until ${new Date(timeoutUntil).toISOString()} — dropping snapshot.`);
          await store.clearSnapshot(guildId);
          continue;
        }

        let player = null;
        try {
          player = await this._spawnPlayer(guildId, channelId);
        } catch (spawnErr) {
          logger.warn(`[Restore] Failed to spawn player for guild ${guildId} channel ${channelId}:`, spawnErr?.message ?? spawnErr);
          await store.clearSnapshot(guildId).catch(() => {});
          continue;
        }

        const applied = await this._applyPlayerSnapshot(player, snap, { announce: true });
        if (!applied.count) {
          await store.clearSnapshot(guildId);
          continue;
        }

        logger.player(`[Restore] Guild ${guildId}: ${applied.count} track(s) restored, resuming at ${applied.pos}ms.`);
      } catch (e) {
        logger.warn(`[Restore] Failed to restore guild ${guildId}:`, e?.message ?? e);
        await store.clearSnapshot(guildId).catch(() => {});
      }
    }
  },

  /**
   * Leave a voice channel programmatically. Removes 24/7 if active, destroys
   * the player, and optionally sends a confirmation message.
   * @this {import('./Bot.mjs').Remix}
   * @param {string} channelId - The channel ID to leave.
   * @param {string} guildId - The guild ID.
   * @param {object} [message=null] - Optional message for reply confirmation.
   * @param {boolean} [force=false] - Whether to force-leave regardless of 24/7 status.
   * @returns {Promise<boolean>} True on success.
   */
  async leaveChannel(channelId, guildId, message, force = false) {
    const cleanChId = cleanId(channelId);
    const cleanGuildId = cleanId(guildId);
    const set     = this.settingsMgr.getServer(cleanGuildId);
    const raw     = set?.get("stay_247");

    const channels = (!raw || raw === "none")
        ? new Set()
        : Array.isArray(raw)
            ? new Set(raw.map(id => cleanId(id)).filter(Boolean))
            : new Set([cleanId(raw)]);

    if (channels.has(cleanChId)) {
      channels.delete(cleanChId);
      set.set("stay_247", channels.size > 0 ? [...channels] : "none");
      remove247ChannelMode(set, cleanChId, channels);
    }

    this.markIntentionalLeave(cleanChId);

    const player = this.players.playerMap.get(cleanChId);
    if (player) {
      this.players.playerMap.delete(cleanChId);
      this.players._unindexPlayer(player._guildId, cleanChId);
      const pendingScrobble = this.players._pendingScrobbleTimers?.get(cleanChId);
      if (pendingScrobble) { clearTimeout(pendingScrobble.timer); this.players._pendingScrobbleTimers.delete(cleanChId); }
      await player.leave().catch(() => {});
      player.destroy();
    }

    if (message) {
      const guildIdForLocale = message?.channel?.channel?.guildId ?? message?.guildId ?? cleanGuildId;
      message.replyEmbed(this.locale.translate(guildIdForLocale, "responses._common.successfullyLeft"));
    }

    return true;
  },

  /**
   * Get the server settings for the guild associated with a message.
   * @this {import('./Bot.mjs').Remix}
   * @param {object} message - The incoming message wrapper.
   * @returns {object} The ServerSettings for the guild, or a fallback.
   */
  getSettings(message) {
    const guildId = message?.channel?.channel?.guildId ?? message?.guildId ?? null;
    return this.settingsMgr.getServer(guildId);
  },

  /**
   * Shorthand to translate a locale key for the guild of a given message.
   * @this {import('./Bot.mjs').Remix}
   * @param {object} message - The message wrapper (used to resolve guild ID).
   * @param {string} key - The locale key.
   * @param {object} [data={}] - Interpolation data.
   * @returns {string} The localised string.
   */
  t(message, key, data = {}) {
    const guildId = message?.channel?.channel?.guildId
        ?? message?.message?.guildId
        ?? message?.guildId
        ?? null;
    return this.locale.translate(guildId, key, data);
  },

  /**
   * Get or create a player for the given message context.
   * @this {import('./Bot.mjs').Remix}
   * @param {object} message - The message wrapper.
   * @param {boolean} promptJoin - Whether to prompt the user to join a voice channel.
   * @param {boolean} verifyUser - Whether to verify the user is in a voice channel.
   * @param {boolean} shouldJoin - Whether to auto-join the voice channel.
   * @returns {Promise<object>} The Player instance.
   */
  getPlayer(message, promptJoin, verifyUser, shouldJoin) {
    return this.players.getPlayer(message, promptJoin, verifyUser, shouldJoin);
  },

  /**
   * Get all servers the bot and the given user share (i.e. the user is a
   * member). Used by the dashboard to determine which servers a user can
   * manage.
   * @this {import('./Bot.mjs').Remix}
   * @param {object} user - The Fluxer user.
   * @returns {Promise<Array<object>>} Array of server summaries with channels.
   */
  async getSharedServers(user) {
    if (!user) return [];

    const shared = [];

    for (const guild of this.client.guilds?.values?.() ?? []) {
      let isMember = false;

      if (guild.members?.has?.(user.id)) {
        isMember = true;
      }

      if (!isMember) {
        const cleanGuildId = cleanId(guild.id);
        const userLoc = this.voiceCache.getUserLocation(cleanGuildId, user.id);
        if (userLoc) isMember = true;
      }

      if (!isMember) {
        try {
          const member = await guild.members.fetch(user.id).catch(() => null);
          if (member) isMember = true;
        } catch (e) { logger.warn(`[getSharedServers] Member fetch error for ${user.id}:`, e?.message); }
      }

      if (!isMember) continue;

      const guildChannels = guild.channels
        ? [...guild.channels.values()]
        : [];
      const allChannels = guildChannels
        .map(c => Dashboard.convertChannel(c))
        .filter(c => !c.isCategory);
      const channelIds = guildChannels.map(c => c.id);

      shared.push({
        name:   guild.name,
        id:     guild.id,
        icon:   guild.icon
            ? `https://fluxerusercontent.com/icons/${guild.id}/${guild.icon}.webp`
            : null,
        description: guild.description ?? null,
        ownerId: guild.ownerId ?? null,
        channels: allChannels,
        channelIds: channelIds,
        voiceChannels: allChannels.filter(c => c.isVoice || c.isStage || c.type === 13),
      });
    }

    return shared;
  },

  /**
   * Create and attach a paginated message to the given message.
   * @this {import('./Bot.mjs').Remix}
   * @param {string} form - The form/locale key for the page title.
   * @param {string} content - The full content to paginate.
   * @param {object} msg - The message wrapper.
   * @param {number} linesPerPage - Maximum lines per page.
   */
  pagination(form, content, msg, linesPerPage) {
    this.messages.initPagination(
        new PageBuilder(content).setForm(form).setMaxLines(linesPerPage),
        msg
    );
  },
};

export default BotVoiceMixin;
export { BotVoiceMixin };
