#!/bin/sh
# Glowsmith container entrypoint.
#   PORT       port inside the container (default 80)
#   DATA_DIR   where controllers, schedules, layouts and settings are kept (default /data, a volume)
#   WLED_HOST  optional (v1 compatibility): adds a controller named "WLED" on first start
#   HA_URL, HA_TOKEN  optional: Home Assistant settings on first start
#   TZ         time zone for schedules, e.g. America/New_York
set -e
if [ ! -w "${DATA_DIR:-/data}" ]; then
	echo "wled-studio: ${DATA_DIR:-/data} is not writable by uid $(id -u); fix the volume's owner (e.g. chown 1000:1000)" >&2
	exit 1
fi
exec node /app/server/index.js "$@"
