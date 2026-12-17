# Glowsmith for WLED: one Node process (no npm dependencies) serving the web app,
# the /api, the /c/:id controller proxy and the scheduler.
FROM node:22-alpine

LABEL org.opencontainers.image.title="Glowsmith for WLED" \
      org.opencontainers.image.description="A web app for WLED controllers: scenes, schedules, layouts and Home Assistant outlets" \
      org.opencontainers.image.source="https://github.com/ofaolin/glowsmith" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    PORT=80 \
    DATA_DIR=/data

WORKDIR /app
COPY package.json ./
COPY server ./server
COPY www ./www
COPY entrypoint.sh /usr/local/bin/glowsmith

# Run as the image's unprivileged "node" user. Port 80 inside the container
# needs CAP_NET_BIND_SERVICE for a non-root user; Docker grants it by
# default, and setting it on the binary covers runtimes that drop it.
# Shows can play their song from the server's sound output (an FM transmitter or
# speakers on the host's headphone jack / USB sound card): mpg123 plays MP3s.
# --build-arg FFMPEG=1 adds ffmpeg's ffplay too (every format; a much bigger image).
ARG FFMPEG=0
RUN apk add --no-cache mpg123 \
 && if [ "$FFMPEG" = "1" ]; then apk add --no-cache ffmpeg; fi
RUN apk add --no-cache libcap tzdata \
 && setcap cap_net_bind_service=+ep "$(readlink -f "$(command -v node)")" \
 && apk del libcap \
 && chmod 0755 /usr/local/bin/glowsmith \
 && mkdir -p /data && chown node:node /data

# Set by the publish workflow for the copy pushed under the old name (ghcr.io/ofaolin/wled-studio),
# so installs that still pull it show how to switch to ghcr.io/ofaolin/glowsmith
ARG OLD_IMAGE=""
ENV GLOWSMITH_OLD_IMAGE=$OLD_IMAGE

USER node
VOLUME /data
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/api/health" || exit 1

ENTRYPOINT ["/usr/local/bin/glowsmith"]
