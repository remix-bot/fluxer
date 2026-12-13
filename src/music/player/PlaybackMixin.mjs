/**
 * @module src/music/player/PlaybackMixin
 * @description Playback advancement concern for {@link Player}: track-end
 * handling, playNext generation guarding, bridge playback with Lavalink
 * pre-resolution, track-option timers, and lyrics.
 *
 * These methods are applied onto the Player class prototype via
 * {@link applyMixins} — `this` is a Player instance.
 */

import { EmbedBuilder } from "@fluxerjs/core";
import { ERROR_COLOR } from "../../utils/UI.mjs";
import { Utils, cleanId } from "../../utils/Utils.mjs";
import { isPlayerConnectionDead } from "../../utils/Helpers247.mjs";
import { logger } from "../../core/Logger.mjs";
import { getBilibiliStreamUrl } from "../bilibili/index.mjs";
import { fetchRadioStreamTitle } from "../audio/RadioMetadata.mjs";

/**
 * @type {object}
 * @description Playback mixin — applied to Player.
 */
const PlaybackMixin = {
  /**
   * Handle the end of a track. Advances to the next song or starts the
   * inactivity timer (if not 24/7). For radio tracks, stops playback.
   * @this {import('./Player.mjs').Player}
   * @private
   */
  _handleTrackEnd() {
    const songData = this.queue.getCurrent();
    if (!songData) return;

    this._clearTrackEndTimer();

    if (songData.type === "radio") {
      this._stopRadioTitlePolling();
      logger.player(`[Player] Radio track ended: ${songData.title}`);
      this._lastPlayedTrack = this.queue.getCurrent() ?? songData;
      this.queue.current = null;
      this.emit("stopplay");
      this._scheduleRadioReconnect(songData);
      return;
    }

    if (!this._paused) {
      this._lastPlayedTrack = this.queue.getCurrent() ?? songData;
      this._playingNext = false;
      this.playNext().catch(e => logger.error("[Player] auto-advance playNext error:", e.message));
    }
  },

  /**
   * @private Extract track duration in ms from various track data shapes.
   * @this {import('./Player.mjs').Player}
   * @param {object} track
   * @returns {number}
   */
  _getTrackDurationMs(track) {
    /* Live streams have unbounded/indeterminate length: duration is always 0 */
    if (track?.isLive || track?.isStream || track?.info?.isStream || track?.info?.isLive || track?.type === "livestream" || track?.type === "radio") {
      return 0;
    }
    if (track?._durationMs != null && track._durationMs > 0) {
      return track._durationMs;
    }
    if (track?.duration) {
      if (typeof track.duration === "object" && track.duration?.seconds != null) {
        return track.duration.seconds * 1000;
      }
      if (typeof track.duration === "string" && track.duration.startsWith("PT")) {
        return Utils.parseISODuration(track.duration);
      }
      if (typeof track.duration === "number") return track.duration;
    }
    if (track?.info?.length) return track.info.length;
    if (track?.info?.duration != null) {
      if (typeof track.info.duration === "number") return track.info.duration;
      if (typeof track.info.duration === "object" && track.info.duration?.seconds != null)
        return track.info.duration.seconds * 1000;
    }
    return 0;
  },

  /**
   * @private Check if a track has played past 85% or within 15s of the end.
   * @this {import('./Player.mjs').Player}
   * @param {object} track
   * @returns {boolean}
   */
  _didTrackMostlyFinish(track) {
    const totalMs = this._getTrackDurationMs(track);
    if (!totalMs || !this.startedPlaying) return false;

    const elapsedMs = Math.max(0, Date.now() - this.startedPlaying);
    const remainingMs = Math.max(0, totalMs - elapsedMs);

    return elapsedMs / totalMs >= this.constructor.TRACK_MOSTLY_FINISHED_RATIO || remainingMs <= this.constructor.TRACK_MOSTLY_FINISHED_FLOOR_MS;
  },

  /**
   * @async Advance to the next track. Guarded against overlapping runs: a
   * generation counter ensures an older run's cleanup never clears the
   * in-flight flag of a newer run (which previously allowed double-advances).
   * @this {import('./Player.mjs').Player}
   * @param {object} [opts] - Advancement options forwarded to Queue.next.
   * @returns {Promise<void>}
   */
  async playNext(opts = {}) {
    if (this._playingNext) return;
    this._playingNext = true;
    const generation = (this._playNextGeneration = (this._playNextGeneration ?? 0) + 1);
    try { await this._doPlayNext(opts); }
    finally { if (generation === this._playNextGeneration) this._playingNext = false; }
  },

  /**
   * @async Step backward to the previous track in history.
   * Restores the current track to the top of the queue and plays the previous track.
   * @this {import('./Player.mjs').Player}
   * @returns {Promise<object|null>} The previous track or null if history is empty.
   */
  async playPrevious() {
    if (!this.queue || this.queue.history.length === 0) return null;
    this._skipping = true;
    this._bridgeStop();
    const prevSong = this.queue.previous();
    if (!prevSong) {
      this._skipping = false;
      return null;
    }
    this._playingNext = false;
    this._radioAnnounced = false;
    await this.playNext({ reuseCurrent: true });
    this._skipping = false;
    return prevSong;
  },

  /**
   * @private @async Core logic for advancing to the next track: resolves
   * track options, announces, starts playback via the bridge, arms the
   * track-end timer, and handles the queue-end path.
   * @this {import('./Player.mjs').Player}
   * @param {object} [opts] - Advancement options forwarded to Queue.next.
   */
  async _doPlayNext(opts = {}) {
    this._bridgeStop();

    const currentBeforeNext = this.queue.getCurrent();
    if (currentBeforeNext && !opts.reuseCurrent) this._lastPlayedTrack = currentBeforeNext;
    const songData = opts.reuseCurrent ? this.queue.getCurrent() : this.queue.next(opts);
    if (!songData) {
      this.emit("stopplay");
      this.emit("queueEnd");

      if (!this._is247Enabled()) {
        this._startInactivityTimer();
      } else {
        logger.voice247("[Player] 24/7 enabled, staying in channel");
      }

      if (!this._wasRadio && !this._queueEndedSent && !this._autoplay) {
        this._queueEndedSent = true;
        const prefix = this._getPrefix?.(this._guildId) ?? "%";
        const embed = new EmbedBuilder()
          .setColor(0xe9196c)
          .setAuthor({ name: `🎧 ${this._t("responses.play.queueEndedTitle")}` })
          .setTitle(this._t("responses.play.queueEndedHeading"))
          .setDescription(this._t("responses.play.queueEndedBody", { prefix }))
          .addFields(
            {
              name: `📻 ${this._t("responses.play.radioSuggestionTitle")}`,
              value: this._t("responses.play.radioSuggestionDesc", { prefix }),
              inline: true
            },
            {
              name: `🔁 ${this._t("responses.play.autoplaySuggestionTitle")}`,
              value: this._t("responses.play.autoplaySuggestionDesc", { prefix }),
              inline: true
            }
          )
          .setFooter({ text: `Remix Music • ${this._t("responses.play.voiceSessionPaused")}` });
        this.emit("message", { embeds: [embed], system: true });
      }
      this._wasRadio = false;
      return;
    }

    this._stopInactivityTimer();
    this._wasRadio = songData.type === "radio";

    if ((!this._voiceConn || (typeof this._voiceConn.isConnected === "function" && !this._voiceConn.isConnected())) && this._channelId && !this.leaving && !this._destroyed) {
      try {
        logger.player(`[Player] Reconnecting voice channel before play: ${this._channelId}`);
        await this.join(this._channelId);
      } catch (joinErr) {
        logger.warn(`[Player] Reconnect before play failed: ${joinErr.message}`);
      }
    }

    if (!this._voiceConn || this.leaving) return;

    if (this._voiceConn) {
      const vol = this.getEffectiveVolume ? this.getEffectiveVolume(songData) : (this.preferredVolume * 100);
      try { this._voiceConn.setVolume(vol); } catch(_) {}
    }

    if (!this._voiceConn || this.leaving) return;

    this._activeTrackOpt  = null;
    this._clearTrackEndTimer();

    let trackOptMatch = null;
    try {
      trackOptMatch = await this._lookupTrackOptions(songData);
    } catch (e) {
      logger.warn("[Player] TrackOptions lookup error:", e.message);
    }

    if (trackOptMatch) {
      this._activeTrackOpt = trackOptMatch;
    }

    logger.player(`[Player:${this._guildId}] Playing: ${songData.title}`);

    this.startedPlaying   = Date.now();
    this._paused          = false;
    this._pausedAt        = null;
    this._queueEndedSent  = false;
    this._radioReconnects   = 0;

    if (songData.type !== "radio" || !this._radioAnnounced) {
      const now  = Date.now();
      const last = this._lastAnnounce;
      const dup  = last && !this.queue.songLoop && last.key === (songData.url || songData.title) && now - last.at < 8_000;
      if (!dup) this.announceSong(songData);
      else logger.player(`[Player:${this._guildId}] Suppressed duplicate now-playing for: ${songData.title}`);
      this._lastAnnounce = { key: songData.url || songData.title, at: now };
      if (songData.type === "radio") {
        this._radioAnnounced = true;
        this._startRadioTitlePolling(songData);
      }
    }
    this._skipVotes.clear();
    this.emit("startplay", songData);

    let seekSec = 0;
    try {
      const playUri = songData.url;
      const resumeMs = this._resumeSeekMs > 0 ? this._resumeSeekMs : 0;
      this._resumeSeekMs = 0;
      seekSec = resumeMs > 0
          ? resumeMs / 1000
          : (trackOptMatch?.startMs > 0 ? trackOptMatch.startMs / 1000 : 0);
      if (resumeMs > 0) this.startedPlaying = Date.now() - resumeMs;

      if (!playUri || !Utils.isValidUrl(playUri)) {
        logger.warn(`[Player] No valid URL for track: ${songData.title} (url=${songData.url}), trying search...`);
        try {
          if (this._lavalink) {
            const result = await this._lavalink.search(songData.title, { source: "ytmsearch" });
            const track = result?.tracks?.[0];
            if (track?.info?.uri) {
              songData.url = track.info.uri;
              if (track.encoded) songData.encoded = track.encoded;
              await this._playTrackViaBridge(songData, { seekSeconds: seekSec });
            } else {
              throw new Error("No tracks found for title search");
            }
          } else {
            throw new Error("No Lavalink for fallback search");
          }
        } catch (searchErr) {
          logger.error("[Player] Could not resolve track:", searchErr?.message);
          const pfx = this._getPrefix?.(this._guildId) ?? "%";
          const streamErrEmbed = new EmbedBuilder()
            .setColor(ERROR_COLOR)
            .setAuthor({ name: this._t("responses.play.playbackErrorAuthor") })
            .setTitle(this._t("responses.play.streamUnavailableTitle"))
            .setDescription(this._t("responses._common.couldNotGetStream", { title: songData.title }))
            .setFooter({ text: this._t("responses.play.streamErrorFooter", { prefix: pfx }) });
          this.emit("message", { embeds: [streamErrEmbed] });
          this.emit("stopplay");
          if (!this._is247Enabled()) {
            this._startInactivityTimer();
          }
          return;
        }
      } else {
        await this._playTrackViaBridge(songData, { seekSeconds: seekSec });
      }
      this._consecutiveErrors = 0;

      if (trackOptMatch && trackOptMatch.endMs > 0) {
        const elapsedMs = Date.now() - this.startedPlaying;
        const remainingMs = trackOptMatch.endMs - elapsedMs;
        if (remainingMs > 0) {
          const match = trackOptMatch;
          this._trackEndTimer = setTimeout(() => this._onTrackEndTimeReached(match), remainingMs);
        }
      }
    } catch (err) {
      const errMsg = err?.message ?? String(err);

      /* In-place recovery if playback failed due to a lost or dead voice connection */
      const isVoiceLost = isPlayerConnectionDead(this)
          || /track publication timed out|No voice connection|Voice connection timeout/i.test(errMsg);

      if (isVoiceLost && !this.leaving && !this._destroyed) {
        logger.player(`[Player:${this._guildId}] Voice connection lost during playback (${errMsg}) — attempting in-place voice recovery`);
        const cId = cleanId(this._channelId ?? this._home247Channel ?? "");
        if (cId) {
          const oldConn = this._voiceConn ?? this.connection ?? null;
          this._voiceConn = null;
          this.connection = null;
          if (oldConn) {
            try { await oldConn.disconnect?.(); } catch (_) {}
          }
          await Utils.sleep(400);
          try {
            await this.join(cId);
            if (this._voiceConn) {
              this._consecutiveErrors = 0;
              await this._playTrackViaBridge(songData, { seekSeconds: seekSec });
              return;
            }
          } catch (recErr) {
            logger.player(`[Player:${this._guildId}] In-place voice recovery failed: ${recErr?.message}`);
          }
        }
      }

      logger.error("[Player] Play error:", errMsg);

      if (!this._skipping && !this.leaving && !this._paused && songData.type !== "radio") {
        const pfx = this._getPrefix?.(this._guildId) ?? "%";
        const playErrEmbed = new EmbedBuilder()
          .setColor(ERROR_COLOR)
          .setAuthor({ name: this._t("responses.play.playbackErrorAuthor") })
          .setTitle(this._t("responses.play.streamErrorTitle"))
          .setDescription(this._t("responses._common.errorStreaming", { title: songData.title }))
          .setFooter({ text: this._t("responses.play.streamErrorFooter", { prefix: pfx }) });
        this.emit("message", { embeds: [playErrEmbed] });
      }
      if (!this._skipping && !this.leaving) {
        this._consecutiveErrors = (this._consecutiveErrors || 0) + 1;
        if (this._consecutiveErrors <= 3) {
          this._handleTrackEnd();
        } else {
          logger.error(`[Player] ${this._consecutiveErrors} consecutive play errors — stopping auto-advance`);
          this._consecutiveErrors = 0;
          this.emit("stopplay");
          if (!this._is247Enabled()) {
            this._startInactivityTimer();
          }
        }
      }
    }
  },

  /**
   * @private @async Play a track through the FluxerAudioBridge. For
   * radio/external tracks without an encoded payload, attempts Lavalink URL
   * resolution first so MP3/AAC streams can use the loadstream pipeline.
   * Bilibili tracks get a FRESH signed proxy URL here on every play (DASH
   * audio URLs expire after a few hours, and each play/seek/loop needs its
   * own), which also clears any stale encoded payload so the pre-resolve
   * below re-resolves against the new URL.
   * @this {import('./Player.mjs').Player}
   * @param {object} songData
   * @param {object} [options={}]
   * @returns {Promise<void>}
   */
  async _playTrackViaBridge(songData, options = {}) {
    if (!this._voiceConn || !this._audioBridge) {
      throw new Error("No voice connection or audio bridge available");
    }
    if (!songData?.encoded && !songData?.url) {
      throw new Error("No encoded track or URL for: " + (songData?.title ?? "unknown"));
    }

    let bridgeUrl = songData.url;
    if (songData.type === "bilibili") {
      const stream = await getBilibiliStreamUrl(songData);
      songData.streamUrl = stream.url;
      songData.encoded   = null;
      bridgeUrl          = stream.url;
    }

    if (!songData.encoded && bridgeUrl && bridgeUrl.startsWith("http") && this._lavalink && songData.type !== "external" && songData.type !== "attachment") {
      try {
        const nlInfo = this._lavalink.getNodeLinkInfo?.();
        if (nlInfo) {
          const protocol = nlInfo.secure ? "https" : "http";
          const baseUrl = protocol + "://" + nlInfo.host + ":" + nlInfo.port;
          const headers = { "Authorization": nlInfo.password };
          if (nlInfo.sessionId) headers["Session-Id"] = nlInfo.sessionId;
          if (this._guildId) headers["Guild-Id"] = this._guildId;

          const loadtracksUrl = baseUrl + "/v4/loadtracks?identifier=" + encodeURIComponent(bridgeUrl);
          logger.player(`[Player] Pre-resolving ${songData.type || "external"} URL via Lavalink...`);

          const body = await this._request(loadtracksUrl, { headers });
          const track = body?.data?.tracks?.[0] ?? body?.tracks?.[0] ?? body?.data;
          const encoded = track?.encoded ?? track?.data;

          if (encoded && typeof encoded === "string") {
            songData.encoded = encoded;
            logger.player("[Player] Lavalink pre-resolve succeeded — track now has encoded payload");
          } else {
            logger.player("[Player] Lavalink pre-resolve: no encoded track returned, bridge will try direct URL");
          }
        }
      } catch (e) {
        logger.warn("[Player] Lavalink pre-resolve failed (bridge will try direct URL): " + e.message);
      }
    }

    this._audioBridge._conn = this._voiceConn;

    const seekMs = Math.floor((options.seekSeconds ?? 0) * 1000);

    const totalMs   = this._getTrackDurationMs(songData);
    const durationMs = totalMs > 0 ? Math.max(0, totalMs - seekMs) : 0;

    const myPlayGen = (this._playSessionGen = (this._playSessionGen ?? 0) + 1);

    this._clearPrefetchTimer();
    if (durationMs > 20_000) {
      this._prefetchTimer = setTimeout(() => {
        this._prefetchNextTrack().catch(() => {});
      }, Math.max(2_000, durationMs - 15_000));
    } else if (durationMs > 0) {
      this._prefetchTimer = setTimeout(() => {
        this._prefetchNextTrack().catch(() => {});
      }, 1_000);
    }

    const result = await this._audioBridge.play(this._voiceConn, {
      encoded: songData.encoded,
      url:     bridgeUrl,
      title:   songData.title,
      guildId: this._guildId,
    }, {
      seekSeconds: options.seekSeconds ?? 0,
      durationMs,
      videoId: songData.videoId || null,
      filterPayload: this.activeFilterPayload || null,
    });

    this._clearPrefetchTimer();

    if (myPlayGen !== this._playSessionGen) {
      /* Another track was started or stopped while this was playing — drop stale completion */
      return;
    }

    if (result === null) {
      throw new Error("Playback failed to start for track: " + (songData?.title ?? "unknown"));
    }

    if (result === "finished" && !this._skipping && !this.leaving && !this._paused) {
      this._handleTrackEnd();
    } else if (result === "stopped") {
      if (!this._skipping && !this.leaving && !this._paused) {
        /* Unintended stop (audio connection drop or source early-close): advance queue so playback does not stall */
        logger.player(`[Player] Track ended unexpectedly with status '${result}', auto-advancing`);
        this._handleTrackEnd();
      }
    }
  },

  /**
   * @private Handle when a track option's end time is reached.
   * @this {import('./Player.mjs').Player}
   * @param {object} match
   */
  _onTrackEndTimeReached(match) {
    if (this._destroyed || this.leaving || !this._activeTrackOpt) return;
    logger.player(`[Player] TrackOptions: end time reached (${match.endMs}ms), skipping track`);
    this._activeTrackOpt = null;
    this._trackEndTimer = null;
    this._trackEndRemainingMs = null;
    this._skipping = true;
    this._bridgeStop();
    this._playingNext = false;
    this._lastPlayedTrack = this.queue.getCurrent() ?? this._lastPlayedTrack;
    this.emit("trackSkip", this._lastPlayedTrack);
    if (!this.leaving) {
      this.playNext()
        .catch(e => logger.error("[Player] TrackEnd playNext error:", e.message))
        .finally(() => { this._skipping = false; });
    } else {
      this._skipping = false;
    }
  },

  /**
   * @private Re-arm the same radio station after its stream drops. Live
   * streams end on network hiccups, not on purpose — retry twice (3s apart)
   * before giving the channel back to the inactivity timer. A user-queued
   * song or an intentional leave during the wait window cancels it.
   * @this {import('./Player.mjs').Player}
   * @param {object} track - The radio track object that ended.
   */
  _scheduleRadioReconnect(track) {
    const maxRetries = 2;
    if ((this._radioReconnects ?? 0) >= maxRetries || !track?.url) {
      this._radioReconnects = 0;
      if (!this._is247Enabled()) this._startInactivityTimer();
      return;
    }
    this._radioReconnects = (this._radioReconnects ?? 0) + 1;
    logger.player(`[Player] Radio stream ended — reconnecting (${this._radioReconnects}/${maxRetries}) in 3s: ${track.title}`);
    setTimeout(() => {
      if (this._destroyed || this.leaving || !this._voiceConn) return;
      if (this.queue.getCurrent() || !this.queue.isEmpty()) return;
      this.queue.add(track);
      this.playNext().catch(e => logger.error("[Player] Radio reconnect playNext error:", e.message));
    }, 3_000).unref?.();
  },

  /**
   * Start polling out-of-band ICY and Icecast metadata for live radio stations.
   * Updates songData.currentStreamTitle when changed and triggers dashboard update.
   * @param {object} songData
   * @private
   */
  _startRadioTitlePolling(songData) {
    this._stopRadioTitlePolling();
    if (!songData || songData.type !== "radio" || !songData.url) return;

    const poll = async () => {
      try {
        const current = this.queue.getCurrent();
        if (!current || current.type !== "radio" || current.url !== songData.url) {
          this._stopRadioTitlePolling();
          return;
        }
        const liveTitle = await fetchRadioStreamTitle(songData.url);
        if (liveTitle && liveTitle !== current.currentStreamTitle) {
          current.currentStreamTitle = liveTitle;
          songData.currentStreamTitle = liveTitle;
          logger.player(`[Player:${this._guildId}] Radio live title updated: ${liveTitle}`);
          this.emit("radioTitleUpdate", { track: current, title: liveTitle });
          this.dashboard?.playerUpdate?.({ type: "update" }, this);
        }
      } catch (e) {
        logger.player(`[Player:${this._guildId}] Radio metadata poll error: ${e?.message}`);
      }
    };

    poll();
    this._radioPollInterval = setInterval(poll, 25_000);
  },

  /**
   * Stop the active radio metadata polling timer.
   * @private
   */
  _stopRadioTitlePolling() {
    if (this._radioPollInterval) {
      clearInterval(this._radioPollInterval);
      this._radioPollInterval = null;
    }
  },

  /**
   * @private Clear the track-end timer.
   * @this {import('./Player.mjs').Player}
   */
  _clearTrackEndTimer() {
    if (this._trackEndTimer) {
      clearTimeout(this._trackEndTimer);
      this._trackEndTimer = null;
    }
    this._trackEndRemainingMs = null;
    this._clearPrefetchTimer();
  },

  /**
   * @private Clear the next-up pre-fetch timer.
   * @this {import('./Player.mjs').Player}
   */
  _clearPrefetchTimer() {
    if (this._prefetchTimer) {
      clearTimeout(this._prefetchTimer);
      this._prefetchTimer = null;
    }
  },

  /**
   * @private Pre-fetch the upcoming track in the queue: pre-resolves Lavalink
   * encoded payload if missing, and queries NodeLink /v4/trackstream in advance
   * so the next track begins with 0ms transition latency.
   * @this {import('./Player.mjs').Player}
   * @returns {Promise<void>}
   */
  async _prefetchNextTrack() {
    this._clearPrefetchTimer();
    if (this._destroyed || this.leaving || !this.queue) return;
    const nextTrack = typeof this.queue.peek === "function" ? this.queue.peek() : (this.queue.data?.[0] || null);
    if (!nextTrack || nextTrack.type === "radio" || nextTrack.type === "livestream") return;
    if (nextTrack._prefetchedDirect && Date.now() - (nextTrack._prefetchedDirect.cachedAt || 0) < 60_000) return;

    try {
      if (!nextTrack.encoded && nextTrack.url && nextTrack.url.startsWith("http") && this._lavalink && nextTrack.type !== "external" && nextTrack.type !== "attachment") {
        const nlInfo = this._lavalink.getNodeLinkInfo?.();
        if (nlInfo) {
          const protocol = nlInfo.secure ? "https" : "http";
          const baseUrl = protocol + "://" + nlInfo.host + ":" + nlInfo.port;
          const headers = { "Authorization": nlInfo.password };
          if (nlInfo.sessionId) headers["Session-Id"] = nlInfo.sessionId;
          if (this._guildId) headers["Guild-Id"] = this._guildId;

          const loadtracksUrl = baseUrl + "/v4/loadtracks?identifier=" + encodeURIComponent(nextTrack.url);
          const body = await this._request(loadtracksUrl, { headers }).catch(() => null);
          const track = body?.data?.tracks?.[0] ?? body?.tracks?.[0] ?? body?.data;
          const encoded = track?.encoded ?? track?.data;
          if (encoded && typeof encoded === "string") {
            nextTrack.encoded = encoded;
            logger.player(`[Player] Next track pre-resolved encoded payload: ${nextTrack.title || nextTrack.url}`);
          }
        }
      }

      if (nextTrack.encoded && this._audioBridge && typeof this._audioBridge._getTrackstreamUrl === "function") {
        const direct = await this._audioBridge._getTrackstreamUrl({
          encoded: nextTrack.encoded,
          guildId: this._guildId,
        }).catch(() => null);

        if (direct?.url) {
          nextTrack._prefetchedDirect = {
            url: direct.url,
            format: direct.format || "",
            cachedAt: Date.now(),
          };
          logger.player(`[Player] Next-up pre-fetch ready for: ${nextTrack.title || nextTrack.url} (format=${direct.format})`);
        }
      }
    } catch (e) {
      logger.player("[Player] Next-up pre-fetch ignored error: " + (e?.message || e));
    }
  },

  /**
   * @private Trigger pre-fetching if the current track is already near completion.
   * @this {import('./Player.mjs').Player}
   */
  _maybePrefetchNext() {
    if (!this.startedPlaying || this._paused || !this.queue?.getCurrent()) return;
    const current = this.queue.getCurrent();
    const totalMs = this._getTrackDurationMs(current);
    if (totalMs <= 0) return;
    const elapsedMs = Math.max(0, Date.now() - this.startedPlaying);
    const remainingMs = totalMs - elapsedMs;
    if (remainingMs <= 20_000) {
      this._prefetchNextTrack().catch(() => {});
    }
  },

  /**
   * @private Pause the track-end timer, saving remaining time.
   * @this {import('./Player.mjs').Player}
   */
  _pauseTrackEndTimer() {
    if (!this._trackEndTimer || !this._activeTrackOpt || this._activeTrackOpt.endMs <= 0) return;
    clearTimeout(this._trackEndTimer);
    const elapsedMs = Date.now() - this.startedPlaying;
    this._trackEndRemainingMs = Math.max(0, this._activeTrackOpt.endMs - elapsedMs);
    this._trackEndTimer = null;
  },

  /**
   * @private Resume the track-end timer.
   * @this {import('./Player.mjs').Player}
   */
  _resumeTrackEndTimer() {
    if (this._trackEndRemainingMs == null || this._trackEndRemainingMs <= 0 || !this._activeTrackOpt || this._activeTrackOpt.endMs <= 0) {
      this._trackEndRemainingMs = null;
      return;
    }
    const remainingMs = this._trackEndRemainingMs;
    const match = this._activeTrackOpt;
    this._trackEndTimer = setTimeout(() => this._onTrackEndTimeReached(match), remainingMs);
    this._trackEndRemainingMs = null;
  },

  /**
   * @private Recalculate and restart the track-end timer (after a seek).
   * @this {import('./Player.mjs').Player}
   */
  _recalcTrackEndTimer() {
    if (!this._activeTrackOpt || this._activeTrackOpt.endMs <= 0) return;
    this._clearTrackEndTimer();
    const elapsedMs = Date.now() - this.startedPlaying;
    const remainingMs = this._activeTrackOpt.endMs - elapsedMs;
    if (remainingMs <= 0) {
      this._onTrackEndTimeReached(this._activeTrackOpt);
      return;
    }
    const match = this._activeTrackOpt;
    this._trackEndTimer = setTimeout(() => this._onTrackEndTimeReached(match), remainingMs);
  },

  /**
   * @async Seek to a specific position in the currently playing track.
   * @this {import('./Player.mjs').Player}
   * @param {number} ms - Target position in milliseconds.
   * @returns {Promise<boolean>} True if seek succeeded, false otherwise.
   */
  async seekToPosition(ms) {
    if (!this._voiceConn || !this.queue.getCurrent()) return false;

    this._seeking = true;

    try {
      const current = this.queue.getCurrent();
      if (current?.url) {
        this.startedPlaying = Date.now() - ms;
        await this._playTrackViaBridge(current, { seekSeconds: ms / 1000 });
      }
      logger.player(`[Player] Seeked to ${ms}ms — adjusted startedPlaying`);

      this._recalcTrackEndTimer();

      return true;
    } catch (e) {
      this._seeking = false;
      logger.player(`[Player] Seek failed: ${e?.message ?? e}`);
      return false;
    } finally {
      this._seeking = false;
    }
  },

  /**
   * @async Apply an audio filter to playback. Stores filter metadata for
   * dashboard tracking; filters are applied server-side by NodeLink on the
   * next track. Requires the loadstream route (config.json ->
   * audio.allowLoadstream) — NodeLink server-side effects cannot run when the
   * bot is in trackstream-only mode, so activation is rejected with a reason.
   * @this {import('./Player.mjs').Player}
   * @param {object} filterPayload
   * @param {object|null} [filterMeta=null]
   * @returns {Promise<{ok: boolean, reason?: string, pending?: boolean}>}
   */
  async applyFilter(filterPayload, filterMeta = null) {
    if (!this._guildId) {
      return { ok: false, reason: "Player not bound to a guild." };
    }

    const current = this.queue.getCurrent();

    this.activeFilter = filterMeta ?? null;
    this.activeFilterPayload = filterMeta && Object.keys(filterPayload || {}).length > 0 ? filterPayload : null;
    this.emit("filter", this.activeFilter);

    if (!current?.encoded || !this._voiceConn) {
      return { ok: true, pending: true };
    }

    // Hot-apply filter immediately to currently playing song
    const pos = this.computePosition ? this.computePosition() : (Date.now() - (this.startedPlaying || Date.now()));
    try {
      await this.seekToPosition(Math.max(0, pos));
    } catch (e) {
      logger.warn("[Player] Hot-apply filter re-seek error:", e?.message);
    }

    return { ok: true };
  },

  /**
   * Clear any active audio filter.
   * @this {import('./Player.mjs').Player}
   */
  clearFilter() {
    this.activeFilter = null;
    this.activeFilterPayload = null;
    this.emit("filter", null);
    logger.warn("[Player] clearFilter: filters not supported in LiveKit mode");
  },

  /**
   * @private @async Look up per-user track options for the humans currently
   * in the player's channel.
   * @this {import('./Player.mjs').Player}
   * @param {object} songData
   * @returns {Promise<object|null>}
   */
  async _lookupTrackOptions(songData) {
    if (!this.trackOptions || !songData || songData.type === "radio") return null;
    if (!this._guildId || !this._channelId) return null;

    const userIds = [];
    if (this._voiceCache) {
      const humans = this._voiceCache.getHumansInChannel(
          cleanId(this._guildId),
          cleanId(this._channelId)
      );
      userIds.push(...humans);
    }

    if (userIds.length === 0) {
      try {
        const guild = this.client?.guilds?.get?.(this._guildId);
        const voiceStates = guild?.voice_states ?? guild?.voiceStates;
        if (voiceStates) {
          const entries = Array.isArray(voiceStates) ? voiceStates
              : typeof voiceStates.values === "function" ? [...voiceStates.values()]
                  : Object.values(voiceStates);
          for (const state of entries) {
            const ch = cleanId(state?.channelId ?? state?.channel_id ?? "");
            if (ch === cleanId(this._channelId)) {
              const uid = state?.userId ?? state?.user_id;
              const member = guild?.members?.get?.(uid);
              if (uid && !member?.user?.bot) userIds.push(uid);
            }
          }
        }
      } catch(e) { logger.warn("[Player] Voice state lookup error:", e?.message); }
    }

    if (userIds.length === 0) return null;

    const match = await this.trackOptions.getBestMatchForChannel(userIds, songData);
    return match || null;
  },

  /**
   * @private @async Auto-seek to a track options start position.
   * @this {import('./Player.mjs').Player}
   * @param {object} match
   */
  async _applyTrackOptionsSeek(match) {
    if (!match || match.startMs <= 0) return;
    const current = this.queue.getCurrent();
    if (!current?.url || !this._voiceConn || this.leaving) {
      logger.warn(`[Player] TrackOptions: cannot seek (encoded=${!!current?.encoded} lavalinkPlayer=${!!this.lavalinkPlayer} leaving=${this.leaving})`);
      return;
    }
    let seeked = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      await Utils.sleep(500);
      try {
        const result = await this.seekToPosition(match.startMs);
        if (result) {
          seeked = true;
          logger.player(`[Player] TrackOptions: auto-seeked to ${match.startMs}ms for user ${match.userId} (attempt ${attempt + 1})`);
          break;
        }
      } catch (e) {
        logger.warn(`[Player] TrackOptions auto-seek attempt ${attempt + 1} error:`, e.message);
      }
    }
    if (!seeked) {
      logger.warn(`[Player] TrackOptions: auto-seek to ${match.startMs}ms failed after all retries`);
    }
  },

  /**
   * @async Apply a track options match (custom start/end times) to the
   * currently playing track.
   * @this {import('./Player.mjs').Player}
   * @param {object} match - Track options match with startMs and optional endMs.
   * @returns {Promise<boolean>} True if applied successfully, false otherwise.
   */
  async applyTrackOption(match) {
    if (!match || !this._voiceConn || this._paused) return false;

    this._clearTrackEndTimer();
    this._activeTrackOpt = null;

    try {
      await this.seekToPosition(match.startMs || 0);
    } catch (e) {
      logger.warn("[Player] TrackOptions apply-seek error:", e.message);
      return false;
    }

    if (match.endMs > 0) {
      const elapsedMs = Date.now() - this.startedPlaying;
      const remainingMs = match.endMs - elapsedMs;
      if (remainingMs > 0) {
        this._activeTrackOpt = match;
        this._trackEndTimer = setTimeout(() => this._onTrackEndTimeReached(match), remainingMs);
      }
    } else {
      this._activeTrackOpt = match;
    }

    return true;
  },

  /**
   * @async Fetch lyrics for the currently playing track.
   * Primary: LRCLIB direct lookup with a cleaned artist/title query, scoring
   * every candidate by title, artist and duration agreement so a fuzzy hit on
   * the wrong song is never returned.
   * Fallback: NodeLink loadlyrics with the cleaned identifier (free-text).
   * @this {import('./Player.mjs').Player}
   * @returns {Promise<{text: string, source: string, synced: boolean, lines: Array}|null>}
   */
  async lyrics(customQuery = null) {
    let query;
    if (customQuery) {
      const parts = String(customQuery).split(/\s*[-–—]\s*/);
      let artist = null;
      let title = customQuery.trim();
      if (parts.length >= 2) {
        artist = parts[0].trim();
        title = parts.slice(1).join(" - ").trim();
      }
      query = {
        title: Utils.cleanTitle(title),
        artist: artist ? Utils.cleanTitle(artist) : null,
        candidates: [customQuery.trim(), `${artist || ""} ${title}`.trim()].filter(Boolean)
      };
    } else {
      const current = this.queue.getCurrent();
      if (!current) return null;
      query = this._buildLyricsQuery(current);
      if (!query.title) return null;
    }

    try {
      const result = await this._fetchVerifiedLyrics(query);
      if (result) return result;
    } catch (e) {
      logger.player(`[Lyrics] LRCLIB lookup failed: ${e.message}`);
    }

    const node = this._lavalink?.getNode?.() ?? null;
    if (node && query.candidates.length > 0) {
      try {
        const searchQuery = query.candidates.join(" ");
        const path = `/loadlyrics?identifier=${encodeURIComponent(searchQuery)}`;
        const results = await node.request(path);

        if (results?.data?.lines?.length) {
          return {
            text:   results.data.lines.map(l => l.text).join("\n"),
            source: "Lavalink",
            synced: results.data.lines.some(l => l.startTimeMs != null),
            lines:  results.data.lines,
          };
        }
      } catch (e) {
        logger.player(`[Lyrics] Lavalink REST lyrics failed: ${e.message}`);
      }
    }

    return null;
  },

  /**
   * @private Build a cleaned artist/title pair for lyrics lookups, preferring
   * real metadata (lastfm tags, provider artists) over the raw YouTube title,
   * and splitting "Artist - Song" titles when no artist metadata exists.
   * @this {import('./Player.mjs').Player}
   * @param {object} current - Queue track.
   * @returns {{artist: string, title: string, candidates: string[]}}
   */
  _buildLyricsQuery(current) {
    const rawTitle = Utils.cleanTitle(current.title ?? "");
    let artist = Utils.cleanArtistName(
        current.lastfm?.artist
        || current.artists?.[0]?.name
        || current.author?.name
        || ""
    );

    let title = rawTitle;
    if (artist) {
      const prefix = artist + " - ";
      if (title.toLowerCase().startsWith(prefix.toLowerCase())) {
        title = title.slice(prefix.length).trim();
      }
    } else {
      const split = rawTitle.match(/^(.+?)\s+-\s+(.+)$/);
      if (split) {
        artist = Utils.cleanArtistName(split[1]);
        title = split[2].trim();
      }
    }

    const candidates = [];
    if (artist && title) candidates.push(`${artist} ${title}`);
    if (title && !candidates.length) candidates.push(title);

    return { artist, title, candidates };
  },

  /**
   * @private Query LRCLIB for lyrics and return only a verified match.
   * @this {import('./Player.mjs').Player}
   * @param {{artist: string, title: string}} query
   * @returns {Promise<{text: string, source: string, synced: boolean, lines: Array}|null>}
   */
  async _fetchVerifiedLyrics(query) {
    const current = this.queue.getCurrent();
    const durationMs = current ? this._getTrackDurationMs(current) : 0;
    const durationSec = durationMs > 0 ? Math.round(durationMs / 1000) : null;
    const headers = { "User-Agent": "FluxerBot/1.0 (music bot lyrics lookup)" };

    const urls = [];
    if (query.artist) {
      const p1 = new URLSearchParams({ track_name: query.title, artist_name: query.artist });
      urls.push("https://lrclib.net/api/search?" + p1.toString());
    }
    const p2 = new URLSearchParams({ q: query.candidates.join(" ") || query.title });
    urls.push("https://lrclib.net/api/search?" + p2.toString());

    let candidates = [];
    for (const url of urls) {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) continue;
      const body = await res.json();
      if (Array.isArray(body) && body.length) {
        candidates = body;
        break;
      }
    }
    if (!candidates.length) return null;

    const best = Utils.pickBestLyrics(candidates, {
      title: query.title,
      artist: query.artist,
      durationSec,
    }) || candidates[0];
    if (!best) return null;

    if (best.instrumental) {
      return { text: "♪", source: "LRCLIB", synced: false, lines: [] };
    }

    const parsed = Utils.parseSyncedLyrics(best.syncedLyrics);
    if (parsed) {
      return {
        text:   parsed.map(l => l.text).join("\n"),
        source: "LRCLIB",
        synced: true,
        lines:  parsed,
      };
    }
    if (best.plainLyrics) {
      const text = String(best.plainLyrics).trim();
      return {
        text,
        source: "LRCLIB",
        synced: false,
        lines:  text.split("\n").map(l => ({ text: l })),
      };
    }
    return null;
  },
};

export default PlaybackMixin;
export { PlaybackMixin };
