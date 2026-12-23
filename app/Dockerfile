FROM node:24-trixie-slim
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      chromium ffmpeg pulseaudio pulseaudio-utils xvfb x11vnc openbox xclip gosu \
      ca-certificates fonts-liberation fonts-noto-color-emoji fonts-noto-cjk \
 && rm -rf /var/lib/apt/lists/*
# Never store passwords in the browser profile, and no extra pop-ups.
RUN mkdir -p /etc/chromium/policies/managed \
 && echo '{"PasswordManagerEnabled":false,"TranslateEnabled":false,"BrowserSignin":0,"DefaultNotificationsSetting":2}' \
    > /etc/chromium/policies/managed/policy.json
WORKDIR /app
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY app/ ./
ENV NODE_ENV=production
EXPOSE 4780
HEALTHCHECK --interval=15s --start-period=30s CMD ["node", "-e", "fetch('http://localhost:4780/api/status').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/app/entrypoint.sh"]
