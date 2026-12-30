/**
 * @module src/music/GuildStats
 * @description Persistent per-guild and global music analytics engine.
 * Backed by MySQL relational tables and Redis atomic counters/sorted sets.
 */

import { logger } from "../core/Logger.mjs";

const REDIS_GUILD_PREFIX = "fluxer:stats:guild:";
const REDIS_GLOBAL_PLAYS = "fluxer:stats:global:plays";
const REDIS_GLOBAL_SONGS = "fluxer:stats:global:songs";

/**
 * Format 24-hour index into standard 12-hour display.
 * @param {number} hour
 * @returns {string}
 */
function formatHour(hour) {
  const h = Number(hour) % 24;
  const period = h >= 12 ? "PM" : "AM";
  const display = h % 12 === 0 ? 12 : h % 12;
  return `${display}:00 ${period}`;
}

class GuildStatsManager {
  constructor() {
    /** @type {Map<string, object>} */
    this._cache = new Map();
    this._pool = null;
    this._redis = null;
  }

  /**
   * Set centralized MySQL connection pool and initialize tables.
   * @param {object} pool
   */
  setPool(pool) {
    this._pool = pool;
    this._initDatabase().catch((e) => {
      logger.warn("[GuildStats] Database init error:", e?.message);
    });
  }

  /**
   * Set Redis manager instance for fast caching and atomic score increments.
   * @param {object} redisHandler
   */
  setRedis(redisHandler) {
    this._redis = redisHandler;
  }

  /**
   * Initialize MySQL schema for guild track records and aggregated song counters.
   * @private
   */
  async _initDatabase() {
    if (!this._pool) return;
    try {
      await this._pool.execute(`
        CREATE TABLE IF NOT EXISTS \`guild_track_stats\` (
          \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
          \`guild_id\` VARCHAR(32) NOT NULL,
          \`title\` VARCHAR(255) NOT NULL,
          \`artist\` VARCHAR(255) NOT NULL,
          \`duration_ms\` BIGINT NOT NULL DEFAULT 0,
          \`user_id\` VARCHAR(32) NULL,
          \`hour_played\` TINYINT NOT NULL DEFAULT 0,
          \`played_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          INDEX \`idx_guild_time\` (\`guild_id\`, \`played_at\`),
          INDEX \`idx_global_time\` (\`played_at\`),
          INDEX \`idx_guild_user\` (\`guild_id\`, \`user_id\`),
          INDEX \`idx_user_time\` (\`user_id\`, \`played_at\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      await this._pool.execute(`
        CREATE TABLE IF NOT EXISTS \`guild_song_counts\` (
          \`guild_id\` VARCHAR(32) NOT NULL,
          \`song_key\` VARCHAR(255) NOT NULL,
          \`title\` VARCHAR(255) NOT NULL,
          \`artist\` VARCHAR(255) NOT NULL,
          \`play_count\` BIGINT NOT NULL DEFAULT 1,
          \`duration_ms\` BIGINT NOT NULL DEFAULT 0,
          \`last_played\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (\`guild_id\`, \`song_key\`),
          INDEX \`idx_guild_plays\` (\`guild_id\`, \`play_count\` DESC)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);

      /* Add supplementary indexes if tables already exist */
      try {
        await this._pool.execute("CREATE INDEX `idx_guild_user` ON `guild_track_stats` (`guild_id`, `user_id`);");
      } catch (_) {}
      try {
        await this._pool.execute("CREATE INDEX `idx_user_time` ON `guild_track_stats` (`user_id`, `played_at`);");
      } catch (_) {}
      try {
        await this._pool.execute("CREATE INDEX `idx_guild_artist` ON `guild_track_stats` (`guild_id`, `artist`(64));");
      } catch (_) {}
      try {
        await this._pool.execute("CREATE INDEX `idx_guild_title` ON `guild_track_stats` (`guild_id`, `title`(64));");
      } catch (_) {}
    } catch (e) {
      logger.warn("[GuildStats] Failed to initialize MySQL tables:", e?.message);
    }
  }

  /**
   * Get or load in-memory guild stats object.
   * @param {string} guildId
   * @returns {object}
   */
  _getGuildData(guildId) {
    if (!guildId) return null;
    if (this._cache.has(guildId)) {
      return this._cache.get(guildId);
    }

    const data = {
      guildId,
      totalPlays: 0,
      totalDurationMs: 0,
      hourly: new Array(24).fill(0),
      users: {},
      songs: {},
      recent: [],
    };

    this._cache.set(guildId, data);
    return data;
  }

  /**
   * Record a track playback event for a specific guild into SQL, Redis, and file cache.
   * @param {object} param0
   * @param {string} param0.guildId
   * @param {object} param0.track
   * @param {string|null} [param0.userId]
   */
  recordPlay({ guildId, track, userId = null }) {
    if (!guildId || !track) return;
    const data = this._getGuildData(guildId);
    if (!data) return;

    const title = track.title || "Unknown Track";
    const artist = track.artist || (typeof track.author === "object" ? track.author?.name : track.author) || "Unknown Artist";
    const durationMs = (() => {
      const d = track.duration;
      if (!d) return 0;
      if (typeof d === "object" && d?.seconds) return d.seconds * 1000;
      if (typeof d === "number") return d;
      return 0;
    })();

    data.totalPlays += 1;
    data.totalDurationMs += durationMs;

    const currentHour = new Date().getHours();
    data.hourly[currentHour] = (data.hourly[currentHour] || 0) + 1;

    if (userId && typeof userId === "string" && userId !== "system") {
      data.users[userId] = (data.users[userId] || 0) + 1;
    }

    const songKey = `${title}:::${artist}`;
    if (!data.songs[songKey]) {
      data.songs[songKey] = { title, artist, count: 0, durationMs };
    }
    data.songs[songKey].count += 1;

    data.recent.unshift({
      title,
      artist,
      durationMs,
      userId: userId || null,
      ts: Date.now(),
    });

    if (data.recent.length > 1000) {
      data.recent.length = 1000;
    }

    if (guildId !== "global") {
      const globalData = this._getGuildData("global");
      if (globalData) {
        globalData.totalPlays += 1;
        globalData.totalDurationMs += durationMs;
        globalData.hourly[currentHour] = (globalData.hourly[currentHour] || 0) + 1;
        if (!globalData.guilds) globalData.guilds = {};
        globalData.guilds[guildId] = (globalData.guilds[guildId] || 0) + 1;
        if (userId && typeof userId === "string" && userId !== "system") {
          if (!globalData.users) globalData.users = {};
          globalData.users[userId] = (globalData.users[userId] || 0) + 1;
        }
        if (!globalData.songs[songKey]) {
          globalData.songs[songKey] = { title, artist, count: 0, durationMs };
        }
        globalData.songs[songKey].count += 1;
        globalData.recent.unshift({
          title,
          artist,
          durationMs,
          userId: userId || null,
          guildId,
          ts: Date.now(),
        });
        if (globalData.recent.length > 2000) {
          globalData.recent.length = 2000;
        }
      }
    }

    /* Asynchronous MySQL persistence */
    if (this._pool) {
      this._pool.execute(`
        INSERT INTO \`guild_track_stats\` (\`guild_id\`, \`title\`, \`artist\`, \`duration_ms\`, \`user_id\`, \`hour_played\`, \`played_at\`)
        VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP);
      `, [guildId, title.slice(0, 255), artist.slice(0, 255), durationMs, userId || null, currentHour]).catch((err) => {
        logger.warn("[GuildStats] MySQL insert error:", err?.message);
      });

      this._pool.execute(`
        INSERT INTO \`guild_song_counts\` (\`guild_id\`, \`song_key\`, \`title\`, \`artist\`, \`play_count\`, \`duration_ms\`, \`last_played\`)
        VALUES (?, ?, ?, ?, 1, ?, CURRENT_TIMESTAMP)
        ON DUPLICATE KEY UPDATE \`play_count\` = \`play_count\` + 1, \`last_played\` = CURRENT_TIMESTAMP;
      `, [guildId, songKey.slice(0, 255), title.slice(0, 255), artist.slice(0, 255), durationMs]).catch(() => {});

      if (guildId !== "global") {
        this._pool.execute(`
          INSERT INTO \`guild_track_stats\` (\`guild_id\`, \`title\`, \`artist\`, \`duration_ms\`, \`user_id\`, \`hour_played\`, \`played_at\`)
          VALUES ('global', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP);
        `, [title.slice(0, 255), artist.slice(0, 255), durationMs, userId || null, currentHour]).catch(() => {});

        this._pool.execute(`
          INSERT INTO \`guild_song_counts\` (\`guild_id\`, \`song_key\`, \`title\`, \`artist\`, \`play_count\`, \`duration_ms\`, \`last_played\`)
          VALUES ('global', ?, ?, ?, 1, ?, CURRENT_TIMESTAMP)
          ON DUPLICATE KEY UPDATE \`play_count\` = \`play_count\` + 1, \`last_played\` = CURRENT_TIMESTAMP;
        `, [songKey.slice(0, 255), title.slice(0, 255), artist.slice(0, 255), durationMs]).catch(() => {});
      }
    }

    /* Asynchronous Redis atomic increments */
    const client = this._redis?.client;
    if (client && client.isOpen) {
      client.incrBy(`${REDIS_GUILD_PREFIX}${guildId}:plays`, 1).catch(() => {});
      client.incrBy(REDIS_GLOBAL_PLAYS, 1).catch(() => {});
      client.zIncrBy(`${REDIS_GUILD_PREFIX}${guildId}:songs`, 1, songKey).catch(() => {});
      client.zIncrBy(REDIS_GLOBAL_SONGS, 1, songKey).catch(() => {});
    }
  }

  /**
   * Get top tracks for a guild with timeframe filtering.
   * @param {string} guildId
   * @param {string} [timeframe="month"] - "week" | "month" | "all"
   * @param {number} [limit=10]
   * @returns {Promise<{tracks: Array, topArtist: {name: string, count: number}|null}>}
   */
  async getTopTracks(guildId, timeframe = "month", limit = 10) {
    const lim = Math.max(1, Math.min(100, Number(limit) || 10));

    if (this._pool) {
      try {
        let sql = "";
        let params = [];
        if (timeframe === "day") {
          sql = `
            SELECT \`title\`, \`artist\`, COUNT(*) as count, MAX(\`duration_ms\`) as durationMs
            FROM \`guild_track_stats\`
            WHERE \`guild_id\` = ? AND \`played_at\` >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
            GROUP BY \`title\`, \`artist\`
            ORDER BY count DESC
            LIMIT ?;
          `;
          params = [guildId, lim];
        } else if (timeframe === "week") {
          sql = `
            SELECT \`title\`, \`artist\`, COUNT(*) as count, MAX(\`duration_ms\`) as durationMs
            FROM \`guild_track_stats\`
            WHERE \`guild_id\` = ? AND \`played_at\` >= DATE_SUB(NOW(), INTERVAL 7 DAY)
            GROUP BY \`title\`, \`artist\`
            ORDER BY count DESC
            LIMIT ?;
          `;
          params = [guildId, lim];
        } else if (timeframe === "month") {
          sql = `
            SELECT \`title\`, \`artist\`, COUNT(*) as count, MAX(\`duration_ms\`) as durationMs
            FROM \`guild_track_stats\`
            WHERE \`guild_id\` = ? AND \`played_at\` >= DATE_SUB(NOW(), INTERVAL 30 DAY)
            GROUP BY \`title\`, \`artist\`
            ORDER BY count DESC
            LIMIT ?;
          `;
          params = [guildId, lim];
        } else if (timeframe === "year") {
          sql = `
            SELECT \`title\`, \`artist\`, COUNT(*) as count, MAX(\`duration_ms\`) as durationMs
            FROM \`guild_track_stats\`
            WHERE \`guild_id\` = ? AND \`played_at\` >= DATE_SUB(NOW(), INTERVAL 365 DAY)
            GROUP BY \`title\`, \`artist\`
            ORDER BY count DESC
            LIMIT ?;
          `;
          params = [guildId, lim];
        } else {
          sql = `
            SELECT \`title\`, \`artist\`, \`play_count\` as count, \`duration_ms\` as durationMs
            FROM \`guild_song_counts\`
            WHERE \`guild_id\` = ?
            ORDER BY count DESC
            LIMIT ?;
          `;
          params = [guildId, lim];
        }

        let [rows] = await this._pool.execute(sql, params);
        if (rows && rows.length > 0) {
          const artistMap = {};
          const tracks = rows.map((r) => {
            const c = Number(r.count) || 0;
            if (r.artist && r.artist !== "Unknown Artist") {
              artistMap[r.artist] = (artistMap[r.artist] || 0) + c;
            }
            return {
              title: r.title,
              artist: r.artist,
              count: c,
              durationMs: Number(r.durationMs) || 0,
            };
          });

          const sortedArtists = Object.entries(artistMap).sort((a, b) => b[1] - a[1]);
          const topArtist = sortedArtists.length > 0 ? { name: sortedArtists[0][0], count: sortedArtists[0][1] } : null;

          return { tracks, topArtist };
        }
      } catch (err) {
        logger.warn("[GuildStats] MySQL getTopTracks error:", err?.message);
      }
    }

    /* Fallback to local memory/file cache */
    const data = this._getGuildData(guildId);
    if (!data || data.totalPlays === 0) {
      return { tracks: [], topArtist: null };
    }

    let trackMap = {};
    const artistMap = {};

    if (timeframe === "all") {
      trackMap = data.songs;
      for (const item of Object.values(trackMap)) {
        artistMap[item.artist] = (artistMap[item.artist] || 0) + item.count;
      }
    } else {
      const now = Date.now();
      let cutoff = now - 30 * 86_400_000;
      if (timeframe === "day") {
        cutoff = now - 86_400_000;
      } else if (timeframe === "week") {
        cutoff = now - 7 * 86_400_000;
      } else if (timeframe === "year") {
        cutoff = now - 365 * 86_400_000;
      }
      for (const p of data.recent) {
        if (p.ts >= cutoff) {
          const k = `${p.title}:::${p.artist}`;
          if (!trackMap[k]) {
            trackMap[k] = { title: p.title, artist: p.artist, count: 0, durationMs: p.durationMs };
          }
          trackMap[k].count += 1;
          artistMap[p.artist] = (artistMap[p.artist] || 0) + 1;
        }
      }
    }

    let tracks = Object.values(trackMap)
      .sort((a, b) => b.count - a.count)
      .slice(0, lim);

    if (tracks.length === 0 && Object.keys(data.songs || {}).length > 0) {
      trackMap = data.songs;
      for (const item of Object.values(trackMap)) {
        artistMap[item.artist] = (artistMap[item.artist] || 0) + item.count;
      }
      tracks = Object.values(trackMap)
        .sort((a, b) => b.count - a.count)
        .slice(0, lim);
    }

    let topArtist = null;
    const sortedArtists = Object.entries(artistMap).sort((a, b) => b[1] - a[1]);
    if (sortedArtists.length > 0 && sortedArtists[0][0] !== "Unknown Artist") {
      topArtist = { name: sortedArtists[0][0], count: sortedArtists[0][1] };
    }

    return { tracks, topArtist };
  }

  /**
   * Get global top tracks across all servers.
   * @param {number} [limit=10]
   * @returns {Promise<{tracks: Array, topArtist: {name: string, count: number}|null}>}
   */
  async getGlobalTopTracks(limit = 10) {
    const lim = Math.max(1, Math.min(100, Number(limit) || 10));

    if (this._pool) {
      try {
        let [rows] = await this._pool.execute(`
          SELECT \`title\`, \`artist\`, \`play_count\` as count, \`duration_ms\` as durationMs
          FROM \`guild_song_counts\`
          WHERE \`guild_id\` = 'global'
          ORDER BY count DESC
          LIMIT ?;
        `, [lim]);

        if (!rows || rows.length === 0) {
          const [aggRows] = await this._pool.execute(`
            SELECT \`title\`, \`artist\`, SUM(\`play_count\`) as count, MAX(\`duration_ms\`) as durationMs
            FROM \`guild_song_counts\`
            WHERE \`guild_id\` != 'global'
            GROUP BY \`title\`, \`artist\`
            ORDER BY count DESC
            LIMIT ?;
          `, [lim]);
          if (aggRows && aggRows.length > 0) {
            rows = aggRows;
          }
        }

        if (rows && rows.length > 0) {
          const artistMap = {};
          const tracks = rows.map((r) => {
            const c = Number(r.count) || 0;
            if (r.artist && r.artist !== "Unknown Artist") {
              artistMap[r.artist] = (artistMap[r.artist] || 0) + c;
            }
            return {
              title: r.title,
              artist: r.artist,
              count: c,
              durationMs: Number(r.durationMs) || 0,
            };
          });

          const sortedArtists = Object.entries(artistMap).sort((a, b) => b[1] - a[1]);
          const topArtist = sortedArtists.length > 0 ? { name: sortedArtists[0][0], count: sortedArtists[0][1] } : null;

          return { tracks, topArtist };
        }
      } catch (err) {
        logger.warn("[GuildStats] MySQL getGlobalTopTracks error:", err?.message);
      }
    }

    /* Fallback to local global cache */
    const globalData = this._getGuildData("global");
    if (!globalData || globalData.totalPlays === 0) {
      return { tracks: [], topArtist: null };
    }
    const tracks = Object.values(globalData.songs || {})
      .sort((a, b) => b.count - a.count)
      .slice(0, lim);

    const artistMap = {};
    for (const item of Object.values(globalData.songs || {})) {
      if (item.artist && item.artist !== "Unknown Artist") {
        artistMap[item.artist] = (artistMap[item.artist] || 0) + item.count;
      }
    }
    const sortedArtists = Object.entries(artistMap).sort((a, b) => b[1] - a[1]);
    const topArtist = sortedArtists.length > 0 ? { name: sortedArtists[0][0], count: sortedArtists[0][1] } : null;

    return { tracks, topArtist };
  }

  /**
   * Get community monthly wrapped summary statistics.
   * @param {string} guildId
   * @returns {Promise<object|null>}
   */
  async getWrapped(guildId) {
    if (this._pool) {
      try {
        const [sumRows] = await this._pool.execute(`
          SELECT COUNT(*) as totalTracks, COALESCE(SUM(\`duration_ms\`), 0) as totalDurationMs
          FROM \`guild_track_stats\`
          WHERE \`guild_id\` = ?;
        `, [guildId]);

        const totalTracks = Number(sumRows?.[0]?.totalTracks) || 0;
        if (totalTracks > 0) {
          const totalDurationMs = Number(sumRows?.[0]?.totalDurationMs) || 0;
          const totalHours = Math.round((totalDurationMs / 3_600_000) * 10) / 10;

          const [hourRows] = await this._pool.execute(`
            SELECT \`hour_played\`, COUNT(*) as count
            FROM \`guild_track_stats\`
            WHERE \`guild_id\` = ?
            GROUP BY \`hour_played\`
            ORDER BY count DESC
            LIMIT 1;
          `, [guildId]);
          const peakHour = hourRows?.[0] ? formatHour(hourRows[0].hour_played) : "12:00 PM";

          const [userRows] = await this._pool.execute(`
            SELECT \`user_id\`, COUNT(*) as count
            FROM \`guild_track_stats\`
            WHERE \`guild_id\` = ? AND \`user_id\` IS NOT NULL AND \`user_id\` != 'system'
            GROUP BY \`user_id\`
            ORDER BY count DESC
            LIMIT 1;
          `, [guildId]);
          const topUserId = userRows?.[0]?.user_id || null;
          const topUserPlays = Number(userRows?.[0]?.count) || 0;

          const [trackRows] = await this._pool.execute(`
            SELECT \`title\`, \`artist\`, \`play_count\` as count, \`duration_ms\` as durationMs
            FROM \`guild_song_counts\`
            WHERE \`guild_id\` = ?
            ORDER BY count DESC
            LIMIT 5;
          `, [guildId]);

          const topTracks = (trackRows || []).map((r) => ({
            title: r.title,
            artist: r.artist,
            count: Number(r.count) || 0,
            durationMs: Number(r.durationMs) || 0,
          }));

          return {
            totalHours,
            totalTracks,
            peakHour,
            topUserId,
            topUserPlays,
            topTracks,
          };
        }
      } catch (err) {
        logger.warn("[GuildStats] MySQL getWrapped error:", err?.message);
      }
    }

    /* Fallback to local memory/file cache */
    const data = this._getGuildData(guildId);
    if (!data || data.totalPlays === 0) {
      return null;
    }

    const totalHours = Math.round((data.totalDurationMs / 3_600_000) * 10) / 10;

    let peakHourIndex = 0;
    let peakHourCount = 0;
    for (let i = 0; i < 24; i++) {
      if ((data.hourly[i] || 0) > peakHourCount) {
        peakHourCount = data.hourly[i];
        peakHourIndex = i;
      }
    }

    let topUserId = null;
    let topUserPlays = 0;
    for (const [uid, count] of Object.entries(data.users || {})) {
      if (count > topUserPlays) {
        topUserPlays = count;
        topUserId = uid;
      }
    }

    const topTracks = Object.values(data.songs || {})
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    return {
      totalHours,
      totalTracks: data.totalPlays,
      peakHour: formatHour(peakHourIndex),
      topUserId,
      topUserPlays,
      topTracks,
    };
  }

  /**
   * Get global wrapped recap across all servers.
   * @param {number} [fallbackServerCount=0]
   * @returns {Promise<object|null>}
   */
  async getGlobalWrapped(fallbackServerCount = 0) {
    if (this._pool) {
      try {
        const [sumRows] = await this._pool.execute(`
          SELECT COUNT(*) as totalTracks, COALESCE(SUM(\`duration_ms\`), 0) as totalDurationMs, COUNT(DISTINCT \`guild_id\`) as totalGuilds
          FROM \`guild_track_stats\`
          WHERE \`guild_id\` != 'global';
        `);

        const totalTracks = Number(sumRows?.[0]?.totalTracks) || 0;
        if (totalTracks > 0) {
          const totalDurationMs = Number(sumRows?.[0]?.totalDurationMs) || 0;
          const totalHours = Math.round((totalDurationMs / 3_600_000) * 10) / 10;
          const totalGuilds = Math.max(fallbackServerCount, Number(sumRows?.[0]?.totalGuilds) || 1);

          const [hourRows] = await this._pool.execute(`
            SELECT \`hour_played\`, COUNT(*) as count
            FROM \`guild_track_stats\`
            GROUP BY \`hour_played\`
            ORDER BY count DESC
            LIMIT 1;
          `);
          const peakHour = hourRows?.[0] ? formatHour(hourRows[0].hour_played) : "12:00 PM";

          let [trackRows] = await this._pool.execute(`
            SELECT \`title\`, \`artist\`, \`play_count\` as count, \`duration_ms\` as durationMs
            FROM \`guild_song_counts\`
            WHERE \`guild_id\` = 'global'
            ORDER BY count DESC
            LIMIT 5;
          `);
          if (!trackRows || trackRows.length === 0) {
            const [aggRows] = await this._pool.execute(`
              SELECT \`title\`, \`artist\`, SUM(\`play_count\`) as count, MAX(\`duration_ms\`) as durationMs
              FROM \`guild_song_counts\`
              WHERE \`guild_id\` != 'global'
              GROUP BY \`title\`, \`artist\`
              ORDER BY count DESC
              LIMIT 5;
            `);
            if (aggRows && aggRows.length > 0) {
              trackRows = aggRows;
            }
          }

          const topTracks = (trackRows || []).map((r) => ({
            title: r.title,
            artist: r.artist,
            count: Number(r.count) || 0,
            durationMs: Number(r.durationMs) || 0,
          }));

          return {
            totalHours,
            totalTracks,
            peakHour,
            totalGuilds,
            topTracks,
          };
        }
      } catch (err) {
        logger.warn("[GuildStats] MySQL getGlobalWrapped error:", err?.message);
      }
    }

    /* Fallback to local memory/file cache */
    const globalData = this._getGuildData("global");
    if (!globalData || globalData.totalPlays === 0) {
      return null;
    }

    const totalHours = Math.round((globalData.totalDurationMs / 3_600_000) * 10) / 10;

    let peakHourIndex = 0;
    let peakHourCount = 0;
    for (let i = 0; i < 24; i++) {
      if ((globalData.hourly[i] || 0) > peakHourCount) {
        peakHourCount = globalData.hourly[i];
        peakHourIndex = i;
      }
    }

    const totalGuilds = Math.max(
      fallbackServerCount,
      Object.keys(globalData.guilds || {}).length,
      1
    );

    const topTracks = Object.values(globalData.songs || {})
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    return {
      totalHours,
      totalTracks: globalData.totalPlays,
      peakHour: formatHour(peakHourIndex),
      totalGuilds,
      topTracks,
    };
  }

  /**
   * Get personal listening statistics for a specific user in a guild (or global network).
   * @param {string} guildId
   * @param {string} userId
   * @returns {Promise<object|null>}
   */
  async getUserStats(guildId, userId) {
    if (!userId) return null;

    if (this._pool) {
      try {
        const isGlobalScope = guildId === "global";
        const sumSql = isGlobalScope
          ? "SELECT COUNT(*) as totalTracks, COALESCE(SUM(`duration_ms`), 0) as totalDurationMs FROM `guild_track_stats` WHERE `user_id` = ?;"
          : "SELECT COUNT(*) as totalTracks, COALESCE(SUM(`duration_ms`), 0) as totalDurationMs FROM `guild_track_stats` WHERE `guild_id` = ? AND `user_id` = ?;";
        const sumParams = isGlobalScope ? [userId] : [guildId, userId];

        let [sumRows] = await this._pool.execute(sumSql, sumParams);
        let totalTracks = Number(sumRows?.[0]?.totalTracks) || 0;
        let isGlobalFallback = false;

        if (totalTracks === 0 && !isGlobalScope) {
          const [globalSumRows] = await this._pool.execute(
            "SELECT COUNT(*) as totalTracks, COALESCE(SUM(`duration_ms`), 0) as totalDurationMs FROM `guild_track_stats` WHERE `user_id` = ?;",
            [userId]
          );
          if (Number(globalSumRows?.[0]?.totalTracks) > 0) {
            sumRows = globalSumRows;
            totalTracks = Number(globalSumRows[0].totalTracks);
            isGlobalFallback = true;
          }
        }

        if (totalTracks > 0) {
          const totalDurationMs = Number(sumRows?.[0]?.totalDurationMs) || 0;
          const totalHours = Math.round((totalDurationMs / 3_600_000) * 10) / 10;
          const effectiveGlobal = isGlobalScope || isGlobalFallback;

          const hourSql = effectiveGlobal
            ? "SELECT `hour_played`, COUNT(*) as count FROM `guild_track_stats` WHERE `user_id` = ? GROUP BY `hour_played` ORDER BY count DESC LIMIT 1;"
            : "SELECT `hour_played`, COUNT(*) as count FROM `guild_track_stats` WHERE `guild_id` = ? AND `user_id` = ? GROUP BY `hour_played` ORDER BY count DESC LIMIT 1;";
          const hourParams = effectiveGlobal ? [userId] : [guildId, userId];

          const [hourRows] = await this._pool.execute(hourSql, hourParams);
          const peakHour = hourRows?.[0] ? formatHour(hourRows[0].hour_played) : "12:00 PM";

          const trackSql = effectiveGlobal
            ? "SELECT `title`, `artist`, COUNT(*) as count, MAX(`duration_ms`) as durationMs FROM `guild_track_stats` WHERE `user_id` = ? GROUP BY `title`, `artist` ORDER BY count DESC LIMIT 5;"
            : "SELECT `title`, `artist`, COUNT(*) as count, MAX(`duration_ms`) as durationMs FROM `guild_track_stats` WHERE `guild_id` = ? AND `user_id` = ? GROUP BY `title`, `artist` ORDER BY count DESC LIMIT 5;";
          const trackParams = effectiveGlobal ? [userId] : [guildId, userId];

          const [trackRows] = await this._pool.execute(trackSql, trackParams);
          const topTracks = (trackRows || []).map((r) => ({
            title: r.title,
            artist: r.artist,
            count: Number(r.count) || 0,
            durationMs: Number(r.durationMs) || 0,
          }));

          const artistMap = {};
          for (const t of topTracks) {
            if (t.artist && t.artist !== "Unknown Artist") {
              artistMap[t.artist] = (artistMap[t.artist] || 0) + t.count;
            }
          }
          const sortedArtists = Object.entries(artistMap).sort((a, b) => b[1] - a[1]);
          let topArtist = sortedArtists.length > 0 ? { name: sortedArtists[0][0], count: sortedArtists[0][1] } : null;

          /* Compute true top artist across all user plays instead of only the top 5 tracks */
          try {
            const topArtistSql = effectiveGlobal
              ? "SELECT `artist`, COUNT(*) as count FROM `guild_track_stats` WHERE `user_id` = ? AND `artist` != 'Unknown Artist' AND `artist` != '' GROUP BY `artist` ORDER BY count DESC LIMIT 1;"
              : "SELECT `artist`, COUNT(*) as count FROM `guild_track_stats` WHERE `guild_id` = ? AND `user_id` = ? AND `artist` != 'Unknown Artist' AND `artist` != '' GROUP BY `artist` ORDER BY count DESC LIMIT 1;";
            const [taRows] = await this._pool.execute(topArtistSql, effectiveGlobal ? [userId] : [guildId, userId]);
            if (taRows?.[0]?.artist) {
              topArtist = { name: taRows[0].artist, count: Number(taRows[0].count) || 0 };
            }
          } catch (_) {}

          const lbSql = effectiveGlobal
            ? "SELECT `user_id`, COUNT(*) as plays FROM `guild_track_stats` WHERE `user_id` IS NOT NULL AND `user_id` != 'system' GROUP BY `user_id` ORDER BY plays DESC;"
            : "SELECT `user_id`, COUNT(*) as plays FROM `guild_track_stats` WHERE `guild_id` = ? AND `user_id` IS NOT NULL AND `user_id` != 'system' GROUP BY `user_id` ORDER BY plays DESC;";
          const lbParams = effectiveGlobal ? [] : [guildId];

          const [leaderboardRows] = await this._pool.execute(lbSql, lbParams);
          let djRank = 1;
          let totalDjs = 1;
          if (leaderboardRows && leaderboardRows.length > 0) {
            totalDjs = leaderboardRows.length;
            const idx = leaderboardRows.findIndex((r) => String(r.user_id) === String(userId));
            if (idx !== -1) {
              djRank = idx + 1;
            }
          }

          return {
            totalTracks,
            totalHours,
            peakHour,
            topTracks,
            topArtist,
            djRank,
            totalDjs,
            isGlobalFallback,
          };
        }
      } catch (err) {
        logger.warn("[GuildStats] MySQL getUserStats error:", err?.message);
      }
    }

    /* Fallback to local memory/file cache */
    let data = this._getGuildData(guildId);
    let totalTracks = Number(data?.users?.[userId]) || 0;
    let isGlobalFallback = false;

    if (totalTracks === 0 && guildId !== "global") {
      const globalData = this._getGuildData("global");
      if (Number(globalData?.users?.[userId]) > 0) {
        data = globalData;
        totalTracks = Number(globalData.users[userId]);
        isGlobalFallback = true;
      }
    }

    if (!data || totalTracks === 0) return null;

    const userTracks = (data.recent || []).filter((r) => String(r.userId) === String(userId));
    let totalDurationMs = 0;
    const songMap = {};
    const artistMap = {};
    const hourMap = {};

    for (const item of userTracks) {
      totalDurationMs += Number(item.durationMs) || 0;
      const k = `${item.title}:::${item.artist}`;
      if (!songMap[k]) {
        songMap[k] = { title: item.title, artist: item.artist, count: 0 };
      }
      songMap[k].count += 1;
      if (item.artist && item.artist !== "Unknown Artist") {
        artistMap[item.artist] = (artistMap[item.artist] || 0) + 1;
      }
      const hr = new Date(item.ts || Date.now()).getHours();
      hourMap[hr] = (hourMap[hr] || 0) + 1;
    }

    const totalHours = Math.round((totalDurationMs / 3_600_000) * 10) / 10;
    const topTracks = Object.values(songMap)
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    const sortedArtists = Object.entries(artistMap).sort((a, b) => b[1] - a[1]);
    const topArtist = sortedArtists.length > 0 ? { name: sortedArtists[0][0], count: sortedArtists[0][1] } : null;

    let peakHourIndex = 12;
    let peakHourCount = 0;
    for (const [hr, cnt] of Object.entries(hourMap)) {
      if (cnt > peakHourCount) {
        peakHourCount = cnt;
        peakHourIndex = Number(hr);
      }
    }
    const peakHour = formatHour(peakHourIndex);

    const sortedUsers = Object.entries(data.users || {}).sort((a, b) => b[1] - a[1]);
    const totalDjs = Math.max(1, sortedUsers.length);
    const userIndex = sortedUsers.findIndex((u) => String(u[0]) === String(userId));
    const djRank = userIndex !== -1 ? userIndex + 1 : 1;

    return {
      totalTracks,
      totalHours,
      peakHour,
      topTracks,
      topArtist,
      djRank,
      totalDjs,
      isGlobalFallback,
    };
  }

  /**
   * Build a SQL time-window clause for guild_track_stats.
   * @private
   * @param {string} timeframe
   * @returns {string}
   */
  _timeframeClause(timeframe) {
    if (timeframe === "day") return "AND `played_at` >= DATE_SUB(NOW(), INTERVAL 24 HOUR)";
    if (timeframe === "week") return "AND `played_at` >= DATE_SUB(NOW(), INTERVAL 7 DAY)";
    if (timeframe === "month") return "AND `played_at` >= DATE_SUB(NOW(), INTERVAL 30 DAY)";
    if (timeframe === "year") return "AND `played_at` >= DATE_SUB(NOW(), INTERVAL 365 DAY)";
    return "";
  }

  /**
   * Build a millisecond cutoff timestamp for in-memory fallbacks.
   * @private
   * @param {string} timeframe
   * @returns {number}
   */
  _timeframeCutoffMs(timeframe) {
    const now = Date.now();
    if (timeframe === "day") return now - 86_400_000;
    if (timeframe === "week") return now - 7 * 86_400_000;
    if (timeframe === "month") return now - 30 * 86_400_000;
    if (timeframe === "year") return now - 365 * 86_400_000;
    return 0;
  }

  /**
   * Rank listeners in a guild for a given artist (native Last.fm WhoKnows replacement).
   * @param {string} guildId
   * @param {string} artistQuery
   * @param {number} [limit=10]
   * @returns {Promise<{ artist: string, totalPlays: number, listeners: Array<{ userId: string, count: number }> }|null>}
   */
  async getWhoKnowsArtist(guildId, artistQuery, limit = 10) {
    const q = String(artistQuery ?? "").trim();
    if (!guildId || !q) return null;
    const lim = Math.max(1, Math.min(50, Number(limit) || 10));
    const qLower = q.toLowerCase();

    if (this._pool) {
      try {
        let canonicalArtist = null;
        const [exactRows] = await this._pool.execute(
          "SELECT `artist`, COUNT(*) as cnt FROM `guild_track_stats` WHERE `guild_id` = ? AND LOWER(`artist`) = ? GROUP BY `artist` ORDER BY cnt DESC LIMIT 1;",
          [guildId, qLower]
        );
        if (exactRows?.[0]?.artist) {
          canonicalArtist = exactRows[0].artist;
        } else {
          const [likeRows] = await this._pool.execute(
            "SELECT `artist`, COUNT(*) as cnt FROM `guild_track_stats` WHERE `guild_id` = ? AND LOWER(`artist`) LIKE ? AND `artist` != 'Unknown Artist' GROUP BY `artist` ORDER BY cnt DESC LIMIT 1;",
            [guildId, `%${qLower}%`]
          );
          if (likeRows?.[0]?.artist) canonicalArtist = likeRows[0].artist;
        }

        if (!canonicalArtist) return null;

        const [sumRows] = await this._pool.execute(
          "SELECT COUNT(*) as totalPlays FROM `guild_track_stats` WHERE `guild_id` = ? AND LOWER(`artist`) = ?;",
          [guildId, canonicalArtist.toLowerCase()]
        );
        const totalPlays = Number(sumRows?.[0]?.totalPlays) || 0;

        const [rows] = await this._pool.execute(
          "SELECT `user_id` as userId, COUNT(*) as count FROM `guild_track_stats` WHERE `guild_id` = ? AND LOWER(`artist`) = ? AND `user_id` IS NOT NULL AND `user_id` != 'system' GROUP BY `user_id` ORDER BY count DESC LIMIT ?;",
          [guildId, canonicalArtist.toLowerCase(), lim]
        );
        return {
          artist: canonicalArtist,
          totalPlays,
          listeners: (rows || []).map((r) => ({ userId: String(r.userId), count: Number(r.count) || 0 })),
        };
      } catch (err) {
        logger.warn("[GuildStats] MySQL getWhoKnowsArtist error:", err?.message);
      }
    }

    const data = this._getGuildData(guildId);
    if (!data || !data.recent?.length) return null;
    const matches = data.recent.filter((r) => r.artist && r.artist.toLowerCase().includes(qLower) && r.artist !== "Unknown Artist");
    if (matches.length === 0) return null;
    const exact = matches.find((r) => r.artist.toLowerCase() === qLower);
    const canonical = exact ? exact.artist : matches[0].artist;
    const filtered = matches.filter((r) => r.artist.toLowerCase() === canonical.toLowerCase());
    const userCounts = new Map();
    for (const r of filtered) {
      if (r.userId && r.userId !== "system") {
        userCounts.set(String(r.userId), (userCounts.get(String(r.userId)) || 0) + 1);
      }
    }
    const listeners = [...userCounts.entries()]
      .map(([userId, count]) => ({ userId, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, lim);
    return { artist: canonical, totalPlays: filtered.length, listeners };
  }

  /**
   * Rank listeners in a guild for a given track (native WhoKnowsTrack replacement).
   * @param {string} guildId
   * @param {string} titleQuery
   * @param {number} [limit=10]
   * @returns {Promise<{ title: string, artist: string, totalPlays: number, listeners: Array<{ userId: string, count: number }> }|null>}
   */
  async getWhoKnowsTrack(guildId, titleQuery, limit = 10) {
    const q = String(titleQuery ?? "").trim();
    if (!guildId || !q) return null;
    const lim = Math.max(1, Math.min(50, Number(limit) || 10));
    const qLower = q.toLowerCase();

    if (this._pool) {
      try {
        let match = null;
        const [exactRows] = await this._pool.execute(
          "SELECT `title`, `artist`, COUNT(*) as cnt FROM `guild_track_stats` WHERE `guild_id` = ? AND LOWER(`title`) = ? GROUP BY `title`, `artist` ORDER BY cnt DESC LIMIT 1;",
          [guildId, qLower]
        );
        if (exactRows?.[0]?.title) {
          match = exactRows[0];
        } else {
          const [likeRows] = await this._pool.execute(
            "SELECT `title`, `artist`, COUNT(*) as cnt FROM `guild_track_stats` WHERE `guild_id` = ? AND LOWER(`title`) LIKE ? GROUP BY `title`, `artist` ORDER BY cnt DESC LIMIT 1;",
            [guildId, `%${qLower}%`]
          );
          if (likeRows?.[0]?.title) match = likeRows[0];
        }
        if (!match) return null;

        const [sumRows] = await this._pool.execute(
          "SELECT COUNT(*) as totalPlays FROM `guild_track_stats` WHERE `guild_id` = ? AND LOWER(`title`) = ? AND LOWER(`artist`) = ?;",
          [guildId, match.title.toLowerCase(), String(match.artist || "").toLowerCase()]
        );
        const totalPlays = Number(sumRows?.[0]?.totalPlays) || 0;

        const [rows] = await this._pool.execute(
          "SELECT `user_id` as userId, COUNT(*) as count FROM `guild_track_stats` WHERE `guild_id` = ? AND LOWER(`title`) = ? AND LOWER(`artist`) = ? AND `user_id` IS NOT NULL AND `user_id` != 'system' GROUP BY `user_id` ORDER BY count DESC LIMIT ?;",
          [guildId, match.title.toLowerCase(), String(match.artist || "").toLowerCase(), lim]
        );
        return {
          title: match.title,
          artist: match.artist || "Unknown Artist",
          totalPlays,
          listeners: (rows || []).map((r) => ({ userId: String(r.userId), count: Number(r.count) || 0 })),
        };
      } catch (err) {
        logger.warn("[GuildStats] MySQL getWhoKnowsTrack error:", err?.message);
      }
    }

    const data = this._getGuildData(guildId);
    if (!data || !data.recent?.length) return null;
    const matches = data.recent.filter((r) => r.title && r.title.toLowerCase().includes(qLower));
    if (matches.length === 0) return null;
    const exact = matches.find((r) => r.title.toLowerCase() === qLower);
    const seed = exact ?? matches[0];
    const filtered = matches.filter(
      (r) => r.title.toLowerCase() === seed.title.toLowerCase() && (r.artist || "").toLowerCase() === (seed.artist || "").toLowerCase()
    );
    const userCounts = new Map();
    for (const r of filtered) {
      if (r.userId && r.userId !== "system") {
        userCounts.set(String(r.userId), (userCounts.get(String(r.userId)) || 0) + 1);
      }
    }
    const listeners = [...userCounts.entries()]
      .map(([userId, count]) => ({ userId, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, lim);
    return { title: seed.title, artist: seed.artist || "Unknown Artist", totalPlays: filtered.length, listeners };
  }

  /**
   * Get top artists for a guild or global scope.
   * @param {string} guildId
   * @param {string} [timeframe="month"] - "day" | "week" | "month" | "year" | "all" | "global"
   * @param {number} [limit=10]
   * @returns {Promise<Array<{ artist: string, count: number, uniqueTracks: number }>>}
   */
  async getTopArtists(guildId, timeframe = "month", limit = 10) {
    const lim = Math.max(1, Math.min(50, Number(limit) || 10));
    const isGlobal = timeframe === "global" || guildId === "global";

    if (this._pool) {
      try {
        if (isGlobal) {
          const [rows] = await this._pool.execute(
            "SELECT `artist`, SUM(`play_count`) as count, COUNT(DISTINCT `title`) as uniqueTracks FROM `guild_song_counts` WHERE `guild_id` = 'global' AND `artist` != 'Unknown Artist' AND `artist` != '' GROUP BY `artist` ORDER BY count DESC LIMIT ?;",
            [lim]
          );
          if (rows && rows.length > 0) {
            return rows.map((r) => ({
              artist: r.artist,
              count: Number(r.count) || 0,
              uniqueTracks: Number(r.uniqueTracks) || 0,
            }));
          }
        } else {
          const tfClause = this._timeframeClause(timeframe);
          const sql = timeframe === "all"
            ? "SELECT `artist`, SUM(`play_count`) as count, COUNT(DISTINCT `title`) as uniqueTracks FROM `guild_song_counts` WHERE `guild_id` = ? AND `artist` != 'Unknown Artist' AND `artist` != '' GROUP BY `artist` ORDER BY count DESC LIMIT ?;"
            : `SELECT \`artist\`, COUNT(*) as count, COUNT(DISTINCT \`title\`) as uniqueTracks FROM \`guild_track_stats\` WHERE \`guild_id\` = ? AND \`artist\` != 'Unknown Artist' AND \`artist\` != '' ${tfClause} GROUP BY \`artist\` ORDER BY count DESC LIMIT ?;`;
          const [rows] = await this._pool.execute(sql, [guildId, lim]);
          if (rows && rows.length > 0) {
            return rows.map((r) => ({
              artist: r.artist,
              count: Number(r.count) || 0,
              uniqueTracks: Number(r.uniqueTracks) || 0,
            }));
          }
        }
      } catch (err) {
        logger.warn("[GuildStats] MySQL getTopArtists error:", err?.message);
      }
    }

    const data = this._getGuildData(isGlobal ? "global" : guildId);
    if (!data || data.totalPlays === 0) return [];
    const cutoff = isGlobal || timeframe === "all" ? 0 : this._timeframeCutoffMs(timeframe);
    const map = new Map();
    const source = cutoff > 0 ? (data.recent || []).filter((r) => r.ts >= cutoff) : Object.values(data.songs || {});
    for (const item of source) {
      if (!item.artist || item.artist === "Unknown Artist") continue;
      if (!map.has(item.artist)) map.set(item.artist, { artist: item.artist, count: 0, titles: new Set() });
      const entry = map.get(item.artist);
      entry.count += Number(item.count) || 1;
      if (item.title) entry.titles.add(item.title.toLowerCase());
    }
    return [...map.values()]
      .map((e) => ({ artist: e.artist, count: e.count, uniqueTracks: e.titles.size }))
      .sort((a, b) => b.count - a.count)
      .slice(0, lim);
  }

  /**
   * Compute server artist crowns: the #1 human listener for each of the guild's top artists.
   * @param {string} guildId
   * @param {number} [limit=10]
   * @returns {Promise<Array<{ userId: string, crowns: number, topArtists: string[] }>>}
   */
  async getServerCrowns(guildId, limit = 10) {
    if (!guildId) return [];
    const lim = Math.max(1, Math.min(50, Number(limit) || 10));

    if (this._pool) {
      try {
        const [rows] = await this._pool.execute(`
          SELECT \`artist\`, \`user_id\` as userId, COUNT(*) as cnt
          FROM \`guild_track_stats\`
          WHERE \`guild_id\` = ?
            AND \`user_id\` IS NOT NULL
            AND \`user_id\` != 'system'
            AND \`artist\` != 'Unknown Artist'
            AND \`artist\` != ''
          GROUP BY \`artist\`, \`user_id\`
          ORDER BY \`artist\` ASC, cnt DESC;
        `, [guildId]);

        if (rows && rows.length > 0) {
          const seenArtists = new Set();
          const crownMap = new Map();
          for (const r of rows) {
            const artistKey = String(r.artist).toLowerCase();
            if (seenArtists.has(artistKey)) continue;
            seenArtists.add(artistKey);
            const uid = String(r.userId);
            if (!crownMap.has(uid)) crownMap.set(uid, { userId: uid, crowns: 0, artists: [] });
            const entry = crownMap.get(uid);
            entry.crowns += 1;
            entry.artists.push({ name: r.artist, count: Number(r.cnt) || 0 });
          }
          return [...crownMap.values()]
            .map((e) => ({
              userId: e.userId,
              crowns: e.crowns,
              topArtists: e.artists.sort((a, b) => b.count - a.count).slice(0, 3).map((a) => a.name),
            }))
            .sort((a, b) => b.crowns - a.crowns)
            .slice(0, lim);
        }
      } catch (err) {
        logger.warn("[GuildStats] MySQL getServerCrowns error:", err?.message);
      }
    }

    const data = this._getGuildData(guildId);
    if (!data || !data.recent?.length) return [];
    const artistUserMap = new Map();
    for (const r of data.recent) {
      if (!r.userId || r.userId === "system" || !r.artist || r.artist === "Unknown Artist") continue;
      const ak = r.artist.toLowerCase();
      if (!artistUserMap.has(ak)) artistUserMap.set(ak, { name: r.artist, users: new Map() });
      const uMap = artistUserMap.get(ak).users;
      const uid = String(r.userId);
      uMap.set(uid, (uMap.get(uid) || 0) + 1);
    }
    const crownMap = new Map();
    for (const { name, users } of artistUserMap.values()) {
      const winner = [...users.entries()].sort((a, b) => b[1] - a[1])[0];
      if (!winner) continue;
      const [uid, count] = winner;
      if (!crownMap.has(uid)) crownMap.set(uid, { userId: uid, crowns: 0, artists: [] });
      const entry = crownMap.get(uid);
      entry.crowns += 1;
      entry.artists.push({ name, count });
    }
    return [...crownMap.values()]
      .map((e) => ({
        userId: e.userId,
        crowns: e.crowns,
        topArtists: e.artists.sort((a, b) => b.count - a.count).slice(0, 3).map((a) => a.name),
      }))
      .sort((a, b) => b.crowns - a.crowns)
      .slice(0, lim);
  }

  /**
   * Get the top listeners / DJs leaderboard for a guild.
   * @param {string} guildId
   * @param {string} [timeframe="all"] - "day" | "week" | "month" | "year" | "all"
   * @param {number} [limit=10]
   * @returns {Promise<Array<{ userId: string, count: number, totalHours: number }>>}
   */
  async getListenerLeaderboard(guildId, timeframe = "all", limit = 10) {
    if (!guildId) return [];
    const lim = Math.max(1, Math.min(50, Number(limit) || 10));

    if (this._pool) {
      try {
        const tfClause = this._timeframeClause(timeframe);
        const [rows] = await this._pool.execute(
          `SELECT \`user_id\` as userId, COUNT(*) as count, COALESCE(SUM(\`duration_ms\`), 0) as totalDurationMs FROM \`guild_track_stats\` WHERE \`guild_id\` = ? AND \`user_id\` IS NOT NULL AND \`user_id\` != 'system' ${tfClause} GROUP BY \`user_id\` ORDER BY count DESC LIMIT ?;`,
          [guildId, lim]
        );
        if (rows && rows.length > 0) {
          return rows.map((r) => ({
            userId: String(r.userId),
            count: Number(r.count) || 0,
            totalHours: Math.round(((Number(r.totalDurationMs) || 0) / 3_600_000) * 10) / 10,
          }));
        }
      } catch (err) {
        logger.warn("[GuildStats] MySQL getListenerLeaderboard error:", err?.message);
      }
    }

    const data = this._getGuildData(guildId);
    if (!data || !data.recent?.length) return [];
    const cutoff = timeframe === "all" ? 0 : this._timeframeCutoffMs(timeframe);
    const map = new Map();
    for (const r of data.recent) {
      if (!r.userId || r.userId === "system" || (cutoff > 0 && r.ts < cutoff)) continue;
      const uid = String(r.userId);
      if (!map.has(uid)) map.set(uid, { userId: uid, count: 0, totalDurationMs: 0 });
      const entry = map.get(uid);
      entry.count += 1;
      entry.totalDurationMs += Number(r.durationMs) || 0;
    }
    return [...map.values()]
      .map((e) => ({
        userId: e.userId,
        count: e.count,
        totalHours: Math.round((e.totalDurationMs / 3_600_000) * 10) / 10,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, lim);
  }

  /**
   * Get recently played tracks for a guild (optionally filtered to one user).
   * @param {string} guildId
   * @param {string|null} [userId=null]
   * @param {number} [limit=10]
   * @returns {Promise<Array<{ title: string, artist: string, userId: string|null, durationMs: number, playedAt: number }>>}
   */
  async getRecentTracks(guildId, userId = null, limit = 10) {
    if (!guildId) return [];
    const lim = Math.max(1, Math.min(25, Number(limit) || 10));

    if (this._pool) {
      try {
        const sql = userId
          ? "SELECT `title`, `artist`, `user_id` as userId, `duration_ms` as durationMs, `played_at` as playedAt FROM `guild_track_stats` WHERE `guild_id` = ? AND `user_id` = ? ORDER BY `played_at` DESC LIMIT ?;"
          : "SELECT `title`, `artist`, `user_id` as userId, `duration_ms` as durationMs, `played_at` as playedAt FROM `guild_track_stats` WHERE `guild_id` = ? ORDER BY `played_at` DESC LIMIT ?;";
        const params = userId ? [guildId, userId, lim] : [guildId, lim];
        const [rows] = await this._pool.execute(sql, params);
        if (rows && rows.length > 0) {
          return rows.map((r) => ({
            title: r.title,
            artist: r.artist || "Unknown Artist",
            userId: r.userId ? String(r.userId) : null,
            durationMs: Number(r.durationMs) || 0,
            playedAt: r.playedAt ? new Date(r.playedAt).getTime() : Date.now(),
          }));
        }
      } catch (err) {
        logger.warn("[GuildStats] MySQL getRecentTracks error:", err?.message);
      }
    }

    const data = this._getGuildData(guildId);
    if (!data || !data.recent?.length) return [];
    const list = userId
      ? data.recent.filter((r) => String(r.userId) === String(userId))
      : data.recent;
    return list.slice(0, lim).map((r) => ({
      title: r.title,
      artist: r.artist || "Unknown Artist",
      userId: r.userId ? String(r.userId) : null,
      durationMs: Number(r.durationMs) || 0,
      playedAt: Number(r.ts) || Date.now(),
    }));
  }

  /**
   * Native co-play recommendation engine replacing Last.fm similar tracks:
   * finds songs frequently played in the same communities that played the seed track/artist.
   * @param {string} guildId
   * @param {string} title
   * @param {string} artist
   * @param {number} [limit=8]
   * @returns {Promise<Array<{ title: string, artist: string, score: number }>>}
   */
  async getSimilarTracksFromHistory(guildId, title, artist, limit = 8) {
    const cleanTitle = String(title ?? "").trim().toLowerCase();
    const cleanArtist = String(artist ?? "").trim().toLowerCase();
    if (!cleanTitle && !cleanArtist) return [];
    const lim = Math.max(1, Math.min(25, Number(limit) || 8));

    if (this._pool) {
      try {
        const [seedGuilds] = await this._pool.execute(`
          SELECT \`guild_id\`
          FROM \`guild_track_stats\`
          WHERE \`guild_id\` != 'global'
            AND \`artist\` != 'Unknown Artist'
            AND (LOWER(\`title\`) = ? OR (? != '' AND LOWER(\`artist\`) = ?))
          GROUP BY \`guild_id\`
          ORDER BY MAX(\`played_at\`) DESC
          LIMIT 30;
        `, [cleanTitle, cleanArtist, cleanArtist]);

        const gids = (seedGuilds || []).map((r) => r.guild_id).filter(Boolean);
        if (gids.length > 0) {
          const placeholders = gids.map(() => "?").join(",");
          const [rows] = await this._pool.execute(
            `SELECT \`title\`, \`artist\`, SUM(\`play_count\`) as score FROM \`guild_song_counts\` WHERE \`guild_id\` IN (${placeholders}) AND \`artist\` != 'Unknown Artist' AND \`artist\` != '' AND LOWER(\`title\`) != ? GROUP BY \`title\`, \`artist\` ORDER BY score DESC LIMIT ?;`,
            [...gids, cleanTitle || "__none__", lim]
          );
          if (rows && rows.length > 0) {
            return rows.map((r) => ({
              title: r.title,
              artist: r.artist,
              score: Number(r.score) || 0,
            }));
          }
        }
      } catch (err) {
        logger.warn("[GuildStats] MySQL getSimilarTracksFromHistory error:", err?.message);
      }
    }

    const data = this._getGuildData(guildId);
    if (!data || !data.songs) return [];
    return Object.values(data.songs)
      .filter((s) => s.artist && s.artist !== "Unknown Artist" && s.title.toLowerCase() !== cleanTitle)
      .sort((a, b) => (b.count || 0) - (a.count || 0))
      .slice(0, lim)
      .map((s) => ({ title: s.title, artist: s.artist, score: s.count || 0 }));
  }

  /**
   * Flush guild data (no-op: data is stored in MySQL).
   * @param {string} [guildId]
   */
  save(guildId) {
    /* No-op: Data is stored permanently in MySQL relational tables */
  }

  /**
   * Flush all active guild caches (no-op: data is stored in MySQL).
   */
  flushAll() {
    /* No-op: Data is stored permanently in MySQL relational tables */
  }
}

export const GuildStats = new GuildStatsManager();
