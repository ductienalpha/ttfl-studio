FROM node:22-bookworm-slim

# Chromium + fonts for Turnstile-capable headful browser (Xvfb virtual display).
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    xvfb \
    fonts-liberation \
    fonts-noto-color-emoji \
    ca-certificates \
    tini \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    CHROME_PATH=/usr/bin/chromium \
    TTFL_HEADLESS=0 \
    DISPLAY=:99 \
    PORT=8787 \
    HOST=0.0.0.0

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY . .
RUN mkdir -p /app/data

EXPOSE 8787
VOLUME ["/app/data"]

# Xvfb gives Chromium a real screen; Turnstile passes in a normal browser.
COPY docker-entry.sh /usr/local/bin/docker-entry.sh
RUN chmod +x /usr/local/bin/docker-entry.sh

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/docker-entry.sh"]
