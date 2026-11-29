#!/bin/sh
set -e

CONFIG_TARGET="${CONFIG_PATH:-/app/config.json}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p /app/storage
  chown -R remix:remix /app/storage
  chmod 1777 /tmp

  if [ ! -f "$CONFIG_TARGET" ]; then
    if [ -n "$CONFIG_JSON" ]; then
      printf '%s' "$CONFIG_JSON" > "$CONFIG_TARGET"
      chown remix:remix "$CONFIG_TARGET"
      chmod 600 "$CONFIG_TARGET"
      echo "[Docker] Generated $(basename "$CONFIG_TARGET") from CONFIG_JSON env var."
    elif [ -f "/app/docker/config_example.json" ]; then
      cp /app/docker/config_example.json "$CONFIG_TARGET"
      chown remix:remix "$CONFIG_TARGET"
      chmod 600 "$CONFIG_TARGET"
      echo "[Docker] WARNING: config.json not found — copied from docker/config_example.json."
      echo "[Docker] Edit the mounted config.json and restart the container."
    else
      echo "[Docker] FATAL: config.json not found and no template available." >&2
      exit 1
    fi
  fi

  if [ -f "$CONFIG_TARGET" ]; then
    if ! gosu remix test -r "$CONFIG_TARGET"; then
      cp "$CONFIG_TARGET" /tmp/config.json
      chown remix:remix /tmp/config.json
      chmod 600 /tmp/config.json
      export CONFIG_PATH="/tmp/config.json"
      echo "[Docker] Notice: Staged readable runtime copy of config to /tmp/config.json for remix user (Issue #28)."
    fi
  fi

  if [ "$1" = "node" ] && [ "$2" = "index.mjs" ]; then
    echo "[Docker] Starting Remix bot..."
  fi

  if [ "$1" = "node" ] && [ "$2" = "shard.mjs" ]; then
    echo "[Docker] Starting Remix bot (sharded supervisor)..."
  fi

  if [ "$1" = "npm" ] && [ "$2" = "run" ] && [ "$3" = "shard" ]; then
    echo "[Docker] Starting Remix bot (sharded supervisor via npm run shard)..."
  fi

  exec gosu remix "$@"
fi

if [ ! -f "$CONFIG_TARGET" ]; then
  if [ -n "$CONFIG_JSON" ]; then
    printf '%s' "$CONFIG_JSON" > "$CONFIG_TARGET"
    echo "[Docker] Generated $(basename "$CONFIG_TARGET") from CONFIG_JSON env var."
  elif [ -f "/app/docker/config_example.json" ]; then
    cp /app/docker/config_example.json "$CONFIG_TARGET"
    echo "[Docker] WARNING: config.json not found — copied from docker/config_example.json."
    echo "[Docker] Edit the mounted config.json and restart the container."
  else
    echo "[Docker] FATAL: config.json not found and no template available." >&2
    exit 1
  fi
fi

if [ "$1" = "node" ] && [ "$2" = "index.mjs" ]; then
  echo "[Docker] Starting Remix bot..."
fi

if [ "$1" = "node" ] && [ "$2" = "shard.mjs" ]; then
  echo "[Docker] Starting Remix bot (sharded supervisor)..."
fi

if [ "$1" = "npm" ] && [ "$2" = "run" ] && [ "$3" = "shard" ]; then
  echo "[Docker] Starting Remix bot (sharded supervisor via npm run shard)..."
fi

exec "$@"
