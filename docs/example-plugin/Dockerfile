FROM node:22.23.4-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d

LABEL org.opencontainers.image.title="RelayHall Example Plugin"
LABEL org.opencontainers.image.description="Reference HTTP plugin service for RelayHall"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.url="https://github.com/relayhall/relayhall"

WORKDIR /app

# No dependencies: the server uses Node built-ins only.
COPY package.json server.js ./

# Run as a non-root user; notes are kept under /data (mount a volume there).
RUN groupadd --system --gid 1002 appuser && useradd --system --uid 1002 --gid appuser --no-create-home appuser \
  && mkdir -p /data && chown appuser:appuser /data
USER appuser

ENV NODE_ENV=production PORT=3020 DATA_DIR=/data
EXPOSE 3020

CMD ["node", "server.js"]
