# Our own minimal, LGPL-only FFmpeg build for hwdec.c (libavcodec + VA-API decode) and,
# since 07/11/2026, ffmpeg_encode.c (libavcodec + VA-API encode, h264_vaapi -- see
# docs/ROADMAP.md Phase 2 step 5 and the REDROID_FORGE_ENCODE_BACKEND=ffmpeg path in
# daemon.c). Alpine's own ffmpeg-libavcodec package is built with --enable-gpl (for ITS
# other users, e.g. libx264 support), and FFmpeg's own license terms make the WHOLE library
# GPL once that flag is on, regardless of which decoders/encoders a given program actually
# calls -- linking it would make this image a GPLv3 work, incompatible with Apache-2.0.
# hwdec.c only ever calls plain decode (avcodec_open2/send_packet/receive_frame) on 7 codecs
# via VAAPI hwaccel, and ffmpeg_encode.c only ever calls plain encode (avcodec_send_frame/
# receive_packet) on h264_vaapi -- all of that is genuinely LGPL-only code in FFmpeg's own
# tree, no GPL-licensed component involved at all. Proven by configuring with none of
# avformat/avfilter/avdevice/swscale/swresample/programs and only those 7 decoders + their
# _vaapi hwaccels + the one encoder: FFmpeg's own build system prints "License: LGPL version
# 2.1 or later" for this exact configuration (confirmed 23/10/2026 for decode-only, and again
# 07/11/2026 after adding --enable-encoder=h264_vaapi, same FFmpeg release Alpine ships,
# 8.0.1) -- no API difference from Alpine's package, only the license-affecting configure
# flags differ. This is what finally makes HWDEC a safe default (see below) instead of a
# "development only" opt-in.
# #63: every input of the build is pinned, so building the same commit always uses the same
# inputs. The base image by digest (a tag like node:22-alpine moves, and Docker keeps building
# from whatever copy of it the host pulled once, months ago); redroid-hwenc by commit as well as
# tag; FFmpeg and scrcpy-server by SHA-256; npm packages from the lockfile (npm ci). Alpine's own
# packages (apk add) stay unpinned by version: Alpine removes old package versions from its
# mirrors, so exact pins would break the build; the pinned base image fixes the Alpine release.
# To move the base image: docker buildx imagetools inspect node:22-alpine (the Digest line).
ARG NODE_IMAGE=node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a

FROM ${NODE_IMAGE} AS ffmpeg-lgpl
RUN apk add --no-cache build-base pkgconf libva-dev nasm curl tar xz
ARG FFMPEG_VERSION=8.0.1
# 1.0.1: pinned SHA-256 of the release tarball, checked before extracting (it used to be piped
# straight into tar). Taken from a tarball whose GPG signature verified against FFmpeg's release
# signing key (fingerprint FCF9 86EA 15E6 E293 A564 4F10 B432 2F04 D676 58D8) on 02/12/2026.
# Bumping FFMPEG_VERSION means bumping this too, by hand, after the same check.
ARG FFMPEG_SHA256=05ee0b03119b45c0bdb4df654b96802e909e0a752f72e4fe3794f487229e5a41
RUN curl -sSfLo /tmp/ffmpeg.tar.xz https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz && \
    echo "${FFMPEG_SHA256}  /tmp/ffmpeg.tar.xz" | sha256sum -c - && \
    tar xJf /tmp/ffmpeg.tar.xz && rm /tmp/ffmpeg.tar.xz && \
    cd ffmpeg-${FFMPEG_VERSION} && \
    ./configure --prefix=/opt/ffmpeg-lgpl \
      --disable-gpl --disable-nonfree --disable-version3 \
      --disable-everything \
      --disable-programs --disable-doc --disable-avdevice --disable-avformat \
      --disable-avfilter --disable-swscale --disable-swresample \
      --enable-avcodec --enable-avutil \
      --enable-decoder=h264,hevc,vp8,vp9,mpeg2video,vc1,av1 \
      --enable-encoder=h264_vaapi \
      --enable-hwaccel=h264_vaapi,hevc_vaapi,vp8_vaapi,vp9_vaapi,mpeg2_vaapi,vc1_vaapi,av1_vaapi \
      --enable-vaapi --enable-shared --disable-static && \
    make -j$(nproc) && make install

# The VA-API daemon's own source (backend/native/vaapi-daemon/ used to vendor a hand-copied
# checkout of redroid-hwenc's tier5-vaapi-daemon -- "a direct port, no logic changes"). That
# meant every real upstream fix/addition needed porting by hand, file by file, and there was no
# clean way to try a newer redroid-hwenc and roll back if it broke something on a GPU this
# project already has working (14/11/2026: this came up concretely over an Intel Haswell/i965
# profile that might regress other GPUs, with no way to test it without committing to it).
# Building directly from a pinned tag instead fixes both: bumping REDROID_HWENC_VERSION (one
# string, overridable per host in that host's own .env, same as every other per-host setting in
# docker-compose.yml) is the entire upgrade, and rolling back is just reverting that one string
# and rebuilding -- no vendored files to hand-maintain or diff against upstream ever again. This
# stage only ever touches redroid-hwenc's own tier5-vaapi-daemon/ directory; nothing else in
# that repo is pulled in.
FROM ${NODE_IMAGE} AS redroid-hwenc-daemon
RUN apk add --no-cache git build-base libva-dev mesa-dev libdrm-dev vulkan-headers pkgconf
ARG REDROID_HWENC_VERSION=v0.4.0
# #63: the commit that tag must point to -- a tag can be moved, a commit cannot. Overriding the
# version (REDROID_HWENC_VERSION in .env) needs its commit too (REDROID_HWENC_COMMIT).
ARG REDROID_HWENC_COMMIT=729e6d9a3354d4712095ce8bf1ee5c9140a6ed82
RUN git clone --depth 1 --branch ${REDROID_HWENC_VERSION} \
      https://github.com/fogelmanjg/redroid-hwenc.git /tmp/redroid-hwenc && \
    actual="$(git -C /tmp/redroid-hwenc rev-parse HEAD)" && \
    if [ "$actual" != "${REDROID_HWENC_COMMIT}" ]; then \
      echo "redroid-hwenc ${REDROID_HWENC_VERSION} is at commit $actual, expected ${REDROID_HWENC_COMMIT}" >&2; exit 1; \
    fi
COPY --from=ffmpeg-lgpl /opt/ffmpeg-lgpl/lib/*.so* /usr/lib/
COPY --from=ffmpeg-lgpl /opt/ffmpeg-lgpl/include /opt/ffmpeg-lgpl/include
COPY --from=ffmpeg-lgpl /opt/ffmpeg-lgpl/lib/pkgconfig /opt/ffmpeg-lgpl/lib/pkgconfig
ARG HWDEC=1
RUN PKG_CONFIG_PATH=/opt/ffmpeg-lgpl/lib/pkgconfig make -C /tmp/redroid-hwenc/tier5-vaapi-daemon HWDEC=$HWDEC

FROM ${NODE_IMAGE}

# iproute2 -> ip, iw ; kmod -> modprobe/modinfo ; util-linux -> mountpoint ;
# python3 -> ioctl that creates binderfs devices (see backend/src/lib/binder.js) ;
# pciutils -> lspci, GPU vendor detection (see backend/src/lib/hwAccel.js) ;
# docker-cli -> backend/src/modules/hwenc/integrate.js shells out to `docker cp`/
# `docker exec` (see its own [PENDING] comments: port it to dockerode's
# putArchive() when the module is used in volume mode -- for now, while it is the
# only module with real stage-4 logic, the CLI is enough) ;
# intel-media-driver -> iHD VA-API driver for Intel GPUs (Gen8+ / Iris Xe);
# mesa-va-gallium only covers AMD (radeonsi) and nouveau -- confirmed live on
# 05/10 on n02 (TigerLake): without this vaInitialize fails and the daemon dies ;
# fwknop/fwknop-server/iptables -> Single Packet Authorization for per-instance ADB/scrcpy
# port-knocking (see backend/src/lib/fwknop.js, docs/ROADMAP.md Phase 9) -- `fwknopd` runs
# as one more supervised child process started by server.js, no separate container
# (14/11/2026: no build-base/libva-dev/mesa-dev here any more -- the daemon is now built
# entirely in the redroid-hwenc-daemon stage above, see backend/native/vaapi-daemon/README.md) ;
# android-tools -> `adb` (15/11/2026, web viewer work: backend/src/lib/scrcpy/forward.js and
# launchServer.js shell out to the real `adb` client, same mechanism scripts/connect.sh already
# used from the HOST -- this is the first thing the BACKEND CONTAINER ITSELF ever needed it for.
# Found missing the hard way: `spawn adb ENOENT` running the real viewer against a live instance,
# the host's own `adb` (used only by the scrcpy-probe.js dev script, run directly on the host) had
# masked this until the actual server process needed it too)
# git, docker-cli-compose, docker-cli-buildx -> the one-shot self-update helper (#33,
# backend/src/lib/selfUpdate.sh), which runs from this same image ;
# busybox-static (/bin/busybox.static): a FULLY static busybox used as the #70 unprivileged
# instance's pre-init. The image's own /bin/busybox is musl-dynamic and cannot run inside an
# Android instance; instanceSandbox.ensureHostAssets() materialises this one to a host path.
RUN apk add --no-cache iproute2 iw kmod util-linux python3 pciutils docker-cli libva mesa-gbm mesa-egl mesa-va-gallium intel-media-driver fwknop fwknop-server iptables android-tools curl \
    git docker-cli-compose docker-cli-buildx busybox-static

# scrcpy-server.jar itself (15/11/2026, web viewer work) -- Apache 2.0, same trust level as `adb`
# right above, so a pinned+checksummed download rather than a user-provided+sha256-registry
# folder like gapps/arm-translation genuinely need (pushServer.js's own comment explains why).
# MUST match launchServer.js's hardcoded SCRCPY_VERSION exactly -- the real scrcpy-server does
# its own version check against what the client passed on its argv and refuses to start on a
# mismatch, so these two pins only ever move together, by hand, never independently.
ARG SCRCPY_SERVER_VERSION=5.0.1
ARG SCRCPY_SERVER_SHA256=764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536
RUN mkdir -p /usr/local/share/scrcpy && \
    curl -sLo /usr/local/share/scrcpy/scrcpy-server \
      "https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_SERVER_VERSION}/scrcpy-server-v${SCRCPY_SERVER_VERSION}" && \
    echo "${SCRCPY_SERVER_SHA256}  /usr/local/share/scrcpy/scrcpy-server" | sha256sum -c -

WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
# #63: exactly the lockfile (npm install could update it).
RUN npm ci --omit=dev
COPY backend ./
COPY frontend ../frontend
COPY launcher ../launcher
COPY --from=ffmpeg-lgpl /opt/ffmpeg-lgpl/lib/*.so* /usr/lib/
COPY --from=redroid-hwenc-daemon /tmp/redroid-hwenc/tier5-vaapi-daemon/daemon native/vaapi-daemon/daemon
# Re-declared here (ARGs don't cross FROM boundaries) just to freeze it into an ENV --
# Doctor reads this at runtime to show which redroid-hwenc tag is actually running,
# since a build ARG alone is invisible once the image exists.
ARG REDROID_HWENC_VERSION=v0.4.0
ENV REDROID_FORGE_HWENC_DAEMON_VERSION=$REDROID_HWENC_VERSION

ENV PORT=8080
CMD ["node", "src/server.js"]
