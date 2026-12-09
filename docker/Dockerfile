FROM debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    LANG=ja_JP.UTF-8 \
    TZ=Asia/Tokyo \
    S6_SERVICES_GRACETIME=15000 \
    S6_KILL_GRACETIME=5000

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg locales xz-utils \
      tigervnc-standalone-server xfonts-base fluxbox novnc websockify x11-xserver-utils \
      wmctrl xdotool x11-utils \
      fonts-noto-cjk fonts-vlgothic fonts-ipafont \
      xclip procps nodejs npm libvulkan1 vulkan-tools jq patch \
    && sed -i 's/^# *ja_JP.UTF-8 UTF-8/ja_JP.UTF-8 UTF-8/' /etc/locale.gen \
    && locale-gen \
    && ln -sf /usr/share/zoneinfo/Asia/Tokyo /etc/localtime \
    && rm -rf /var/lib/apt/lists/*

ARG S6_OVERLAY_VERSION=3.2.3.2
ARG TARGETARCH
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in \
      amd64) s6_arch=x86_64; s6_sha=e6befcc96a437a3831386ecfc51808c5d3e939dc5fe3c02ae9284599e8aa2408 ;; \
      arm64) s6_arch=aarch64; s6_sha=b17f17a82e7a515c682a91edaf2ffdabb73f891981b6c1fd712115693a2f8b4c ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    s6_base="https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}"; \
    curl -fsSL -o /tmp/s6-overlay-noarch.tar.xz "$s6_base/s6-overlay-noarch.tar.xz"; \
    curl -fsSL -o /tmp/s6-overlay-arch.tar.xz "$s6_base/s6-overlay-${s6_arch}.tar.xz"; \
    echo "5379750ed30a84bbd2e2dd74847ba6b5bd29cd0b2e3ea2ec58049b57eb2eda12  /tmp/s6-overlay-noarch.tar.xz" | sha256sum -c -; \
    echo "$s6_sha  /tmp/s6-overlay-arch.tar.xz" | sha256sum -c -; \
    tar -C / -Jxpf /tmp/s6-overlay-noarch.tar.xz; \
    tar -C / -Jxpf /tmp/s6-overlay-arch.tar.xz; \
    rm -f /tmp/s6-overlay-noarch.tar.xz /tmp/s6-overlay-arch.tar.xz

ARG CADDY_VERSION=2.11.9
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in \
      amd64) caddy_sha=0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75 ;; \
      arm64) caddy_sha=9e5e76d7888542924de2c25353ae87c5f77e2a22c5b1198633cae13688922282e05383d142599205c88d8d80eee5e967d291214d7abce4835329a191b20dd6e0 ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/caddy.tar.gz "https://github.com/caddyserver/caddy/releases/download/v${CADDY_VERSION}/caddy_${CADDY_VERSION}_linux_${TARGETARCH:-amd64}.tar.gz"; \
    echo "$caddy_sha  /tmp/caddy.tar.gz" | sha512sum -c -; \
    tar -C /usr/local/bin -xzf /tmp/caddy.tar.gz caddy; \
    rm -f /tmp/caddy.tar.gz

COPY novnc-rfb.patch /tmp/novnc-rfb.patch
RUN patch --batch --fuzz=0 -p1 -d /usr/share/novnc < /tmp/novnc-rfb.patch \
  && grep -q "window.BB_MIN_FB_WIDTH" /usr/share/novnc/core/rfb.js \
  && grep -q "window.BB_FORCE_SIZE" /usr/share/novnc/core/rfb.js

COPY profile-preferences.json /data/profile/Default/Preferences

RUN npx --yes playwright install chrome

COPY fluxbox/ /root/.fluxbox/
COPY fbsetbg /usr/bin/fbsetbg
RUN chmod 755 /usr/bin/fbsetbg
COPY ui/index.html /usr/share/novnc/index.html
COPY package.json package-lock.json /app/
RUN cd /app && npm ci --omit=dev --ignore-scripts
COPY server /app/server
COPY Caddyfile /app/Caddyfile
COPY window-watch.sh chrome-install.sh /app/
COPY s6-rc.d /etc/s6-overlay/s6-rc.d
EXPOSE 6080 6088

ENTRYPOINT ["/init"]
