# redroid-forge — Phase roadmap

**Languages:** English only. This document is the project's working log and is kept in English like the
`DEVLOG` of `redroid-hwenc`; the stable specifications also have a Spanish copy (see the README).

> Complements `REQUIREMENTS.md` (what and why). This document is the how and in what order — with no
> estimated times, every phase with its concrete steps and a relative difficulty. The **gate** is the
> condition to move on to the next phase, not a date.

## Phase 0 — Repo bootstrap

**Difficulty: Low** — all the code already exists and works, it is rearranging.

**Steps:**
1. Create the public repo on GitHub as `redroid-forge` (name confirmed — verified free on GitHub, npm
   and Docker Hub; already hosted locally at `~/redroid-forge`).
2. Add `LICENSE` (Apache-2.0), a minimal README, a credits/attribution section for redroid and the
   projects of origin.
3. Set up the monorepo structure (`backend/`, `frontend/`, `docs/`).
4. Port `redroid-manager` as is into that structure, without rewriting logic: instance lifecycle,
   Doctor, Android ID/GApps registration, `binder.js`/`hwsimWifi.js`/`androidIdentity.js`.

**Gate:** `docker compose up` in the new repo gives the same behavior as `redroid-manager` today,
running from the new location.

## Phase 1 — Redroid 15 as the official tier + support tiers

**Difficulty: Low** — it is adding a metadata field and already-documented checks, not discovering
anything new. It is no longer "restricting", it is declaring.

**Steps:**
1. Add the `soporte` field (`oficial`/`comunidad`) to every entry of `backend/images.json`. ✅ done.
2. Port the host prerequisites checklist (legacy binder/binderfs, `loop`, `ext4`) as new Doctor checks.
   ✅ done (ext4 is new; the binderfs fix now also documents the legacy binder fallback).
3. Show the tier of the chosen image in the UI (official/community badge). ✅ done, in the instance
   creation selector.
4. Validate that the catalog and the Doctor return the right tier against real Docker, and that no image
   is blocked by version. ✅ done.
5. `compatibleCon` in the module manifest (Android version, GPU mode) **is deferred to Phase 4** — it
   makes no sense to build it before the manifest/contract system that will read it exists.

**Gate:** a complete lifecycle of a Redroid 15 instance (official tier) working end to end with only the
new app; a Redroid 11/13 instance (community tier) can still be created without blocking, with the tier
visible in the UI.

## Phase 2 — Hardware acceleration (hwenc + nvidia)

**Difficulty: High** — two native daemons that are already complex on their own (multi-vendor VA-API,
Venus-proxy, NVENC), with already-known driver quirks (e.g. the scanline artifact on the 4060 with driver
595.91.07) that have to be preserved/not reintroduced when integrating.

**Steps:**
1. Port `redroid-hwenc` (AMD/Intel VA-API encode + NVDEC decode) as a component the backend can
   launch/monitor per instance.
2. ✅ **Port `redroid-nvidia`'s NVENC encode — done 31/10/2026, as the `nvenc` module, validated on a
   GTX 1050 Ti (jgustavo47).** Scoped down from the full port originally imagined here: only Tier 7
   (NVENC encode) is needed for this project's screen-capture use case, not Tier 4/5 (Venus-proxy 3D
   acceleration) — the guest Codec2 component's Venus-resource-id path always fails cleanly in this
   container architecture (no virtio-gpu device, only NVIDIA's real render node) and falls through by
   design to a plain SCM_RIGHTS dma-buf transport, which is everything a real `scrcpy`/screen-recording
   capture buffer needs. `gpuMode=guest` (the one that actually boots on NVIDIA) is enough; no patched
   guest Mesa/minigbm image, no Venus/3D corruption bug exposure. See
   `backend/src/modules/nvenc/README.md`.
3. Add GPU mode selection (host/soft) and vendor detection to the instance creation flow.
4. Validate on a real AMD/Intel host and on a real NVIDIA host.
   - ✅ **AMD Polaris (RX 480, jgustavo46) validated on 05/10/2026** with the official image
     `redroid/redroid:15.0.0-latest` + the hwenc module: green Doctor (legacy binder), the daemon picks
     the pre-modifier VA-API import on its own (Tier 5.12), `c2.hardware.encoder.h264` encoder
     registered, `screenrecord` 5 s = 74 H.264 frames with a correct image.
   - ✅ **Intel Iris Xe (TigerLake-LP, n02) validated on 05/10/2026**, the same official image + hwenc,
     legacy binder slot 0, a 1000x600 instance capped at 3 GB (real use ~1.6 GB): daemon with `iHD`,
     `screenrecord` to MP4 = 209 valid H.264 frames. Two real bugs found and fixed here: (1) the
     backend's image did not ship `intel-media-driver` (only `mesa-va-gallium`, which covers
     AMD/nouveau) and the daemon died in `vaInitialize`; (2) `iHD` emits Annex-B start codes of **3
     bytes** and radeonsi of 4, and `MPEG4Writer`'s CSD parser requires 4 (it aborted with `FORTIFY:
     write: count -1`); the daemon now normalizes to 4 bytes.
   - ✅ **NVIDIA (GTX 1050 Ti, jgustavo47) validated 31/10/2026** — via the separate `nvenc` module
     (step 2 above), not this daemon: NVIDIA never exposes a VA-API `EncSlice` entrypoint at all, so
     `hwenc`'s own daemon has nothing to talk to on this vendor regardless of host setup.
5. **Hardware decoding (VA-API) on AMD and Intel** — a goal added on 05/10/2026 (not a port: it is new
   work), with the scope extended on 06/10/2026.

   **Principle (decided 06/10/2026): every instance uses in hardware everything the host's hardware
   offers.** There is no single capability package: a host with Iris Xe decodes H.264, HEVC (8/10/12
   bits), VP9 and VP8; one with Polaris, H.264 and HEVC; one with Vega/Cezanne, H.264, HEVC and VP9;
   newer hardware will keep adding (AV1, etc.). That is normal and it is declared, not hidden: the Doctor
   shows which codecs the host decodes in hardware, and only the decoders the host really supports are
   registered in Android (the same criterion as the modules' `compatibleCon`). **Encode is not touched
   for now: it is picked up after finishing the first version.**

   Today the daemon on AMD/Intel **only encodes**; the only decode that exists is NVIDIA's (NVDEC via
   `nvidia-vaapi-driver`, validated bit by bit only on a GTX 1050 Ti) and it only decodes **a single
   loose intra frame** (SPS + PPS + one IDR slice per request: no references or B-frames), so it is a
   proof of the mechanism, not a decoder. Starting point, verified by reading the code:
   - `decode_h264_init()` forces `LIBVA_DRIVER_NAME=nvidia` and opens `/dev/dri/renderD128` hardcoded: on
     AMD/Intel it never initializes.
   - The `hwenc` module only registers the encoder in `media_codecs.xml`, and its manifest is only offered
     for `amd`/`intel` hosts (the `VaapiDecComponent` component exists in the old project, but forge does
     not wire it).

   **Measured on 06/10/2026** (ffmpeg + VA-API, pure decode, `-threads 1` in software; 0 frames
   different from software in all cases): 720p30 High with B-frames: Polaris 1.77 s of CPU in software
   against 0.33 s in hardware; Iris Xe 4.56 s against 0.49 s. 2160p30 10-bit (5 s): HEVC Main10 HDR10
   Polaris ×14, Iris Xe ×22, 5700G ×7.5 (server01 loaded); VP9 profile 2 Iris Xe ×17, 5700G ×10; **VP9
   not supported on Polaris** (no hardware block). In software, 4K needs 2 to 2.7 cores to run in real
   time; in hardware, 0.1 to 0.26.

   **Approach (decided 06/10/2026): libavcodec with the VA-API hwaccel inside the daemon**, not an own
   H.264 parser. It covers High, B-frames, multiple slices and, where the hardware supports it, HEVC and
   VP9, without writing a parser per codec (extending the own parser would have been ~1,500–2,500 lines
   and H.264 only). **License:** Alpine's FFmpeg is built with `--enable-gpl --enable-version3`; linking it
   would make the image a GPLv3 work, incompatible with publishing an Apache-2.0 image. That is why the
   `Dockerfile` **builds its own minimal libavcodec (LGPL, `--disable-gpl`)**, only with the necessary
   decoders and the VA-API hwaccel, from a tarball pinned by version.

   **✅ implemented 23/10/2026** (until then this paragraph described the plan, not the actual
   `Dockerfile`, which still used Alpine's GPL package behind a "development only" `HWDEC=0` default).
   New multi-stage build (`ffmpeg-lgpl`): configures FFmpeg 8.0.1 with `--disable-gpl --disable-nonfree
   --disable-everything`, enabling only the 7 decoders hwdec.c actually calls (h264/hevc/vp8/vp9/
   mpeg2video/vc1/av1) plus their `*_vaapi` hwaccels — no avformat/avfilter/avdevice/swscale/swresample,
   no encoders. FFmpeg's own `configure` confirms the resulting build as `License: LGPL version 2.1 or
   later`, same source release Alpine ships, zero API/behavior difference in `hwdec.c`. Validated full
   `docker build` + real decode against server01's AMD Renoir (`h264 hevc(+10b) vp9(+10b) mpeg2 vc1`,
   same capability already proven with Alpine's GPL package). Resulting libs are smaller too (~8 MB vs
   Alpine's full 19 MB package). **`HWDEC` default flipped from `0` to `1`** — no longer dev-only, this
   removes the last blocker to it being on by default in a public Apache-2.0 image.

   Sub-steps: (1) ✅ **done on 06/10/2026**: a vendor-agnostic decode session with libavcodec
   (`backend/native/vaapi-daemon/hwdec.c`, not wired to the daemon yet), tested only on the host with a
   command-line client. **12 of 12 supported cases give frames identical to software** (H.264 High with
   B-frames at 720p and 1080p, HEVC Main10 4K HDR10 and VP9 profile 2 4K, on Polaris, Iris Xe and the
   5700G), and the only case without hardware (VP9 on Polaris) is rejected without falling back to
   software. Detail and how to repeat it in the daemon's README. Pending in this sub-step: testing AV1
   and VP8 (Iris Xe advertises them) and measuring the real decode CPU; (2) protocol v2 with one session
   per stream (a persistent connection served in its own thread of the daemon, so as not to block the
   encode), one access unit per request, output of 0 to N frames already reordered, flush and end of
   stream, plus a command for the backend to ask what the host decodes. **(2a) ✅ done on 06/10/2026**,
   host only: `protocol.h` (`VAAPI_CMD_HWDEC`, `VAAPI_CMD_HWDEC_CAPS`), the daemon built with `HWDEC=1`
   and a reference client in C (`hwdec_client.c`) that serves as a guide for the Android component.
   Verified on Polaris, Iris Xe and the 5700G: all supported clips give frames identical to software
   **through the daemon**, two simultaneous streams run at once, and a codec without hardware (VP9 on
   Polaris) is rejected. **(2b) zero-copy frames: pending, and only if needed.** Frames currently travel
   as bytes (compact NV12/P010): up to 1080p it is cheap (~93 MB/s in NV12, a few % of one core); the
   copying only hurts at 10-bit 4K (~25 MB per frame, ~750 MB/s at 30 fps). With a 720p or 1080p screen,
   YouTube rarely asks for 4K, so it is measured before building it. The natural route is the inverse of
   the encoder's: Android allocates the output buffer and passes its fd to the daemon, which decodes and
   blits with VPP there; (3) on the Android side, a Codec2 component with delayed output for the
   B-frames, rebuilt with AOSP, and dynamic registration in `media_codecs.xml` according to what the host
   supports; (4) validate bit by bit against software and measure CPU on Polaris, Iris Xe and 5700G, with
   real content (SmartTube); (5) record the per-codec capabilities in the combinations database (one
   `chequeo` per codec, e.g. `hwdec.h264`, `hwdec.hevc10`, `hwdec.vp9`).

   **Difficulty: High** — with VA-API, whoever decodes has to build the buffers of every frame and handle
   references and reordering, and the Codec2 component goes from one-request-one-frame to delayed output.
   **Its own gate** (it does not block the one below): play H.264 High at 720p/1080p, and VP9/HEVC where
   the hardware supports it, on an instance on AMD and on Intel with hardware decode, with output
   equivalent to software's and a clearly lower CPU use.

   **Results on n02 (Iris Xe) with SmartTube, 06/10/2026** (hardware decoders in the instance, a
   1280x720 screen, scrcpy connected at the same time): 720p and 1080p at 24 fps smooth (0 dropped
   frames), 720p at 60 fps AVC smooth, a higher-resolution 60 fps H.264 with stutter (more than half the
   frames dropped), 2160p VP9 does not keep up, and **HDR (VP9 profile 2, 10-bit) fails** because the
   component rejects 10-bit output. The current path does GPU→RAM→socket→copy to
   gralloc→compositor (which rescales to the screen)→conversion→encode, all in one thread per stream.

   **Critical finding (06/10/2026): P010 restarts the whole of Android in redroid.** Gralloc's allocator
   service (`gralloc_gbm_bo_create`, gralloc.gbm.so) dies with SIGFPE (division by zero) when allocating
   a P010 buffer, and since the allocator is critical, zygote and system_server restart: on the n02
   instance (Iris Xe) scrcpy was left pointing at the old system and looked hung. It was triggered by
   `getHalPixelFormatForBitDepth10` / `isHalPixelFormatSupported`, which allocate a test buffer. The
   component now **neither requests nor queries P010**: 10-bit output (HEVC Main10, VP9 profile 2) is
   delivered as 8-bit YV12 with the high 8 bits (verified bit by bit against ffmpeg on Polaris). No real
   HDR or 10-bit range, which scrcpy does not preserve either. Pending: Android's software decoders make
   the same query with 10-bit VP9 and will probably bring the system down on this image (untested); it
   is a redroid gralloc bug to report upstream.

   **Known limitation of this stage (decided 06/10/2026):** SmartTube keeps offering UHD and HDR formats
   in its menu even though the instance's screen is 720p and does not declare HDR (it does not filter by
   screen). Provisional solution: set the default maximum quality in SmartTube (e.g. 1080p 60 fps VP9
   without HDR), which the player respects. HDR is deliberately not hidden: the decoder accepts it and
   delivers it as 8-bit, whereas removing those profiles would send the video to software decoders that
   would probably restart Android. It is reviewed once the advertised-resolution limit exists (point 3).

   **Per-stage measurement (06/10/2026, Polaris on jgustavo46, through the full Android path;
   `REDROID_FORGE_HWDEC_STATS=1` prints these averages when each session closes).** Milliseconds per
   frame, daemon side:

   | clip | MB/frame | GPU wait (decode) | GPU→RAM download | compact copy | build queue | socket write | daemon total |
   |---|---|---|---|---|---|---|---|
   | H.264 720p60 | 1.4 | 0.5 | 2.5 | 0.1 | 0.6 | 1.2 | ~5.2 (31 % of a core at 60 fps) |
   | H.264 1080p | 3.1 | 0.7 | 4.3 | 0.2 | 0.9 | 3.2 | ~9.6 |
   | HEVC 4K | 12.4 | 2.6 | 13.6 | 1.6 | 2.9 | 4.6 | ~26 (ceiling ~38 fps) |

   **What dominates is the GPU→RAM download (50-55 %), not the decode** (0.5-2.6 ms, the GPU has plenty of
   headroom). 12.4 MB in 13.6 ms is ~0.9 GB/s: slow video-memory reads, typical of mapping the surface
   with `vaDeriveImage` on a discrete GPU (the `av_hwframe_transfer_data` route). Next come the CPU copies
   (queue + socket + conversion in Android, serial in one thread) and, last, the decode. At 60 fps the
   budget is 16.7 ms per frame: 720p and 1080p fit, 4K does not. Intel was not measured (n02 paused for
   RAM) nor the Android side (socket read and copy into the block), which adds to the total.

   **Improved GPU→RAM download (06/10/2026, Polaris).** `av_hwframe_transfer_data` (ffmpeg) was compared
   against `vaGetImage`, `vaDeriveImage` + a normal copy and `vaDeriveImage` + SSE4.1 non-temporal loads
   (`REDROID_FORGE_HWDEC_DOWNLOAD=ffmpeg|getimage|derive|derive-sse`). The three direct modes give frames
   identical to ffmpeg. Download + compact copy per frame and end-to-end fps through Android: 720p60
   2.4→1.0 ms (160→188 fps), 1080p 4.3→1.9 ms (82→134 fps), 4K 14.6→8.3 ms (31→37 fps). **`derive-sse` is
   the default**, with a self-check: the first frame of each session is also downloaded through ffmpeg and
   compared byte by byte; if the direct download fails or differs (Intel tiling, another driver) the
   session goes back to the ffmpeg path and reports it on stderr. **Not tested on Intel (Iris Xe) or the
   5700G**: it may fall back to ffmpeg there, or gain less, and it has to be measured. With this, what is
   left as the daemon's most expensive parts are the queue and the socket (~3 ms per frame at 1080p).

   **Frames through shared memory (06/10/2026, Polaris).** The daemon creates one memfd per session (512 MiB
   virtual, it only occupies what the frames write), sends it through SCM_RIGHTS in the open response
   (`HwDecOpenRequest.flags = VAAPI_HWDEC_OPEN_SHM`) and downloads every frame directly there; the component
   maps it read-only and copies from there into the gralloc block. Two copies fewer per frame remain (the
   daemon's queue and the `write`/`read` through the socket) and the queue + socket time goes from ~3 ms to
   ~0. Without the flag the protocol is still the inline one as before. Frames identical to the reference in
   all clips (8 and 10 bits). Pure performance (`NO_HASH=1`, without verifying pixels), hardware against
   Android's software decoder on the same machine: H.264 720p60 431 vs 298 fps, H.264 1080p 222 vs 125,
   HEVC 1080p 196 vs 196, HEVC 4K 55 vs 70. **The value is the CPU it leaves free, not the fps:** total host
   CPU per 100 frames (it includes the tool and the framework in both cases): H.264 1080p 0.64 s with
   hardware against 2.44 s with software (3.8x less), HEVC 1080p 0.72 against 2.14 (3.0x less), HEVC 4K 1.69
   against 5.62 (3.3x less). Pending: the seccomp `.policy` now carries `recvmsg` (it is not enforced in
   redroid, but it is on a real device); and measuring Intel and the 5700G.

   **Validation in real use (06/10/2026): success.** SmartTube on an instance of jgustavo46 (Polaris, El
   Cóndor), viewed through scrcpy from Patagones (two cities, two ISPs, no direct Tailscale connection: it
   goes through a DERP relay), playing a 1080p 60 fps AVC 7.7 Mbps video from a 16K test channel: hardware
   decode and encode at the same time, 0 frames dropped by the player, the daemon at 10-20 % of a core,
   impeccable quality and a very slight stutter in scrcpy. What is recorded as an improvement, not as a
   blocker:
   - ✅ **Done (07/10/2026): the encoder now honors the bitrate.** It used to ignore it (fixed QP 26; `EncodeRequest` did not carry it
     and the Android component did not read it). Now the component declares `C2_PARAMKEY_BITRATE` and sends it with every frame
     (`EncodeRequest.bitrate`; an older component without the field is accepted as "not specified" and keeps QP 26), and
     the daemon steers the QP of every frame (`ratectl.h`: all-intra sizes follow `C * 2^(-QP/6)`, complexity re-estimated
     per frame, a decaying debt term, budget measured in time so variable-rate sources work). The hardware stays in CQP, so
     it works the same on any driver. Measured on Iris Xe with `screenrecord` over scrolling content: asked 2 / 8 Mbps
     -> 2.3 / 7.5 Mbps (it was ~50 Mbps at 720p60); a bitrate above what the content needs just floors at QP 14. Simulation
     test: `test/ratectl-test.c`; `REDROID_FORGE_ENCODE_STATS=1` prints the real bitrate every 5 s. Original finding: scrcpy asks for 8 Mbps and the daemon encodes at ~50 Mbps
     at 720p60: it explains the very high quality and the slight stutter on the remote upload. Solution:
     CBR/VBR control in the daemon (bitrate and fps field in the protocol, a rate-control attribute in
     `vaCreateConfig`, VA-API miscellaneous parameter buffers). Encode phase, after the first version. A
     possible quick test: an environment variable to raise the QP.
   - **Intermittent hang of the Polaris VCE** (`ring vce0 timeout`, attributed to `daemon:cs0`, GPU reset with
     `VRAM is lost`), **2 times in ~16 min** of 1080p60 playback + scrcpy (22:33 and 22:49): after the reset,
     surfaceflinger and systemui abort in Mesa and Android restarts. On the second, the daemon had been idle
     for ~10 s (0 % CPU) and hung with the first frame on resuming: suspected VCE reactivation after idling
     (power gating) or the 300→2000 MHz memory clock jump, unverified. The low clock (300 MHz) is stable on
     that GPU. If it repeats: cross-check with `pp_dpm_mclk`, try disabling the VCE power gating
     (`amdgpu.ppfeaturemask`) or pinning the power state. No repro with decode alone.
   - **The daemon was not relaunched** after dying (the GPU reset aborts it with SIGABRT: "The CS has
     cancelled because the context is lost"), leaving all instances without encode or decode until the next
     `ensureDaemonRunning()`. ✅ Done: a supervisor in `hwAccel.js` that relaunches it with increasing wait
     (1 s, doubling up to 30 s; back to 1 s if it lived more than a minute). Tested by killing it with
     SIGKILL: it comes back in 1 s.

   **30/10/2026 — escalated from "investigate root cause" to an operational recommendation: do not
   enable `HWDEC` on AMD Polaris.** The user has since reproduced this same Polaris VCE hang/GPU-reset
   enough times in real use (independently of this specific test) to be confident it is not a fluke of
   that one session, and decided it is not worth chasing the exact root cause (power gating reactivation
   vs the memory clock jump, both still unverified above) before recommending against the combination.
   This is specifically about **hardware decode and hardware encode running at the same time on Polaris**
   -- the paragraph above already notes "no repro with decode alone", and this does not affect hwenc by
   itself (the far more valuable half for this project: every scrcpy session needs it, while hardware
   decode only matters for in-instance video playback, e.g. YouTube/SmartTube, a use case with much less
   real demand). On AMD Polaris specifically: build with `HWDEC=0`, or leave it on but do not enable
   hardware decode in whatever consumes the stream, and keep hwenc. **Not yet investigated: whether
   software decode (Android's own) alongside hwenc is actually stable on Polaris** -- the user's own next
   step, to be verified in real use before writing it up as confirmed, not assumed from this not having
   crashed yet.

   **Intel Iris Xe (n02, 07/10/2026): all verified.** H.264 720p/1080p, HEVC 1080p, HEVC Main10, VP9 and VP9
   profile 2 (10-bit): frames identical to the reference (0 different) in the three codecs, with shared
   memory and the direct download through `vaDeriveImage`+SSE: **on Intel it did not fall back to the ffmpeg
   path** (the first-frame self-check passed). Bug fixed in this test: the VP9 CSD that Android delivers (the
   WebM `CodecPrivate`, which starts with 0x01) was being prepended to the first frame as if it were
   SPS/PPS and libavcodec rejected it (`frame_sync_byte_0 out of range`); now only H.264 and HEVC get the
   configuration prepended. Total host CPU per 100 frames (test tool, which also copies every frame into a
   ByteBuffer: a player with a surface does not pay that), hardware against Android's software decoder:
   H.264 1080p 1.99 s against 5.32 s (2.7x less), HEVC 1080p 1.80 against 4.87 (2.7x less), VP9 1080p 1.72
   against 2.46 (1.4x less), VP9 720p 1.02 against 1.26 (1.2x less). **The VP9 saving is modest**: libvpx is
   very efficient and the fixed cost of the path (copying 1.4-3 MB per frame into gralloc, and the
   framework) weighs. In fps, VP9 software wins (116 against 93 fps at 1080p) and HEVC ties. n02 uses a
   laptop CPU and had its development stack running in the background.

   **AMD 5700G / Vega (server01, 07/10/2026): all verified, without touching production.** A test instance
   (backend on port 8099, adb 5700, binder slot 5, its own containers and volume) coexisting with the 6
   dashboard instances, which stayed **identical** (the same containers and dates, the same binderfs, the same
   ports); when finished, everything was dismantled, including the binderfs nodes and the official image that
   had been pulled. The 5700G registers H.264, HEVC and VP9: the three codecs, in 8 and 10 bits, give 0
   frames different from the reference, with shared memory and direct download (without falling back to
   ffmpeg). Decode only, short clips, no scrcpy, so as not to load the GPU shared with the production
   instances (a GPU reset would affect all of them); CPU was not measured because of production's background
   noise. To coexist with another orchestrator `REDROID_FORGE_BINDER_RESERVED` was added (a list of binder
   slots not to reuse): the backend only knows the slots of its own registry and, with an empty registry, it
   would have picked slot 1 and reused the binder of a foreign instance. Incidental: on this machine
   Android's software decoders give a 1080p different from the reference (the hardware ones, identical).
   **Verified platforms: AMD Polaris (jgustavo46), Intel Iris Xe (n02) and AMD 5700G (server01).** NVIDIA is
   left for last, as decided.

   **Next batch of hwdecode (order decided 06/10/2026):**
   1. ✅ Measure time per stage (table above). The Android side and Intel are missing.
   2. ✅ 10-bit output in the component: HEVC Main10 and VP9 profile 2, as 8-bit (see the finding above).
   3. **Advertised-resolution limit = the largest standard step (240/360/480/720/1080/1440/2160p) that fits
      in the instance's screen, rounding down, with a floor at 720p**, and never above what the hardware
      decodes (the daemon reports that). It is applied when the instance is created (`media_codecs.xml` and
      the size limit of the Codec2 interface); a screen change requires recreating or re-patching. To check
      with SmartTube: the software decoders keep declaring 4K and a player that looks at the maximum across
      all of them could keep offering UHD.
   4. Cheap gains according to the measurement (✅ download through `vaDeriveImage`+SSE done; ✅ shared memory
      done; the staged threads and SIMD on U/V are missing): staged threads (decode N+1 while N is downloaded
      and sent), `vaCopy` instead of reading video memory with the CPU, shared memory (memfd) instead of a
      socket, SIMD in the U/V separation.
   5. If that is not enough, 2b (zero-copy): it keeps the frame on the GPU end to end; the compositor
      rescales it without going through the CPU. Risk: whether redroid's gralloc accepts the format and
      tiling modifier.
   Scaling inside the daemon before downloading the frame saves a copy but changes the size the app sees:
   only as an explicit option, never by default.

   **HDR (noted 06/10/2026): it is not preserved through scrcpy today, and it blocks nothing.** Redroid's
   screen does not declare HDR (`supportedHdrTypes=[]`, no wide color), scrcpy 4.1 has no HDR/10-bit
   options, and the encoder is 8-bit H.264: HDR video arrives as SDR. Preserving it end to end would be
   another project (an HDR display in Android, HEVC Main10 encode, a scrcpy and a client that handle it).
   **scrcpy changes fast:** it is a point to **review periodically**, because a new version could cover part
   of this. The value of this goal is the CPU saving and codec compatibility, not HDR fidelity.

**Gate:** an instance created from `redroid-forge` reproduces the same acceleration behavior already
validated separately, on at least one real AMD/Intel host and one real NVIDIA host.

## Phase 3 — Fake WiFi + device profile spoofing

**Difficulty: Medium** — code already written and tested elsewhere (`jg-dashboard`); the work is porting it
and adapting the `build.prop` paths that are already known to vary per image.

**Steps:**
1. Port `DEVICE_PROFILES`/`buildDeviceProfileScript` from `jg-dashboard` (`redroid.service.ts`) to the new
   backend. ✅ done — `backend/src/lib/deviceProfile.js` (`samsung` profile, revert to `redroid` restoring
   from backup), wired into `POST /instances/:id/device-profile` (gated by its manifest, see
   `assertDeviceProfileReady` in `routes/instances.js` — it is opt-in per request, not a module required by
   any image, so it does not go through `moduleGate.check` but through `moduleAcceptance.isAccepted`
   directly). Coverage in `backend/test/deviceProfile.test.js`.
2. Confirm that the fake WiFi ported in Phase 0 remains intact. ✅ done — the same behavior and log messages
   as before, covered by the existing `hwsimWifi.js` tests plus the new concurrency ones (step 4).
3. Validate applying/reverting a profile (e.g. `samsung`) from the new UI. **[PENDING]** — no UI has been
   added yet (this round of work was limited to the HTTP endpoint), and in any case this needs a host with
   real Docker to be validated, not available in the environment where this port was done.
4. **Fix the known race condition of `ensureHwsimWifi`**. ✅ done in code — `hwsimWifi.js` now serializes
   every claim of a phy/iface pair through a module-level promise queue (`hwsimClaimTail`/`runHwsimClaim`),
   with the same nuance of "do not reload `mac80211_hwsim` if another instance still has phys in use".
   **Correction to this very entry:** when writing the code, the reference method
   `claimHwsimPhyPair`/`hwsimClaimTail` that this entry said already existed in
   `jg-dashboard/redroid.service.ts` was looked for — **it does not exist there** (the repo was cloned and
   the whole file reviewed). What does exist in that file is the nuance of "0 free phys, is any other
   instance using them?" inside `ensureHwsimWifi` (with no queue/serialization — that file has the same
   race today) and the general promise-queue pattern at service level (`bootQueueTail`, used for something
   else, the startup order). The fix here was designed by applying that same pattern to the hwsim problem,
   not by copying a method that does not exist. **Validated only with a mocked unit test**
   (`backend/test/hwsimWifiConcurrency.test.js` — it mocks `child_process.execFile`/`dockerRuntime`,
   simulates 2 concurrent calls against a shared host state and verifies disjoint claims); **not yet tested
   against a real dual-instance startup race on hardware** — attempted on 22/10/2026 directly against
   `jg-dashboard` v1's production instances on server01 (not redroid-forge's own port, there is no catalog
   image wiring `needsHwsimWifi` yet to create a real redroid-forge instance with it) by reloading
   `mac80211_hwsim`, which **broke 3 real production instances** (destroyed the phys already living in their
   netns) — recovered via the dashboard's own stop/start API, no data lost. **Do not reload
   `mac80211_hwsim` on a host with other live hwsim users again** — if this needs re-testing, do it on an
   isolated host or during an announced maintenance window, never opportunistically next to production.
   Real root cause of the *operational* symptom this gate cares about (several restarts needed before WiFi
   takes) turned out to be different from the race itself — see the dashboard-side bug found and fixed the
   same day, next paragraph.

5. **Real root cause of the "needs several restarts" symptom, found and fixed in `jg-dashboard` v1 (not
   redroid-forge) on 22/10/2026 — port the fix here too when wiring an instance's `needsHwsimWifi`.** Phys
   moved into a container's netns tie their lifecycle to it: if Docker tears the netns down while a phy is
   still inside (a plain `stop()`), the kernel frees the phy instead of returning it to the host's default
   netns — confirmed for real (`iw phy` showed them gone after a stop, back after adding the fix). With a
   pool sized exactly to the number of WiFi-capable instances (no slack), any one leaked phy permanently
   starves one instance until every WiFi instance happens to be down at once (the only path that re-triggers
   a full `modprobe` reload). Fixed in `jg-dashboard/api/src/remote/redroid/redroid.service.ts`
   (`releaseHwsimPhys`, called before `stop()`/`delete()`/the two device-profile-triggered `restart()`s) —
   validated with 3 consecutive real stop/start cycles on a live production instance, WiFi connected on the
   first try every time (previously intermittent). **`hwsimWifi.js` here has the same gap** (only ever moves
   phys IN via `claimHwsimPhyPair`, never OUT before a stop) — port the same fix (release on stop, using
   `nsenter -t <pid> -n iw dev` + `iw phy <phy> set netns 1`, matching `parsePhyIfacePairs`) once an instance
   actually uses this module for real, before trusting it in production.

6. **Found and fixed on 22/10/2026, validated against real Docker (the Phase 3 gate's "needs a host with
   real Docker" is now met for this part): `dockerRuntime.exec()` never set `Env`, so a bare `docker exec`
   got a generic Linux `PATH` without `/system/bin`/`/system/xbin` — every `su`/`ip`/`getprop` call failed
   with "executable file not found in $PATH" despite the binaries being right there.** Fixed centrally in
   `dockerRuntime.js` (`ANDROID_EXEC_ENV`), not per caller. **Second, separate bug found in the same pass:
   toybox's `su` (the official redroid image) parses its first argument as a WHO/uid, not a `-c` flag** —
   `su -c '...'` fails with `su: invalid uid/gid '-c'`; the portable form is `su 0 sh -c '...'`. Fixed in all
   4 call sites (`deviceProfile.js`, `hwsimWifi.js` ×3) and their test (`deviceProfile.test.js`'s index-based
   assertions updated to the new 5-element array shape). **Validated for real**: applied the `samsung`
   profile to a live instance via the real API, confirmed with `getprop ro.product.brand` → `samsung`;
   reverted, confirmed back to `redroid`. Not yet known whether this exact `su` syntax issue also affects
   `jg-dashboard`'s own `su -c` calls — checked by hand for its wifi-v3 image (a different, Magisk-ish `su`
   that DOES accept `-c`) and it does not reproduce there; don't assume it's fine on every image without
   checking its `su` the same way.

7. **Renamed to "wifi-interno" and wired as a real per-instance optional module, 23/10/2026** (the
   catalog's own `needsHwsimWifi` flag/field keeps its name -- only the user-facing module id
   changed, matching `kernel/virt_wifi/README.md`'s naming note: "wifi-interno" over "fake-wifi"/
   "wifi-falso", same idea, no negative framing). `wifi-falso.json` → `wifi-interno.json`; added to
   `moduleGate.OPTIONAL_PER_INSTANCE` (an image can still FORCE it via `needsHwsimWifi`, same dual
   pattern as gapps/`hasGapps`, but any image can now also have it opted into per instance). Exposed
   in the frontend both at creation (a checkbox next to gapps/arm-translation) and on an existing
   instance (its own column + edit row, reusing the exact `/:id/display` recreate route and 428
   contract-gate flow already used by the hwenc/hwdec codec toggle). `scheduleWifiFixes` (the trigger
   that actually runs `hwsimWifi`'s claim) now reads `requiredModuleIds` directly instead of a
   separately-cached `needsHwsimWifi` boolean that was never recomputed on an edit -- the previous
   field would have gone stale the moment someone toggled this through the new edit UI.
   **Validated for real** against this host's real Docker: created an instance with `wifi-interno`
   (428 contract gate fired correctly, accepted, created, 2 phys claimed into its netns, confirmed via
   `iw dev`), toggled it off through the edit route (recreated, no new claim), stopped/deleted it
   (host phy count back to the full pool of 6 both times).
   **Attempted but not actually working: porting jg-dashboard's `releaseHwsimPhys` (phy-release-
   before-teardown) fix**, flagged as needed in step 5 above "once an instance actually uses this
   module for real" -- which, as of this step, it now does. Wired into stop/restart/delete/the
   display-recreate path (`hwsimWifi.releaseHwsimPhys`, same `nsenter -t <pid> -n iw dev` discovery
   as jg-dashboard). The move itself (`iw phy <phy> set netns <target>`, also nsentered into the
   instance's netns so the phy is visible to the caller) **reproducibly fails** on this host with
   "No such file or directory (-2)" -- tried the plain non-nsentered form, a valid non-"1" target
   pid, and confirmed `iw dev` succeeds in the exact same nsenter call right before it; root cause
   not found (likely some nl80211 netns-ownership check on the SET_WIPHY_NETNS path that the claim
   direction, which always moves FROM the caller's own current netns, never exercises). Despite that,
   phys were empirically observed to correctly return to the host's default netns on their own after
   both a plain stop() and a display-triggered recreate on **this** host/kernel -- so whatever bug
   jg-dashboard hit there may simply not reproduce here, or only under conditions these two tests
   didn't exercise. Left in place as a harmless best-effort (logs at `log()`, not `warn()`, so it
   does not cry wolf on every stop -- see the function's own comment in `hwsimWifi.js`), **not** as a
   trusted safety net -- re-investigate (strace/kernel source, or just re-test on whichever host ends
   up running this in anger) before relying on it. The actual safety net today is still
   `claimAndAssignHwsimPair`'s own "0 free phys → reload mac80211_hwsim" fallback.

**Gate:** the profile spoof can be applied/reverted from the new UI, with the correct `build.prop` files
according to the image, and restarting two or more instances with fake WiFi at the same time leaves none
without radios. **Partial:** the concurrency fix, the profile spoof (via API, now verified against real
Docker, not just a mock), the exec PATH/su-syntax bugs, the phy-leak-on-stop root cause, and wiring
`wifi-interno` as a real per-instance module (step 7) are all done; missing to close the gate completely:
re-validating the concurrency fix (two instances claiming at once) on real hardware under a safe
(non-production) setup, and resolving the phy-release-on-stop gap above for good (it may simply not be a
real problem on this host, but that has not been confirmed either way under the exact conditions
jg-dashboard's incident happened under).

## Phase 4 — Generic module contract system

**Difficulty: Medium** — new design, but bounded: a manifest schema, a generic modal, and a record of the
accepted version. There is no ambiguity of scope, it only has to be built.

**Steps:**
1. Define the manifest schema (section 5 of `REQUIREMENTS.md`). ✅ done — a hand-written validator (without
   adding a JSON Schema dependency) in `backend/src/lib/moduleManifests.js`, one JSON manifest per module in
   `backend/src/modules/manifests/`.
2. Build the generic contract modal that renders it (frontend). ✅ done — `frontend/contracts.js`, a single
   dialog for the 6 modules.
3. Implement the per-version acceptance record in the backend, and the blocking of execution without a
   current acceptance. ✅ done — `backend/src/lib/moduleAcceptance.js` (record) +
   `backend/src/lib/moduleGate.js` (blocking), hooked into create/start/restart of `routes/instances.js`.
   With no auth yet (Phase 6), the acceptance holds for the whole installation, not per user.
4. Retrofit: move GApps, Magisk, fake WiFi, device profile, GPU mode, CPU/RAM to this generic contract
   instead of ad hoc toggles. ⚠️ partial — GApps and fake WiFi (which did have ad hoc enablement logic tied
   to image flags) are retrofitted and gated; Magisk adds its flag (`hasMagisk`) and goes through the same
   gate for the first time. Device profile, GPU mode and CPU/RAM **had no execution logic ported yet**
   (they remain pending from Phases 2/3) — they have their manifest and can already be queried via `GET
   /api/modules` (including `compatibleCon`), ready to be hooked to `moduleGate` as soon as their real
   execution exists.
5. Implement `compatibleCon` (deferred from Phase 1): the manifest declares the compatible Android
   version/GPU mode, and the backend does not offer the module if the chosen image does not meet it. ✅ done
   — `moduleManifests.isCompatible`/`incompatibilityReason`, reusing the `androidVersion`/`gpuMode` fields
   the catalog has had since Phase 1 (without duplicating that metadata). `moduleGate.check` applies it
   before creating/starting; `GET /api/modules?imageId=` exposes it so that a future optional-module
   selector can query it.

**Gate:** activating GApps (the non-free reference case) requires reading and accepting a contract generated
from a manifest before the backend runs anything.

## Phase 5 — User-defined modules + CIFI pilot

**Difficulty: High** — there is no prior convention inside the project for this (it is design from
scratch, although with external references), and the pilot case (CIFI) is a script with known subtle bugs
(inheritance of the `adb` lock after reboot) that must not be reintroduced when migrating it.

**Steps:**
0. ⬜ Open — **Known-combinations database + GApps/Magisk modules on top of the official image** (decision
   05/10/2026, see `REQUIREMENTS.md` section 2). It replaces the catalog's custom images (`gapps-official`,
   `wifi-v3`): the base is the official image pinned by digest, and GApps/Magisk are injected per instance
   from packages with a known version and `sha256`, verified before use. It includes: the database format,
   a snapshot included in every release, an optional update from the external repo with verification, and
   an "unsupported" tier for whatever is not in the database. Design in `docs/KNOWN-COMBINATIONS.md` (a
   7-sub-step plan). Sub-step 1 ✅ done: the pure core `backend/src/lib/knownDb.js` (validation, support
   resolution, anti-rollback `serial`, ed25519 signature) + the seed snapshot `backend/db/snapshot.json` +
   tests. **It is not yet wired** into instance creation. Sub-step 2 ✅ done: a read-only API (`/api/db`,
   `/api/db/combinaciones`), loading by `serial` with a fallback (`knownDbStore.js`) and a Doctor check;
   snapshot at `serial` 2 with the Intel Iris Xe validation. Sub-step 3 ✅ done: download + ed25519
   signature verification + anti-rollback + atomic update (`knownDbUpdate.js`) and the signing tool
   `backend/scripts/db-sign.js`. The maintainer's key was generated on 05/10/2026
   (`backend/db/trusted-keys.json`) and the `fogelmanjg/redroid-forge-db` repo was created; without trusted
   keys nothing is queried or applied. The images used by `jg-dashboard`'s redroid keep being maintained
   there, but are not relevant to `redroid-forge`: they are separate projects and do not have to be
   compatible with each other.
1. ✅ **Done, partial** — Designed and implemented the convention for modules with execution logic tied to
   the **lifecycle of an instance** (stages 3-6, see `docs/ARCHITECTURE.md` section "Phase 5: the generic
   runner and the `etapa`/`entry` convention"): a manifest with `etapa`/`entry`, `entry` resolved relative
   to the module's folder, a fixed export name per stage (`prepareCreate`/`integrate`/
   `ensureHostInfraReady`/`ensureRuntimeReady`). It is **not** yet the "user module" convention this step
   originally asks for (periodic cron-style schedule + pause/resume/status, CIFI reference) — that one is
   still undesigned. What was solved is the most urgent and already real case of the project: `hwenc`
   (Phase 2) had integration logic written but wired by hand in `instances.js`, without any generic hook
   point.
2. ✅ **Done, including persistent scheduling (22/10/2026)** —
   `backend/src/lib/moduleRunner.js` orchestrates stages 3-6 from `instances.js` (create/start/restart),
   replacing the special-casing of `hwenc`/`hwAccel` that existed there. The **periodic scheduling**
   mechanism this step asked for (run every N minutes, persistent pause/resume/status, for CIFI-style
   watchdogs) is now designed and implemented too: stage 7 (`etapa: [7]`, a manifest `schedule.intervalMs`,
   an entry exporting `runTick(instanceId, containerId)`) plus `backend/src/lib/moduleScheduler.js` (one
   `setInterval` per instance+module, pause flag persisted on the instance record, `GET`/`POST
   /api/instances/:id/watchdogs(/:moduleId/pause|resume)`) — full design rationale in `docs/ARCHITECTURE.md`
   section "Phase 5: stage 7, the periodic watchdog". This phase's runner now covers both "what runs at the
   moment of creating/starting an instance" (3-6) and "what runs in a loop while the instance lives" (7).
3. ✅ **Done (22/10/2026)** — Ported the CIFI watchdog (`backend/src/modules/cifi/`) onto the stage-7
   convention, replacing the cron script + `flock` conceptually (the script itself,
   `~/scripts/cifi-watchdog.sh`, was not touched/removed — this is the redroid-forge side, a separate
   project per the Phase 7 clarification above). The original's exact tap positions/retries/timing were
   kept; what changed is talking to the instance via `dockerRuntime.exec()` instead of spawning real `adb`
   — which also means the **inherited-lock bug from step 4 cannot recur here**: there is no `adb` daemon
   for a watchdog tick to spawn or inherit a file descriptor from, dockerode's exec API never shells out.
4. **Superseded by step 3's design, not separately validated.** The inherited-lock bug was specific to
   spawning real `adb` from a cron job (see the original script's own top comment) — moving the watchdog
   to `dockerRuntime.exec()` removes the mechanism that bug depended on, so there is nothing of that
   specific kind left to validate live for days. What IS still open: a real multi-day run of the CIFI
   module itself against a live instance with the actual game, to catch anything else unrelated to the
   adb-lock bug (see the `[PENDING]` note below).
5. ⬜ Open — A second pilot, the same mechanism: the persistent fake-WiFi reconnection watchdog (today
   hardcoded in `jg-dashboard`, see `claimHwsimPhyPair`/`wifiWatchdogs` in `redroid.service.ts`) migrates
   to a script-module instead of being ported as is. Good next exercise of the now-implemented stage 7,
   since the logic to port already exists and is already proven in production.

**In addition to what was originally asked in steps 1-2** (a positive side effect of leaving the lifecycle
runner properly generic, not ad hoc for hwenc): `hwenc` went through the same contract gate as
GApps/Magisk/fake WiFi, derived from `img.hwEncCapable`. **Update 10/10/2026:** `hwEncCapable` now only
says "this image supports hwenc", and hwenc is an **optional module of each instance**, on by default
when the image supports it: `POST /api/instances {"modules": [...]}` lists exactly the optional modules
(`gapps`, `hwenc`) the instance gets, and omitting `modules` keeps the previous behavior (hwenc on). An
instance that opts out stays out across restarts (its choice is persisted in `requiredModuleIds`).
`GET /api/modules` also reports `hostCompatible` (the host's GPU vs `compatibleCon.hostGpuVendor`), so
the UI offers the option only where it can work. The create form exposes width, height, dpi and fps,
validated on the server (`lib/instanceParams.js`: they end up in the kernel command line).

**[PENDING] nothing of what was done in steps 1-2 was validated against a real host with Docker/redroid**
— there is only unit-test coverage with fixtures/mocks (`backend/test/moduleRunner.test.js`,
`backend/test/moduleContract.test.js`). Before using this with real hardware, run the complete flow
(create → inject into `/vendor` → start → post-boot fixup) against the official redroid image on an
AMD/Intel host. The same caveat applies to stage 7/step 2-3 (22/10/2026 addition): unit-tested only
(`backend/test/moduleScheduler.test.js`, `backend/test/cifiWatchdog.test.js`), not run yet against a
real host.

**Gate:** CIFI runs as a module inside `redroid-forge` (pause/resume/status from the app, no manual cron
editing), validated live without the known bug reappearing. **Partial** — CIFI runs as a module with
real pause/resume/status via the API (steps 1-3 done), and the specific bug the gate names (the adb-lock
inheritance) cannot reappear by construction (step 4). **Not met yet**: no live validation against a real
host with the actual game (steps 3-4's remaining half), and step 5 (the second pilot) is still open.

## Phase 6 — Network exposure: local by default, interfaces opt-in

**Redefined (24/10/2026)** from the original "Optional authentication (Keycloak)" into a broader
**"Security and integration with external tools"** theme, split across this phase and the next three.
Written for anyone running this, not tuned to any one deployment: someone on a Debian desktop running one
or two instances to play a game gets a locked-down, zero-config default and never has to think about any
of this; someone running a farm of instances as a sysop gets every knob below, documented well enough to
use them.

**Difficulty: Low-Medium** — no new dependency, it is tightening defaults that are already wrong and
adding a per-resource choice on top.

**Problem, confirmed in code, not hypothetical:** `redroid` itself has no access control of any kind — ADB
on 5555 answers anyone who can reach it. Today, nothing stops that reach: `dockerRuntime.js`'s `create()`
hardcodes `HostIp: '0.0.0.0'` on every instance's port binding (reachable from every host interface, LAN
included), and the app's own UI/API runs under `network_mode: host` in `docker-compose.yml` with no bind
address of its own either — so even an instance that *is* properly locked down doesn't help if the thing
that can create/delete/start/stop it is itself reachable from anywhere.

**Steps:**
1. The app binds to `127.0.0.1` by default; an env var overrides it for whoever deliberately wants it
   reachable beyond the host.
2. Each instance's ADB port binds to `127.0.0.1` by default too (fix the hardcoded `0.0.0.0`).
3. Discover the host's network interfaces (name + address) and surface them in the UI.
4. Per-instance interface selection (multi-select — Docker supports binding the same container port to
   several host interfaces at once, e.g. localhost **and** a Tailscale IP simultaneously), applied through
   the existing recreate mechanism (another sub-section in the "Configure" panel, same pattern as
   resolution/codec/WiFi).
5. A clear, non-blocking warning wherever an interface other than localhost is chosen while no auth
   (Phase 7) is configured — warn, never hard-block, consistent with how the rest of the app already
   handles risky-but-legitimate combinations (known-combinations tiers, restore mismatches).

**Gate:** a fresh install with zero configuration answers only on localhost, for both the app and every
instance; any interface can be opened deliberately, per instance and for the app itself, with a visible
warning when that combination has no auth behind it.

**✅ Done (24/10/2026).** Steps 1-4 implemented and live-tested against real containers on this host (not
only unit tests): confirmed the app and a fresh instance both bind to `127.0.0.1` only by default, that an
instance opened on a LAN address is genuinely reachable there, and that a LAN address stays unreachable
when not opted into. Step 5's warning is unconditional for now rather than gated on "no auth configured" —
Phase 7 (the only thing that could make it conditional) does not exist yet. **Found and fixed along the
way, not anticipated by the original design:** `0.0.0.0` is not additive with a specific address on the
same port — Docker either rejects the combination outright (CLI) or silently publishes no port at all
(the Engine API dockerode uses, confirmed live, the more dangerous failure mode since nothing errors).
Both `instanceParams.parseBindHosts` and the Configure panel's "Network" checkboxes now treat
`0.0.0.0`/`::` as exclusive with everything else instead of letting that combination reach Docker.

**28/10/2026 — real incident: `appBindHost` (a single address) meant giving up loopback to get
Tailscale, found while chasing an unrelated report** ("the fleet's own `scrcpy-redroid.sh`, which
SSHes into this host and reads the API over `localhost`, suddenly listed zero instances"). Root
cause: an admin had pointed this app's own listener at the Tailscale interface (to reach the UI
remotely without a reverse proxy) -- `app.listen(PORT, host)` only ever binds the ONE address it is
given, so that silently gave up loopback too, breaking every local tool that assumes the app is
always reachable on `localhost` from its own host. Fixed properly rather than patched around:
`appBindHost` (string) became `appBindHosts` (array), same shape as an instance's own `bindHosts`,
with `127.0.0.1` implicit and impossible to leave out (`server.js` now calls `app.listen()` once per
address, never just one). The Settings "App network" section is now a checklist (localhost
checked+disabled) instead of a `<select>`, sourced from the same already-filtered interfaces list the
per-instance picker uses (`GET /network/interfaces`), not the unfiltered `/interfaces/all` meant for
correcting the filter itself. `lib/settings.js`'s `get()` transparently migrates an on-disk legacy
`appBindHost` the first time it is read, so an install already past first boot does not silently lose
whatever address it had chosen (confirmed live on this very host: it would otherwise have become
loopback-only on upgrade, locking the admin out of the UI they were using remotely at that moment).

**Same investigation, one more layer down:** even with loopback reachable again, `scrcpy-redroid.sh`
still got `{"error":"Not logged in"}` once Phase 7's `local`/`oidc`/`both` auth is on, since a plain
`curl` has no session cookie and this app never had a credential type for scripts. Rather than build a
new credential mechanism, `auth.js`'s `attachUser` now treats a request from loopback (`req.ip` --
never a spoofable header, this app never sets `trust proxy`) the same as "none" mode's fixed
admin-bypass user, regardless of which auth mode is actually configured. Reasoning: whoever can
already reach this app from THIS SAME HOST has strictly more power already (reading `data/*.json`
directly, managing Docker, ...) than the API grants -- the same baseline trust this app always had
before Phase 7 existed, just narrowed to loopback instead of every request. Live-verified: `curl
127.0.0.1:8099/api/instances` returns real data with zero cookie even in `local` mode, while `curl
100.73.0.50:8099/api/instances` (the Tailscale address, still bound) correctly still demands one; the
real `scrcpy-redroid.sh` pipeline (`curl | jq`) now lists both real instances exactly as the script
expects.

## Phase 7 — Access control: roles, per-instance ownership, pluggable auth

**Difficulty: High** — a real permission model plus a generic (not Keycloak-specific) auth abstraction.

**Design:** "admin / user / instance owner" is not three flat roles — it is two independent axes. A
**global role** (what you can do at all: create for anyone, see/manage every instance, touch settings) and
**per-instance ownership** (a new `ownerId` field on each instance, set to whoever created it, or
reassignable by an admin). The example that motivated this: a user who can only see/start/stop the
instances they own, not create or delete any — that is a role with no create/delete capability, combined
with the ownership scope, not a fourth role.

**Steps:**
1. A small, fixed permission model: roles × a capability list (view, start/stop, create, delete,
   configure, backup/restore, manage settings) × ownership scope (own vs. any). Admin bypasses ownership
   checks.
2. `ownerId` persisted per instance; every protected route checks role + ownership before acting, and the
   UI hides/disables actions the current user cannot perform rather than only failing after the fact.
3. Pluggable auth backend, selected via an env var, default `none` (today's behavior, unchanged):
   - `none` — zero auth, any user sees/does everything (the Phase 6 default case keeps working exactly
     as before).
   - `local` — a minimal built-in account store (no external dependency) for someone who wants a login
     wall without standing up an identity provider.
   - `oidc` — a **generic OIDC client**, not a Keycloak-specific integration. Keycloak, Authentik, Auth0,
     Zitadel, etc. all speak OIDC, so supporting the protocol covers "any authenticator" without a
     per-provider integration. Maps OIDC roles/claims onto the permission model from step 1.
4. Confirm `none` stays behaviorally identical to today — this phase adds capability, it does not remove
   the zero-friction default.

**Gate:** with auth `none`, identical to today, any user sees everything. With `local` or `oidc`, two
different accounts genuinely get different capabilities, verified live (not just by code review) — one
limited to its own instances with no create/delete, another with broader access.

**✅ Done (24/10/2026).** Steps 1-4 implemented. `backend/src/lib/permissions.js` (role × capability ×
ownership, admin bypass, 404-not-403 for an instance invisible to the caller so IDs cannot be probed to
tell "not yours" apart from "does not exist"), `userStore.js` (`local` accounts, scrypt-hashed, no new
dependency), `session.js` (stateless HMAC-signed cookies, no `express-session`), `oidc.js` (generic OIDC
via `openid-client@5.7.1`, pinned to the last CommonJS release — v6 is ESM-only and this backend has no
build step), `auth.js` + `routes/auth.js` (the Express wiring and `/api/auth/*` routes), all gating every
route in `routes/instances.js`/`settings.js`/`backups.js`, plus a login screen, a logout button, an
admin-only Users panel, and per-capability hide/disable throughout the frontend. **Live-verified
end-to-end in `local` mode** (not just unit tests, same discipline as Phase 6): an admin, an operator and
a viewer account against the real running container — admin saw every pre-existing instance (created
before this phase, so ownerless) while operator/viewer saw none of them; the operator created its own
throwaway instance and could see/stop/delete it, the viewer could not see it at all (404, not 403) nor
create one of its own (403); `none` mode re-confirmed behaviorally identical to before this phase.
**Redesigned 25/10/2026 — OIDC is identity-only, roles are never read from the IdP.** The original design
in step 3 above ("maps OIDC roles/claims onto the permission model") conflated two things kept separate
on purpose from here on: proving WHO someone is (the IdP's actual job) and deciding WHAT they can do here
(this project's own job). User-driven redesign, same motivation as this project's own federation plans
below (Phase 8) — identity and permissions are meant to end up as two separable concerns, possibly
resolved by two different systems, not one IdP token doing both. `oidc.js`'s `handleCallback` now returns
only `{id, username}` (the `sub`/`preferred_username`), nothing role-shaped — `mapRole`, `rolesClaimPath`
and the three `*_ROLE` env vars are gone. A new `roleAssignments.js` is the actual "permissions backend"
for OIDC identities: a local table (`data/role-assignments.json`), keyed by the external id, admin-managed
through a new "Identities" panel (parallel to the local-mode "Users" one). **A brand new identity that has
never logged in before starts with NO role (pending) and cannot log in until an admin assigns one** —
deliberate, confirmed with the user: nobody gets in just by having an account on the IdP.
`REDROID_FORGE_OIDC_BOOTSTRAP_ADMIN_ID` solves the obvious chicken-and-egg (nobody could ever approve the
very first admin otherwise) the same way `REDROID_FORGE_LOCAL_ADMIN_USER/_PASSWORD` does for `local` mode,
except re-checked on every login rather than once, so logging in once to discover your own `sub` in the
data file, setting the var, and logging in again works without a restart in between. **Forward-looking
seam, not built yet:** `roleAssignments.resolveRole()` is the one function a later integration would need
to change to delegate to a real separate permissions service (e.g. Plenum, see Phase 8's own "reusing
Plenum's roles") instead of this local table — `oidc.js`, `auth.js` and the routes would not need to
change at all. Verified: unit tests only (`oidc.test.js`, `roleAssignments.test.js`) — no live IdP in this
environment, same gap as the paragraph below.

**Redesigned again, same day (25/10/2026) — OIDC is also multi-provider now.** User's own framing: "ask
Keycloak, ask Google, ask Plenum, ask Rio Negro's federation, whichever one actually vouches for this
person right now" — any number of trust sources configured at once, picked by the person logging in, not
one fixed provider baked into a handful of singular env vars. `REDROID_FORGE_OIDC_PROVIDERS` replaces
`REDROID_FORGE_OIDC_ISSUER_URL`/`_CLIENT_ID`/`_CLIENT_SECRET`/`_REDIRECT_URI` with a JSON array, one object
per source (`id`/`label`/`issuerUrl`/`clientId`/optional `clientSecret`); `REDROID_FORGE_OIDC_REDIRECT_BASE_URL`
derives every provider's own callback URL from its `id`, so adding a provider is one JSON object, never a
second place to register/keep a callback URL in sync by hand. The login screen fetches
`GET /api/auth/oidc/providers` (public) and shows one "Log in with X" link per configured source.
Because the same `sub` is only unique WITHIN one issuer's own namespace, every identity's external id is
now the composite `${providerId}:${sub}`, never the bare `sub` — `roleAssignments.js`'s rows gained
`providerId`/`providerLabel` (purely informational, shown in the admin "Identities" panel) but its actual
key, bootstrap-admin matching, and everything else about role resolution is unchanged, still per full
composite id. ⚠ Breaking, same deployment this applies to as the identity-only redesign above (none yet,
no live IdP ever configured in this project) — `REDROID_FORGE_OIDC_BOOTSTRAP_ADMIN_ID` now has to be the
full composite id, not a bare `sub`.

**OIDC login is origin-gated (21/12/2026, 1.6.x).** The OIDC flow always returns to
`REDROID_FORGE_OIDC_REDIRECT_BASE_URL` — the IdP only ever redirects to that one registered URI. So if a
person reached the forge on a *different* origin (e.g. a raw LAN/Tailscale IP after #71 made exposing one
forge on several host addresses routine), offering a "Log in with X" button would just yank them to another
URL mid-login. Now the login screen reads a new origin-aware endpoint `GET /api/auth/oidc/login-options`
(public) instead of `/oidc/providers`: it returns the provider list only when the request's `Host` matches
the host of `REDROID_FORGE_OIDC_REDIRECT_BASE_URL` (host[:port] compared, scheme ignored so a TLS-terminating
reverse proxy that preserves `Host` still counts), otherwise `{ providers: [], wrongOrigin: true }` and the
screen shows a neutral notice + local login. The notice never names the correct URL (the server sends only a
boolean), so a visitor on the wrong origin learns nothing about where OIDC lives. `/oidc/providers` stays
origin-blind because post-login pages (account linking, the Identities panel) need the full list to resolve
provider labels regardless of how the admin got in. **Admin takeaway:** for OIDC to work at all, set
`REDROID_FORGE_OIDC_REDIRECT_BASE_URL` to the exact URL people reach the forge at, and register the matching
redirect URIs in the IdP; OIDC is then usable only from that URL, and every other address falls back to local
login (`REDROID_FORGE_AUTH=both`).

**Known gap, not yet verified:** `oidc` mode's live callback against a real IdP — no IdP was available in
this environment, so only its pure parts (enablement detection, PKCE/state bookkeeping, and now role
assignment in isolation) are unit-tested; worth a real pass against an actual Keycloak/Authentik instance
before relying on it. **✅ Closed 26/10/2026, see below.**

**Live e2e pass against a real IdP, plus five follow-on features (26/10/2026).** A throwaway Keycloak
(`redroid-forge-test` realm) stood in for "a real IdP" — this drove the first-ever actual callback
through `oidc.js` end to end, which immediately surfaced a real bug unit tests never could: the callback
route passed `oidc.handleCallback()`'s `{id, ...}` straight into `roleAssignments.upsertSeen()`, which
expects `{externalId, ...}` — `externalId` was always `undefined`, so `undefined === undefined` silently
collapsed every distinct OIDC identity onto the single first-ever-created row, and
`REDROID_FORGE_OIDC_BOOTSTRAP_ADMIN_ID` could never match anything real. Fixed by mapping the fields
explicitly at the call site. Confirmed live: login → "pending" (no role) → admin approval → re-login →
admin UI, exactly as designed.

That same live pass led to five more pieces, all user-driven mid-session:

- **`both` mode** — local accounts and OIDC providers on the same login screen at once (`auth.js`'s
  `LOCAL_ENABLED`/`OIDC_ENABLED`, derived from mode instead of a single string compare everywhere).
- **Unified Identities panel** — one table/API (`GET /api/auth/identities`) merging local accounts and
  OIDC identities (`source: 'local'|'oidc'`), plus a completed local ABM that did not exist before
  (`email`, `resetPassword`, `setRole` on `userStore.js` — previously create/delete only).
- **Explicit account linking** (`backend/src/lib/accountLinks.js`) — lets one person reach the same
  local account through several OIDC identities too. Design question the user raised first and wanted
  settled before building anything: should a self-claimed/IdP-claimed email ever be trusted to mean "same
  person" as an existing local account? No — an email is a claim, not proof, and claims can be reused,
  recycled or spoofed. The only safe proof of sameness is the person being logged in as BOTH sides at
  once, so a link can only ever be created from `/api/auth/me/links/:providerId/start` while already
  authenticated as the local account being linked TO — never derived from matching any field after the
  fact. Once linked, logging in via that external id mints a session AS the local account (same id, same
  role), bypassing `roleAssignments.js` entirely for that identity.
- **First-run setup wizard** — `none` mode previously had no in-app way to even create the first admin
  before flipping `REDROID_FORGE_AUTH`; `POST /api/auth/setup/admin` creates one live (no restart needed,
  `userStore.js` was always mode-agnostic), the Identities tab (now shown in `none` mode too, since the
  synthetic admin-bypass user already satisfies `isAdmin()`) shows the exact `.env` line and restart
  command (`REDROID_FORGE_REPO_DIR`, a new display-only env var threaded through from `docker-compose.yml`'s
  own `${PWD}`, so the instructions name a real path instead of a vague "find your .env somewhere"), and
  polls `GET /api/auth/me` until the mode actually flips — the subsequent login IS the end-to-end
  validation.
- **Self-lockout guard** — the wizard above only shows itself in `none` mode, so setting `local`/`both`
  with zero local users and no `REDROID_FORGE_LOCAL_ADMIN_USER`/`_PASSWORD` used to mean a permanently
  locked login screen with no way back in short of editing `data/users.json` by hand. `auth.js` now
  downgrades to `none` (or leaves `both` alone when an OIDC provider is configured — that half still has
  a working login button) whenever it computes, once at require time, that nothing configured could ever
  actually let someone in. Self-heals the instant a restart sees a real way in.

**Verified:** live, end to end, for every item above (the live-IdP OIDC flow, `both` mode, account
linking round-tripped through a real second login, the wizard's full create → instructions → poll →
restart → login cycle, and the lockout guard actually tripping and un-tripping on a real restart) — not
just unit tests, same discipline as every other phase. Unit coverage: 411/411 passing
(`accountLinks.test.js` new, `auth.lockout.test.js` new, `userStore`/`quotas`/`auth` tests extended).

**Redesigned again, same day (25/10/2026) — `ownerId` is a list, `createdId` is new, and operators get
resource quotas.** User's own motivating example: a household's shared TV instance of a game, meant to be
usable by more than one person at once ("romina y yo", later possibly a third person) — the old single
`ownerId` could not express that at all. Resolves the "reassign owner" gap this same paragraph used to
describe as unsolved.

- **`ownerId`** is now an array — every id in it can see/use the instance, scoped by their own role's
  capabilities exactly as before (`permissions.js`'s `ownerIds()` normalizes a legacy bare string or a
  missing field to an array too, so nothing from before this breaks). Always at least one id: an edit that
  would empty the list is rejected outright (`PUT /api/instances/:id/owners`, full replace, "transfer-
  ownership" capability) — there is no way to leave an instance ownerless or lock everyone out of it by
  mistake.
- **`createdId`** is a deliberately DIFFERENT question from `ownerId`: who the instance's resource usage
  counts against, for the quota below — "`createId` says whose quota it counts against, `ownerId` who
  can use it" (the user's own framing). Set once at creation (the creator), mutable only through
  attribution (`PUT /api/instances/:id/created-by`): an operator can only attribute it to THEMSELVES, and
  only on an instance they already have access to (same ownership-scoped capability) — they can never
  attribute it to a third party, which would let them dump their own usage onto someone else's quota
  without that person's own action. Admin has no such restriction (admin already bypasses quotas
  entirely) — including attributing an instance to themselves as a deliberate "rescue", which exempts it
  from every quota from then on.
- **Operator resource quotas** (`backend/src/lib/quotas.js`) — two independent, both-optional ceilings,
  whichever is reached first blocks the request: a PER-OPERATOR cap (`backend/data/quotas.json`, admin-
  managed per person from the Users/Identities tab) and a shared POOL cap across every operator at once
  (`settings.json`'s `operatorPoolMaxVcpus`/`operatorPoolMaxMemoryMb`, one value, admin-managed from
  Settings). Neither configured = unlimited, same as every optional limit elsewhere in this project.
  Checked live on create and on `POST /:id/resources` (live resize), never as a running counter — always
  the real sum of `cpusetCpus`/`memoryMb` across every other instance sharing the same `createdId` (or,
  for the pool, every instance whose `createdId` currently holds the operator role at all), read fresh
  from the store every time. vCPU counting had to grow a small backend-side helper
  (`instanceParams.countCpus`) mirroring the frontend's existing `parseCoreSet`, because `cpusetCpus`
  already accepted ranges (`"4-7"`), not just flat comma lists — confirmed in the actual validation regex,
  not assumed. A new `GET /api/auth/directory` (any logged-in user, not just admin) exists purely so an
  operator sharing an instance has a way to pick a target by username, without needing admin's own
  account-management view. **Verified:** unit tests only (`permissions.test.js`, `quotas.test.js`,
  `store.test.js`'s migration coverage, `instanceParams.test.js`'s `countCpus`) — the new routes
  (`/owners`, `/created-by`, `/api/quotas`, `/auth/directory`) have no route-level test, consistent with
  every other route in this project (verified live by hand against real Docker, not supertest); that live
  pass has not happened yet for this specific feature.

**30/10/2026 — auth mode and OIDC providers now manageable live from the Identities panel, not
only via `.env` + restart with no visibility into what is configured.** Until now, switching
`AUTH_MODE` or adding an OIDC provider meant editing `.env` blind and restarting to find out if it
worked. `settings.js` gained `authMode`/`oidcProviders` (same precedence pattern as `appBindHosts`,
Phase 6: a UI-set value wins once non-null, the env var is only the bootstrap default before the UI
is ever touched). `oidc.js` split `listProviders()` (the existing strict validator) off a new
`rawProviderList()`, plus `addProvider`/`updateProvider`/`removeProvider` -- adding one provider via
the UI builds on top of whatever `rawProviderList()` already returns, so it never silently drops a
pre-existing env-var-configured provider. New routes: `PUT /auth/mode` (guarded by
`ALLOWED_MODE_TRANSITIONS = { none: [local], local: [both, none], both: [local] }`, each transition
with its own safety check -- `none → local` needs an admin to already exist, any `→ both` needs at
least one provider configured, `both → local` needs an existing local admin, `local → none` needs
`confirm: true`) and `/oidc-providers` CRUD (never echoes a stored `clientSecret` back, only
`hasClientSecret: true/false`). A mode switch still requires an actual restart -- `AUTH_MODE` is
read once at require time, and this project has never allowed a settings change to trigger its own
restart, since this container holds the Docker socket. Deliberately **not exposed**: `oidc`-alone as
a UI-reachable mode (only `none`/`local`/`both`) -- discussed with the user and left for a future
decision, reachable today only by setting `REDROID_FORGE_AUTH=oidc` by hand if ever wanted.
**Real bug found and fixed along the way:** every "restart to apply" instruction already in this
project's UI (setup wizard, `appBindHost`'s hint, and now this one) said `docker compose up -d` --
which does nothing when only `backend/data/*.json` changed, since Compose only recreates on an
`.env`/image diff it can actually see; corrected to `docker compose restart` in all three places.
**Live-verified end to end** (not just the 451 unit tests, which stayed green throughout): a real
Keycloak client (realm `plenum`) and a real Google OAuth client were created, `none → local → both`
was driven live from the UI including the restart step, and a real login round trip was completed
through both providers from an actual browser. Neither the Keycloak client secret, the Google
client secret, nor the specific provider configuration used for that test is part of this repo --
both live only in `backend/data/settings.json`, already gitignored.

## Phase 8 — Federation mode: `jg-dashboard` and Plenum as consumers

**Difficulty: Medium-High** — two real integrations against two different codebases (Angular/NestJS in one
case, Plenum's federated module in the other), coordinated with no real downtime over instances in use.

**Context:** `redroid-forge` exists
specifically so it never has to be embedded as a library inside Plenum or `jg-dashboard` to be useful
there; it stays its own process/container always. "Federated" only changes which identity provider it
trusts and whose roles it reuses — it is a mode switch (env var), on top of Phase 7's auth, not a
different architecture. `plenum-redroid` (the direct port into Plenum, started 08/2026) and `jg-dashboard`'s
own `redroid.service.ts` are both already **deprecated** by this: `redroid-forge` is the only place new
redroid work happens, and each predecessor gets removed only once `redroid-forge` reaches parity with
what that specific predecessor did (gradual, piece by piece — not a single cutover).

**Clarification (05/10/2026, still holds):** `redroid-forge` and `jg-dashboard`'s redroid are two separate
projects that do not have to be compatible with each other (neither images, nor instances, nor state) —
tests happen on `jgustavo46`, not on server01. There is no migration of images or instances from the old
dashboard.

**Steps:**
1. `jg-dashboard` starts calling `redroid-forge`'s API instead of using its own `redroid.service.ts`.
2. Plenum does the same (`plenum-redroid`'s replacement) — pointed at Plenum's **existing** Keycloak realm
   via Phase 7's `oidc` backend, reusing Plenum's roles rather than defining new ones.
3. Document exactly what "has everything configured" means for each (which realm, which roles map to
   which `redroid-forge` permissions).
4. The old code in both stays in place untouched (the coexistence policy, section 4) during the whole
   run-in period.

**Gate:** both operate real instances exclusively through `redroid-forge` during a run-in period, with no
regressions, authenticating through each host's own existing identity provider.

## Phase 9 — Advanced: port-knocking for ADB/scrcpy access (built and live-verified 28/10/2026)

**Difficulty: Medium-High.** Originally framed as "research first" (`(to) investigate`, not commit to) --
see the reality check below, still valid background, now resolved into a concrete design.

**Reality check (original framing, still the right starting point):** classic port knocking (a fixed port
sequence) is obscurity, not real security -- a patient observer can still find it. A real version
(`fwknop`, Single Packet Authorization with actual crypto) is stronger, but normally needs to manipulate
`iptables` **on the host**, which from inside a typical container means either `NET_ADMIN` or running the
daemon outside the container entirely. For anyone already using Tailscale (or any private overlay
network) for exposure, picking that interface in Phase 6 already gets most of the same outcome -- nothing
outside the private network can even see the port -- with none of this complexity; this phase is for the
sysop who genuinely needs a raw LAN/public interface too.

**Key realization that resolved the "separate companion" tension:** `redroid-forge` already runs
`--privileged --network host` (needed for everything else it does -- binder, cgroups, the Docker socket).
It is therefore *already* in the same network namespace as the host's real `iptables` -- the `NET_ADMIN`
problem the original framing worried about does not actually apply here. `fwknopd` can run as one more
supervised process inside the existing container (same pattern as the hwenc/hwdec VA-API daemon), with no
separate companion, no extra host install.

**Second realization that simplified the model further:** this project's whole access-control layer
(Phase 7) is exactly the "prior authenticated channel" that classic SPA exists to substitute for when
there is none. So the knock here is never sent by the device that will actually run adb/scrcpy -- it is
sent by `redroid-forge`'s own backend, on behalf of an already-logged-in, already role-checked user,
the moment they click "open access" in the UI. SPA's crypto still does real work (the port stays
genuinely closed/invisible until that happens, and `fwknopd`'s own timeout-based rule cleanup is more
robust than a hand-rolled timer that would leak an open rule if the Node process restarted mid-window) --
it is just never the end user's own job to knock.

**Agreed design:**
- One `fwknopd` instance, one shared key, one static `access.conf` stanza: `SOURCE: 127.0.0.1` (the
  backend is the only client that ever knocks, always from localhost), `OPEN_PORTS` covering the whole
  configured ADB port range. No per-instance stanza -- legitimacy was already decided by Phase 7's auth
  before the knock is even sent, the knock itself is just the mechanism.
- **Per instance AND per bound interface**, not a single instance-level toggle: a new field alongside
  today's `bindHosts` (e.g. `knockRequiredHosts`, a subset of it) lets each interface decide
  independently. User's own example: instance `5580` reachable over Tailscale with no knock at all, and
  over the internet-facing interface only behind one -- same instance, two different rule scopes (each
  Docker `PortBindings` entry is already a distinct `HostIp:port`, see `dockerRuntime.js`, so the
  DROP/ACCEPT rules scope cleanly to `-d <that interface's IP>` without touching the others).
- Default-DROP for any interface marked as requiring a knock, from the moment it is marked that way.
- **A connection that is already open survives past the knock window, unconditionally; only a NEW
  connection attempt needs a fresh knock.** This needs one deliberate, permanent exception rule per
  guarded interface+port -- `-m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT` -- since `fwknopd`'s own
  generated rules are plain, non-conntrack-aware ACCEPTs; without this exception, every packet of an
  already-open session (not just the handshake) would need to keep matching the (expiring) knock rule,
  silently killing an in-progress adb/scrcpy session the instant the window elapsed. Confirmed with the
  user this is the wanted behavior, explicitly: the window is "how long you have to start a connection",
  never "how long the connection lasts" -- reconnecting after a disconnect needs a new knock, nothing
  about a live session times out.
- Knock window default: **1 minute** to successfully connect. Configurable per request, **no cap enforced
  by the app** (explicit user decision -- "at the administrator's own risk") -- requesting more than the
  default shows a warning message (never a block) that a longer window leaves the port answering for
  longer before anything connects, independent of how long a session that does connect then lasts.
- Target IP: originally pre-filled from the HTTP request's own source IP (`req.ip`), always editable by
  hand. **Changed 08/11/2026** (v0.6.3): that pre-fill was actively wrong whenever this app sits behind
  a reverse proxy pointed at loopback (Plenum's Caddy, exactly the gap flagged below at the time) --
  every visitor saw the proxy's own address, not theirs, no matter who they were. Tried replacing it
  with the browsing device's own address detected in-page via WebRTC's old ICE-candidate leak; confirmed
  live that no major browser (Firefox, Chrome/Edge/Brave -- mDNS-obfuscated, Safari) exposes this to a
  page any more, so there was nothing reliable left to read client-side either. Landed on: no pre-fill
  at all, a clearly separate read-only line showing the server's own fixed address, and a collapsed
  per-OS terminal command (with a copy button) to find the browsing device's own address from the OS
  itself, hinted to the right address family (Tailscale CGNAT vs. private LAN) for that server address.
- UI: a toggle per bound interface in the instance's existing "Network" panel ("requires a knock", off by
  default); when on, a small control to request access (server address shown read-only, source IP
  field editable with the help described above, minutes pre-filled at 1) and the current state (closed
  / open until HH:MM).

**Steps, all done:**
1. `fwknopd` as a supervised process inside the existing container (`lib/fwknop.js`), spawned by
   `server.js` at boot + the generated/stored shared key (same pattern as `session.js`'s own secret) +
   generated `fwknopd.conf`/`access.conf`.
2. `knockRequiredHosts` field (`instanceParams.parseKnockRequiredHosts` -- additive, default `[]`, no
   migration needed) + the DROP/ACCEPT/ESTABLISHED-exception rule management (`fwknop.ensureGuardRules`/
   `removeGuardRules`), keyed by interface IP + port, independent of container recreation.
3. `PUT /api/instances/:id/knock-hosts` (sets which bound interfaces require a knock, applies/removes the
   guard rules immediately -- no recreate), `POST /api/instances/:id/adb-access` (role+ownership gated
   like every other instance route, shells out to the real `fwknop` client against the local `fwknopd`),
   `GET` for current state + the request's own detected source IP.
4. Network panel UI (`frontend/app.js`): per-interface toggle (saved independently of the recreate-heavy
   "Apply" button above it) + a request-access control (IP pre-filled/editable, minutes, state line) per
   gated interface.

**Real collision found and fixed during live verification (28/10/2026), not foreseen by the design
above:** this host already runs its OWN, completely unrelated `fwknop-server.service` (systemd,
protecting SSH, pre-existing, not part of this project). `network_mode: host` + `pid: host` mean there is
no namespace of any kind separating this container's `fwknopd` from that one, and fwknop's library
default chain name (`FWKNOP_INPUT`) is the same for both -- confirmed live that this project's `fwknopd`
detected the existing jump rule and shared the chain rather than erroring, which would have meant this
container's `FLUSH_IPT_AT_EXIT: Y` (the library default) deleting the host's live SSH access rule on
every container stop. Fixed by giving this feature its own chain name (`REDROID_FORGE_FWKNOP_INPUT`,
`fwknop.js`'s own `CHAIN_NAME`) and setting `FLUSH_IPT_AT_INIT`/`FLUSH_IPT_AT_EXIT` to `N` outright --
verified live, twice, that a full container restart leaves the host's own SSH chain byte-for-byte
untouched. Two smaller bugs found the same way: `fwknopd` refuses to start if its config files are not
`0600` (now `chmod`'d right after writing), and the client's `--no-home-dir` flag refuses to run without
also setting `--rc-file` -- replaced with `--no-rc-file`, which needs neither. Also added: `pid: host`
means an uncleanly-stopped container can leave a REAL orphaned `fwknopd` process on the host outliving
it, so `server.js` now has an explicit `SIGTERM`/`SIGINT` handler that kills it, and `fwknop.js`'s own
`start()` defensively `pkill -f`s a stale one (matched by this project's own config file path only, never
touching the host's unrelated service) before spawning a new one.

**Live-verified end to end (28/10/2026), via the real `fwknopd`/`fwknop` binaries and real `iptables`, not
just the unit suite:** `ensureGuardRules` appends the ESTABLISHED/RELATED exception before the DROP, both
idempotent; `requestAccess` (through the actual `fwknop.js` code path, not the raw CLI) knocks and a real,
time-limited `ACCEPT` rule appears in this project's own chain for the exact source IP/port requested;
`fwknopd` removes it on its own once the window elapses (`"Removed rule ... with expire time"` in its
log, no app-side timer involved); a full `docker compose restart` leaves exactly one `fwknopd` running
afterward (the stale one killed, not orphaned) and the host's own SSH chain unchanged throughout. Not
exercised live: the actual HTTP routes end to end through the browser/a real instance (this project
currently manages zero live instances to test against, and the fix above already needed a real IdP-style
dependency's worth of care) -- the route handlers are thin, already-tested-pattern wiring over the exact
functions proven above (`permissions.assertCan` + `instanceParams.parseKnockRequiredHosts` +
`fwknop.ensureGuardRules`/`requestAccess`/`getState`), same level of route-layer coverage as every other
route in `routes/instances.js` (this codebase has no HTTP-level test harness for that file at all).
**Correction, 28/10/2026, later the same day: this claim was wrong in the one way that mattered.** The
real `iptables`/`fwknopd` calls above were genuinely exercised, but never against a real instance's
actual traffic path -- see the addendum near the end of this phase for why that gap hid the actual bug.

**Gate, met:** an instance's internet-facing interface (but not its Tailscale one, if also bound) can
require a knock before its ADB port responds to anything new, triggered from the UI by an
already-authenticated user, with an already-open session surviving the window's expiry and zero effect on
any interface that does not opt in.

**28/10/2026 (later the same day) — Doctor check added, per the user's own follow-up:** the collision
found above is exactly the kind of thing an admin installing this on their own host could hit without
knowing it, so `doctor.js` gained a `fwknop` check (`checkFwknop()`) instead of leaving it as something
only this project's own commit history remembers. Two things bundled into one check, deliberately not
two: (1) is this project's OWN `fwknopd` actually alive -- `fail` only if some instance actually has an
interface gated (that interface is then unreachable with no way left to open it), `warn` otherwise, since
nothing is broken yet if nothing uses it; (2) is there a FOREIGN `fwknopd` on the host
(`fwknop.detectForeignFwknopd()`, a `pid: host`-aware `pgrep -af fwknopd` filtered by this project's own
config file path) -- never escalated past `ok`, since the chain-name fix above already makes it harmless
by construction, but surfaced with the one instruction that still matters if `CHAIN_NAME` or the
`FLUSH_IPT_AT_INIT`/`_EXIT` settings ever change later. Live-verified against the real host: correctly
singles out the pre-existing `fwknop-server.service` (SSH) as foreign while correctly NOT flagging this
project's own `fwknopd` process.

**28/10/2026 (still later the same day) — a third thing bundled into the same check, found while
testing the feature in the UI for the first time:** `knockRequiredHosts` said "gated" for an instance's
Tailscale interface while `adb connect` succeeded anyway, no knock performed. Root cause as understood
AT THAT TIME: this host's own pre-existing `INPUT` chain already has a blanket `ACCEPT * * tailscale0 ->
0.0.0.0/0` rule (no port restriction, a known "ALTA" item in this host's own hardening backlog), sitting
ahead of this project's per-host `DROP` -- the gate was correctly configured and never actually
evaluated. `fwknop.js` gained `detectBypassingRules(hostIp, port)`: walked `iptables -S INPUT` top to
bottom, stopped at this project's own `DROP` rule for that host:port, flagged any earlier `ACCEPT` not
scoped away from that host/port/protocol. **This diagnosis was real but incomplete -- see the next
addendum.** It correctly found A bypass, just not THE one that actually mattered.

**28/10/2026 (the same evening) — the real bug: the INPUT-based design never worked at all, on ANY
interface, for any real instance.** Testing the feature live against an actual running instance for the
first time (not just the unit suite) via `adb connect`/raw TCP from another host, through all three
states the UI allows (unbound, bound without a knock, bound requiring one): the LAN case, with the knock
correctly required and never requested, still let the connection through -- the Tailscale finding above
was not the whole story. Root-caused with kernel-level ground truth, not guesswork: `conntrack` (the CLI)
turned out not to be installed on this host at all, which had earlier produced a false "no active
connection" reading with its own `2>/dev/null` masking "command not found" -- caught and redone with
`ss`/`tcpdump`/native `nft` counters instead. Temporary, passive `nft insert rule ... counter` probes
(added then removed immediately after, never left in place) showed **zero** hits in `INPUT` for a real
connection and 5 hits in `FORWARD`, matching the container's own bridge IP, not the host's. Cause:
`dockerRuntime.create()` publishes every instance's ADB port through Docker's bridge network
(`PortBindings`), which Docker implements as DNAT in the `nat` table's `PREROUTING` chain --
confirmed live (`ip daddr <hostIp> ... dnat to <containerBridgeIp>:5555`) -- long before the host's own
`INPUT` chain ever runs. The rewritten packet is then *forwarded* (via Docker's own `DOCKER-USER` chain,
reserved for exactly this), never delivered locally. `INPUT` was simply the wrong chain from the start --
not a Tailscale-specific gap, a universal one; the tailscale0 rule above happened to be the first thing
that surfaced it, not the cause of it.

**Fix (same session): guard rules, the temporary access rule, and the bypass-detection scan all moved
from `INPUT`/host-IP to `DOCKER-USER`/container-IP.**
- `fwknop.js`: `ensureGuardRules`/`removeGuardRules` now take `(containerIp, hostIp, port)` and operate on
  `DOCKER-USER`, matching `-d <containerIp> --dport 5555` (`CONTAINER_ADB_PORT`, the container-side ADB
  port Docker always publishes, fixed regardless of the host-facing port each instance picks -- see
  `dockerRuntime.js`'s `ExposedPorts`/`PortBindings`) plus `-m conntrack --ctorigdst <hostIp>
  --ctorigdstport <port>`, matching the packet's ORIGINAL (pre-NAT) destination -- already fully populated
  by the time a packet reaches `FORWARD`, even for its own first SYN (verified live) -- to keep the gate
  scoped to the one host interface actually marked as requiring it, the precision `-d hostIp` alone used
  to give for free back when this lived in `INPUT`.
- `fwknopd`'s own dynamic rule insertion (`IPT_INPUT_ACCESS`/`CHAIN_NAME`) could not be reused for the
  temporary "access granted" rule: it is intrinsically `INPUT`-chain-shaped, and even retargeted it could
  not tell instances apart, since every container exposes the identical internal port 5555 -- there is no
  per-container destination in its own rule shape. `requestAccess` now installs this project's OWN
  comment-tagged temporary `ACCEPT` (`TEMP_TAG`, embedding its own expiry timestamp in the comment text)
  directly into `DOCKER-USER`, with a Node timer to remove it. The real `fwknop` client/daemon SPA exchange
  still happens on every request regardless (defense in depth, same "prior authenticated channel"
  reasoning as this module's own header comment) -- only the rule that actually enforces anything changed.
- Restart-survival for that temporary rule (the original reason to lean on `fwknopd`'s own expiry at all)
  is reimplemented at this layer too: `start()` now calls `sweepStaleTempRules()`, which reads
  `DOCKER-USER` for this project's own tagged rules, removes any already past their embedded expiry (self-
  healing a leak from an uncleanly-stopped previous process), and re-arms a fresh timer for the remaining
  time of any still legitimately open.
- The container's bridge IP (`dockerRuntime.getBridgeIp`) only exists while the container is actually
  running, and Docker does not promise the same one back on the next start -- unlike the old design, these
  rules are no longer stable across the instance's own lifecycle. `routes/instances.js` now applies/
  releases them at every point that matters: `applyKnockGuards`/`releaseKnockGuards` run on `/start`,
  `/stop`, `/restart`, `/:id/display`'s recreate (release the OLD container's rules before removing it,
  apply fresh ones for the NEW container's address after), and `DELETE` (release before the container is
  gone, since Docker's IP allocator can hand that exact address to a future, unrelated container).
- `doctor.js`'s `checkFwknop()` now calls `detectBypassingRules(containerIp)` (no more `hostIp`/`port` --
  the scope is the whole container, since DOCKER-USER sees it regardless of which host interface the
  traffic came in on) for every running, gated instance, scanning `DOCKER-USER` instead of `INPUT`.
- **Found live while re-verifying, not touched:** this host's `DOCKER-USER` chain already carries its own
  pre-existing content -- a blanket `-m state --state RELATED,ESTABLISHED -j ACCEPT` and a LAN-only
  `! -s 192.168.1.0/24 -i br0 -j DROP` -- unrelated to this project (part of this host's own existing
  FORWARD/DOCKER hardening). This project's own rules are appended after
  them with `-A`/`-I 1` for the temporary one, same non-destructive, append-only discipline this feature
  already followed for `INPUT`; neither pre-existing rule was read as instruction to change anything here.
- The stale `INPUT` rules the original (broken) design had installed for `cifi-2gb-test` were manually
  removed by hand on the live host once the fix was deployed -- they were this project's own debris, not
  the host's pre-existing rules, and nothing in the new code path would ever clean them up itself (the new
  `removeGuardRules` matches a completely different chain/shape).

**Actually live-verified end to end this time, against the real running `cifi-2gb-test` instance, from a
real second host on the LAN (not the unit suite, not a synthetic probe):** with the LAN interface marked
as requiring a knock, a raw TCP connect was refused; `POST /:id/adb-access` for that interface let the
exact same connection through immediately after; letting the 1-minute window elapse (observed for real,
not assumed) caused the temporary rule to disappear on its own and the next attempt was refused again;
the same sequence was repeated over the Tailscale interface and behaved identically (confirming the
original Tailscale-specific symptom is also gone, as a side effect of the real fix, not a separate patch).
`doctor.js`'s `fwknop` check reports `ok` (no bypass) for this instance afterward. The `aurora-host-test`
instance, which has no knock requirement configured, was left untouched throughout and confirmed
unaffected.

## Phase 10 — Removal of the old code + public polish

**Difficulty: Low** — it is cleanup and documentation, not new technical work.

**Steps:**
1. **Secure the old code on GitHub before deleting anything.** ✅ Done. 05/10/2026: `jg-dashboard` was
   pushed (the 2 pending commits, including `27bd149`, the last redroid work) and `plenum-redroid` — which
   was not a git repo nor existed on GitHub — was uploaded, frozen, to `fogelmanjg-plenum/plenum-redroid`
   (private, with a README marking it as archived and replaced by `redroid-forge`; without `.env` or
   runtime data). 16/11/2026: the 3 pending `jg-dashboard` files (unrelated to this decision — a
   `redroid-forge-prod` dashboard tab, a shared `HWSIM_RADIO_COUNT` bump, and unrelated CPU/APU gauges)
   were committed and pushed (`6be7a05`), and a `redroid-legacy-2026-11-16` tag was pushed on top of it.
   `plenum-redroid` turned out to already be archived at the GitHub level (read-only, not just a README
   note) — a tag cannot be pushed there and none was needed; its own last commit (`25aa48a`) already says
   so in its message.
2. Remove **all** the redroid code from `jg-dashboard` and `plenum-redroid` (only here, never before the
   Phase 7 gate), including the dead code of the `ws-scrcpy`/oauth2-proxy viewer. Decision (05/10/2026):
   that code stays on GitHub as an old project, dead and replaced by `redroid-forge`; nothing is ported as
   compatibility. ✅ Done 28/11/2026, after every instance had run on `redroid-forge-prod` since
   23/11. In `jg-dashboard`, its last state was committed and tagged `redroid-legacy-final`, with a
   message explaining how to bring it back. Then `8fcb22c` removed the `remote/redroid` and
   `remote/catalog` API modules and the Redroid tab; the tab that embeds redroid-forge stays. The 3
   stopped legacy instances, their data volumes and their custom images were deleted from server01.
   `plenum-redroid` needed nothing more: it was already archived read-only on GitHub.
3. Write the definitive README/CONTRIBUTING/attribution, issue templates. ✅ Done 16/11/2026:
   `CONTRIBUTING.md` and `.github/ISSUE_TEMPLATE/` (bug report, feature request) are new; `README.md`
   (and `README.es.md`) no longer claim "no bundled web viewer yet" or cite the stale Phase 0-7/9 +
   `v0.3.0` status from before Phase 11 shipped, and both now credit `scrcpy` (Genymobile) alongside
   the existing `redroid` credit.

**Gate:** the project is in a condition to be called **beta 0.9** — from here the donations/support
mechanism is picked up again (section 8 of `REQUIREMENTS.md`), not before.

✅ **Gate reached 28/11/2026.** All three steps are done, after a beta cycle (21-23/11) and six
release candidates soaked in production. The release that marks it is `1.0.0`, on 02/12/2026, with
the code of `1.0.0-rc.6`.

## Phase 11 — Embedded web viewer, own scrcpy-server protocol client

**Difficulty: Medium-High** — a real-time protocol client (H.264/Opus over raw TCP) plus a
WebCodecs-based browser player, built from scratch rather than embedding anything third-party.

**Why an own client:** a browser can never embed a native window, so some intermediary is always
needed. Four earlier approaches from the author's previous projects were reviewed (noVNC + x11vnc,
ws-scrcpy-web with WebCodecs, MediaMTX + WebRTC, and the ScrcpyForAndroid app) before deciding to
write a client of scrcpy-server's own protocol, with no third-party dependency, embedded directly in
the existing dashboard (no frontend framework).

**Design decisions (closed 15/11/2026):**
- The backend pushes `scrcpy-server.jar` into the container and starts it with `app_process`
  itself, and opens the video, audio and control sockets itself. One session per viewer carries all
  three; input travels over that session's own control socket, never through `adb shell input`.
- Video is H.264 only and audio Opus only, with no codec negotiation.
- One pointer, no multitouch (real scrcpy from a touch device covers that), and no IME/text
  composition: only the plain keycodes and text that scrcpy's control messages already support.
- Size: scrcpy-server's bound-one-dimension option (like `--max-size`), combined with the
  instance's own display width and height.
- Audio/video drift up to ~100 ms is acceptable; resyncing is desirable, not blocking. Input latency
  only matters on the one real hop (viewer's browser ↔ redroid-forge); no extra hops beyond it.
- No session limit and no "who is in control" arbitration: several concurrent scrcpy connections
  and controllers on one instance already work, and Android does not require exclusivity.
- A disconnected viewer (closed tab, lost network) must be detected and its container-side session
  killed (forward + scrcpy-server process): mandatory.
- Access reuses Phase 7 as is: watching needs `view` (any role), sending input needs `start-stop`.

Two independent, opt-in modes per instance, both reusing the existing `permissions.js` model
(`view` to watch, `start-stop` to send input) and the real `scrcpy-server.jar` this project pushes
and launches itself (no `adb shell input`, no third-party viewer):

- **Live preview** (15/11/2026): a persistent small preview per instance, on the Instances tab.
  Shipped via a much simpler `adb exec-out screencap` polling loop instead of real video —
  the shared VA-API hwenc daemon this host's scrcpy-server encode path depends on was found to
  fail intermittently under host-wide concurrent load (killing the whole scrcpy-server process,
  not just that connection), and the live preview never needed real smoothness to begin with
  ("I don't need smoothness", explicit decision). `backend/src/lib/screenshotCapture.js`,
  `backend/src/routes/viewer.js`, `frontend/viewer.js`.
- **Expanded viewer** (15/11/2026): full-screen, real video (H.264, `VideoDecoder`) + audio (Opus,
  `AudioDecoder`) + input (pointer → touch, a hidden `<input>` for plain committed text, a nav
  bar for back/home/recent-apps/volume), driving the real scrcpy-server pipeline built and
  validated for this project's own protocol client (`backend/src/lib/scrcpy/*`,
  `viewerSession.js`) — no screencap polling here, this is the actual streaming-quality
  experience the live preview explicitly is not. `backend/src/routes/viewerExpanded.js`,
  `frontend/viewerExpanded.js`.
  - **Audio, real device content (15/11/2026):** no Android image/host combination tried so far
    across this project ships a working Opus audio ENCODER (confirmed down to the vendor's own
    `media_codecs_google_audio.xml` — the decoder is declared, the encoder plain isn't, neither
    as an OMX name nor as a Codec2 component; the same gap was already independently found on
    `redroid11_x86_64` and on the `nvenc`+`venus3d` combination). AAC does encode on-device, but
    decoding it in the browser via `AudioDecoder` had already failed in an earlier attempt, so
    that path was ruled out too. The fix: request `audio_codec=raw` from scrcpy-server instead
    (uncompressed PCM, no on-device MediaCodec involved at all) and encode it to Opus ourselves,
    in process, one `opusscript` (pure WASM, no native build) instance per viewer session —
    `backend/src/lib/scrcpy/opusTranscoder.js`. Confirmed live with real audio content (not just
    silence) playing on the device.

**Gate:** both modes usable end to end on this host's own instances; no further milestone planned
beyond polish (a liveness heartbeat beyond the plain WS close/error already in place, if an
unclean-disconnect orphan session is ever actually observed in practice).

## Phase 12 — Node federation: peering between redroid-forge deployments

**Difficulty: Medium** — a new data model, a small pairing protocol, and an HMAC-signed identity
assertion, but none of it touches the hardest existing code: the scrcpy protocol, the hardware
codec layer, and `permissions.js` itself all stay unmodified. Design closed 16/11/2026 (the
steps below are that design); not started.
Deliberately sequenced after Phase 10's 1.0 gate (16/11/2026) — nothing here is required for 1.0,
and 1.0 itself is a cleanup/documentation milestone, not a feature-completeness one (see this
doc's own Phase 10 and `CHANGELOG.md`'s versioning policy). No version number pinned to this
phase yet; it starts once 1.0 actually ships.

**Context:** replaces `/usr/local/bin/scrcpy-fetch-config.sh` — a hand-maintained, SSH-based,
out-of-band script that lists every known redroid-forge deployment's instances by host
alias/port (found to have a real bug 15/11/2026: two deployments sharing a port number made it
silently return the wrong host's data under a different host's label) — with a native feature.
Not the same thing as Phase 8's "federation mode": that is `jg-dashboard`/Plenum consuming
redroid-forge as a client against *their own* identity provider. This phase is two or more
redroid-forge *deployments* ("nodes") talking to each other directly as peers.

Terminology, fixed to avoid colliding with the existing one: **node/peer** = a whole redroid-forge
deployment (desa, prod, the one on `jgustavo46` are three different nodes); **instance** keeps its
existing meaning (an Android container inside one node).

**Steps:**
1. Node-to-node pairing, mutual consent, symmetric (Syncthing-style): an admin adds a peer by URL
   (Tailscale-reachable, never public); the peer sees a pending request, its admin accepts or
   rejects; on acceptance both sides store a shared secret for each other (durable, revocable by
   either side at any time, not a one-time code). A node running `REDROID_FORGE_AUTH=none` cannot
   join — with no real accounts there is no "who" to ever authorize.
2. Once paired: each side can see the other's running instances (name/status only) — no operating
   them yet.
3. User visibility, admin-only: a node's admin can list the users of a paired node, only to pick
   who to grant a role to. No other user on either side sees this listing.
4. Manual, per-node role grants (no self-service in v1): the admin creates a
   `{peerId, remoteUserId, remoteUsername, role}` record — not a shadow local account. From there
   the remote user gets exactly what that role already grants locally: `permissions.js`'s
   `can(user, capability, instance)` needs zero changes, it already only cares about the shape
   `{id, role}`, regardless of where that came from.
5. Trust mechanism: an HMAC signature over a small claim ("this request is `remoteUserId`,
   capability X"), signed with the peering secret from step 1 — deliberately not a real OIDC
   exchange (no discovery, no visible redirect/login flow for the end user), and symmetric in a
   way classic OIDC isn't: each node is "IdP" for the other at the same time.
6. Operating a remote instance reuses the viewer wholesale: the local node relays bytes between
   the browser's WS and the *existing* viewer WS already running on the peer
   (`routes/viewerExpanded.js`, `viewerSession.js`, `wsServer.js`, Phase 11) — zero changes to
   `protocol.js` or the frontend decoders. Chosen over a direct browser-to-peer connection so the
   viewing browser never needs to reach the peer's own network, only the local node does.

**Gate:** two real nodes (desa + `jgustavo46`, or desa + prod) paired, with an instance on one
visible and operable from the other by an explicitly role-granted remote user, with zero changes
required to the scrcpy protocol/codec layer.

## Phase 13 — Cross-node `/data` migration

**Difficulty: Medium-High**, and genuinely depends on Phase 12 (you need to already see a peer's
instances before you can migrate one). Unlike Phase 12 (pure networking/auth), this one touches
real instance state and host-specific hardware assumptions — the actual open risk is hardware: a
migrated instance's required modules (hwenc/hwdec/gapps/arm-translation/etc, Phase 4/5) were built
against the *source* host's specific GPU/driver combination, which the *destination* host may not
share. Expected to work cleanly between two Android 15 nodes with similar modules; genuinely
unproven otherwise. Not started.

**Steps (sketch, to refine once Phase 12 ships):**
1. A "migrate" action on a peer-visible instance — moves (or copies) its `/data` volume from the
   source node to the destination node over the peer connection already established in Phase 12.
2. Re-validate required modules on the destination before/after the move (reuse Phase 4's
   module-contract checks and Doctor) instead of assuming parity — flag, don't silently proceed,
   when the destination's hardware-dependent modules differ from the source's.
3. Decide copy-vs-move semantics, and what happens to the instance's `ownerId`/role grants across
   the move (whether local roles on the destination need to exist before or after the data
   lands).

**Gate:** one real instance migrated end to end between two nodes both running Android 15 with
matching modules, with no silent data loss or corruption on the (expected, not edge-case) day a
module turns out to be incompatible.

## Outside the phases (on demand, they block nothing above)

- Other "large" projects to read that could add something (pending in `REQUIREMENTS.md` section 10) — they
  are evaluated and inserted in the corresponding phase when identified, they do not generate a phase of
  their own.
- ~~**Android does not see the container's real RAM limit (idea, 22/10/2026).**~~ **RESOLVED
  24/10/2026** by `backend/src/lib/meminfoFix.js` (this entry was never updated to say so at the
  time). `dumpsys meminfo` inside a redroid container used to report the HOST's total RAM (e.g.
  63GB, "status moderate"), not the Docker cgroup's actual `memoryMb` ceiling — confirmed with real
  numbers on a production `jg-dashboard` v1 instance (3030MB used of a 4096MB limit, 74%, after
  under an hour of uptime). meminfoFix overlays a container-local `/proc/meminfo` reflecting the real `memoryMb`
  (MemTotal fixed at create time, MemFree/MemAvailable/Cached refreshed on a tick from the real
  cgroup stats) via an Android init.rc trigger that reapplies it after Android's own boot-time
  procfs remount — see that file's own header comment for the full mechanism and its live
  verification on `aurora-host-test`.
  **Still true after the fix, confirmed again 14/11/2026 on CIFI (prod):** this only gives
  Android's low-memory killer a CORRECT ceiling to react to -- it does not, by itself, tell you
  how much RAM an instance genuinely needs. CIFI (the whole instance, not just the game) ran fine
  for hours capped at 2GB, then hit a real cgroup OOM kill under a different combination of active
  apps (gapps services + an active scrcpy session); raised to 3GB it is stable with real headroom
  (~75% used). The user's own read, worth keeping: of whatever an instance is "using", only a
  fraction is genuinely hot (read/written constantly); the rest is read rarely (e.g. only when the
  game goes to the background) -- but Android/Linux will always expand to fill whatever ceiling it
  is given with cache regardless (high RAM use inside Android is normal, not a leak),
  so "give it more and see if it still uses all of it" is not a usable sizing signal on its own.
  Raising `memoryMb` is no longer counter-intuitively harmful the way it was before this fix (that
  was specifically about Android never seeing the real ceiling) -- but sizing many simultaneous
  instances on one host (user's own estimate: aiming for 12+ instances on this host, currently
  capped around 6-7 by RAM, each using under 1 core) still needs a real way to tell "hot" working
  set from "cold, rarely touched" memory, or headroom runs out fast.
- **Let a capped instance swap into finite virtual memory instead of hitting the hard cgroup
  ceiling (idea, 14/11/2026).** Today `dockerRuntime.create()`/`updateResources()` always set
  `MemorySwap == Memory` (deliberately, see that file's own comment) -- a cap with *unlimited*
  swap behind it defeats the point of a cap, so the choice so far has only ever been "no extra
  swap" or "unlimited swap" (never offered). There is a real middle ground neither of those
  comments considered: a *finite* `MemorySwap` above `Memory` (e.g. `Memory=2GB,
  MemorySwap=4GB` -- Docker/the cgroup's `memory.swap.max` gives exactly "2GB physical + 2GB
  virtual"). The host has swap configured and available (confirmed 14/11/2026 on server01: 67GB
  total across `/swapfile2`, `/swap.img` and a zram device, only ~6GB in use) -- the mechanism is
  not blocked by anything at the host level, only unused by this project so far. Motivation: the
  CIFI OOM-kill right above, plus the open sizing problem in that same entry -- if most of an
  instance's memory ceiling is genuinely cold (read rarely, e.g. only when the game goes to the
  background), letting that part page out instead of demanding it all be real RAM could let more
  instances fit on one host (user's own target: 12+ instances, currently ~6-7). **Known trade-off,
  not free:** swapping a foreground/UI process's pages (unlike a background service dying cleanly
  to the OOM killer) tends to show up as jank/lag when paged back in, not a clean kill -- whether
  that is actually better than today's behavior needs testing per instance, not just turning it on
  everywhere. Needs, before it is a real feature: a new `swapMb`-style parameter threaded through
  `instanceParams.parseResources`/`dockerRuntime.create`/`updateResources` (same shape as
  `memoryMb`/`cpusetCpus` today), probably also a per-instance `MemorySwappiness` knob (0-100,
  how eagerly the kernel prefers swapping this cgroup's anonymous pages vs reclaiming cache) since
  the right value is unlikely to be the host's own default (60) for an Android guest. Explicitly
  not implemented yet -- recorded as a pending idea only, not scheduled.
- **Desktop-style GUI for scrcpy sessions, built into redroid-forge's own frontend (idea,
  14/11/2026).** Grew out of investigating a video decoder bug of the ScrcpyForAndroid app on a
  tablet: while reading
  `miuzarte/ScrcpyForAndroid`'s source to diagnose that bug, the user liked its UI a lot --
  a device list with saved host:port profiles, per-device settings (codec/bitrate/audio),
  and on-screen navigation buttons (back/home/recent apps) overlaid directly on the mirrored
  Android surface, so you never need the host's own keyboard shortcuts to navigate. Confirmed
  while reading the code: the UI toolkit that app uses (`miuix`, a submodule) is genuinely
  Compose Multiplatform (`jvm("desktop")` target present, not Android-only) -- but the app
  itself is a plain `kotlin("android")` module, and its actual engine (MediaCodec hardware
  decode, `EGL14`/Android `Surface` rendering, an NDK C++ bit for ADB pairing) is 100%
  Android-only with no desktop equivalent. Forking that app to "add a Debian target" would mean
  rewriting its whole engine -- which is already what the official desktop `scrcpy` binary does
  well (ffmpeg/SDL decode), and which this host already drives successfully by hand.
  **Decided approach, not this app's code:** a new, separate piece of redroid-forge's own
  frontend -- a GUI that looks and feels like that app (same kind of device list/profiles,
  per-instance settings, on-screen back/home/recent-apps overlay) but drives the real `scrcpy`
  CLI as a child process instead of decoding anything itself, the same way the user already
  launches it by hand today. Not implemented yet -- recorded as a pending idea only, not
  scheduled; revisit once the decoder-bug writeup above is resolved, since it is what surfaced
  this idea.
  **Distinct from, and compatible with, Phase 11 below (added 15/11/2026):** this is a LOCAL
  desktop GUI, for someone sitting at this host driving the real desktop `scrcpy` binary. Phase
  11 is a remote, browser-embedded viewer with its own protocol client, reachable from any
  device on the network, not this host's own desktop session. Building one does not replace the
  other, and nothing here blocks or is blocked by Phase 11.
- **Configurable ad blocker (idea, 04/10/2026).** At system level and per application. It fits as a Phase 5
  user module (manifest + script), not as part of the core. Design to be decided; options seen:
  - *Local VPN client* (NetGuard tested by hand, it needs no root): it allows per-app (uid) rules. Platform
    requirement: Android opens `/dev/tun`, not `/dev/net/tun`; the container must be created with
    `--device /dev/net/tun:/dev/tun` (or `mknod /dev/tun c 10 200`, which does not survive recreating the
    container). Without that node `Vpn.jniCreate` fails with "Cannot create interface" and the VPN is never
    established.
  - *Side effect to solve:* the VPN also captures `adbd` (uid 2000); with blocking active, TCP adb becomes
    unreachable. The module must allow `com.android.shell` by default.
  - *Alternative without a VPN:* private DNS / host network-level filtering (blocking by domain, without
    per-app granularity).
  - Per-app rules: decide whether they are stored in the module's manifest or per instance.
- ~~**More audio codecs (idea, 06/10/2026).**~~ **RESOLVED 09/11/2026.** The actual cause was not what
  the hypothesis below guessed (not a missing `media_codecs.xml` registration -- `c2.android.opus.encoder`
  was already declared, both the hypothesis and a much deeper 31/10 investigation that tried
  `MediaCodec.createEncoderByType` directly and even `strace`d `mediaswcodec` found the same
  `NAME_NOT_FOUND` either way). Found by diffing a full `getprop` dump between an instance where Opus
  worked and one where it didn't: the only relevant difference was `ro.boot.use_redroid_c2`, a read-only
  boot-time property. Isolated completely in a disposable container (official image, zero modules, default
  `gpuMode`, only this one boot flag passed) -- it triggers the official image's own
  `/vendor/bin/redroid.c2.sh`, which does nothing but `setprop debug.stagefright.ccodec 4` +
  `setprop debug.stagefright.c2inputsurface -1`. It used to be added only by `hwenc`/`hwdec`/`nvenc`
  (mistakenly assumed to be VA-API-specific); it is a plain software-codec switch with no such
  dependency, confirmed purely additive via a before/after `scrcpy --list-encoders` diff (same
  OMX-named aliases stay, plus the native `c2.android.*` names, HEVC, AV1, and Opus encode -- nothing
  removed or renamed). Made a default boot flag for every instance in v0.7.1 instead of staying
  module-gated.
  - <details><summary>Original idea (06/10/2026), kept for context</summary>
    Today audio over scrcpy only works with `--audio-codec=aac`; the default (opus) fails. scrcpy offers
    opus, aac, flac and raw, so the limit is in the encoders the Android image exposes, not in scrcpy. It
    is not for the first version.
    - *Prior check (~5 min, on the jgustavo46 instance):* scrcpy's log with opus and `dumpsys media.codec`,
      to confirm why it fails. Unverified hypothesis: the official image's `media_codecs.xml` does not
      register the `c2.android.opus.encoder` encoder (AOSP ships it as software), just as happened with
      the decoders.
    - *If that is it:* it is registered from the integration module when the instance is created (the same
      mechanism as `addCodecsToXml` for the decoders), without a custom image. With opus as the default
      (lower latency and bitrate than aac).
    - `raw` needs no encoder (more bandwidth; useful on a LAN and for diagnostics). `flac` is an AOSP
      software encoder: test whether it is registered.
    - No hardware acceleration: the CPU cost of audio is negligible.
    </details>
- **Zero-copy decode and 4K at 60 fps (decided 06/10/2026: after the first complete functional version, like
  the audio codecs).** Today the frame goes from the GPU to RAM and is copied into gralloc; at 1080p that is
  more than enough (>200 fps, ~3x less CPU than software), but 4K has a ceiling of ~55 fps because of the
  copy of 12 MB per frame. Design thought out: the inverse of the encoder. Android reserves the output
  buffer (gralloc, a dma-buf of the same GPU) and passes its fd to the daemon through `SCM_RIGHTS`; the
  daemon imports it as a VA surface and performs a VPP step on the GPU (copy, conversion to NV12 and scaling
  to the instance's screen); it synchronizes with `vaSyncSurface` or a fence. The current shared memory
  stays as a fallback with the same first-frame self-check. Advantages: no GPU→RAM download or copy into
  gralloc (almost zero CPU per frame), 4K and 10-bit become realistic, scaling on the GPU, the compositor
  consumes the buffer without uploading it again. Risks: redroid's gralloc is fragile (P010 restarts
  Android; NV12 has to be tried carefully), Intel tiling modifiers that gralloc does not report, and it is
  driver-specific (AMD, Intel, NVIDIA). **First step, a ~1-day spike:** see whether gralloc allocates NV12
  without breaking anything and whether the daemon can import that fd and write into it, before committing
  to the design.
- **"Is this build genuine?" check (idea, 23/10/2026).** Apache-2.0 means anyone can fork this and add
  something the project itself never will (e.g. a Play Integrity spoofing module, once Magisk is already a
  supported module) -- expected if the project ever gets popular, and not something a license can prevent.
  The goal is NOT to block forks (impossible, and not the point: whoever forks already knows they forked) --
  it is to give a good-faith user an easy, voluntary way to confirm whether the specific build they are
  running came from this repo unmodified. **Self-reporting inside redroid-forge proves nothing on its own**
  (a modified fork can just hardcode "yes I'm official"): the real anchor has to be something a fork cannot
  forge. GitHub's native build provenance attestations (Sigstore/OIDC, already free, no private key to
  manage) are the right primitive -- CI produces a signed statement tying an exact image digest to an exact
  commit, repo and workflow; a fork's own CI run would attest to ITS OWN repo identity, which is publicly,
  cryptographically distinguishable from `fogelmanjg/redroid-forge`. A small Plenum-hosted page/endpoint
  (receives an image digest, looks up its public attestation) would be a convenience layer on top of that
  public verification, not the trust root itself -- nice for a fleet-wide dashboard and for a casual user who
  does not want to run `gh attestation verify` by hand. Entirely opt-in by design, same ceiling as any
  "verified" badge: it only helps whoever chooses to check.
- **`aurora-store` module: implemented and live-verified, 24/10/2026** (see `backend/src/modules/aurora-store/`,
  `CHANGELOG.md`). What is below is the design/validation history that led to it; the module itself matches
  everything "Validated by hand" found, except device-spoofing for catalog visibility, which is Aurora's own
  in-app setting, not something the module automates. Module categories (`categoria`) and the
  `conflictsWith`/`relatedModules` fields are still NOT implemented -- only `aurora-store` itself is.
- **Module categories + an `aurora-store` module (idea, 23/10/2026).** With ~8 modules already
  (`redroid-gralloc-fix`, `hwenc`, `hwdec`, `gapps`, `arm-translation`, `cifi`, `wifi-interno`/
  `wifi-interno-virtwifi`) the flat checkbox list in the "new instance" form is getting crowded. Two
  separate additions, not one:
  - A `categoria` field in the manifest (`codec`, `compat`, `network`, `store`, `utility`), purely for
    grouping the catalog/form UI -- no behavior tied to it.
  - `aurora-store`: an open-source (GPLv3) client for Google Play's real backend -- unlike `gapps`/
    `arm-translation` it CAN be redistributed by this project (no "you provide the files" dance), and
    unlike every other module so far it needs no `/system` write before boot (install it after first
    boot like any user app, no `moduleRunner` stage-4 involvement). Found while chasing a real
    "may not have purchased this app" error on a test PvZ2 install (manual `adb push` of the APK/OBB
    has no Play purchase record attached to it; downloading through Aurora with a real logged-in
    account does, since it is the same backend Play itself uses). Caveat: depends on a community-run,
    reverse-engineered Play API (token dispenser services) that Google can break at any time -- much
    less solid than the hash-pinned official SDK images `gapps`/`arm-translation` use, so this would
    ship as a convenience option, not with the same guarantee level as the rest.
  - **`gapps` and `aurora-store` are not alternatives, they are complementary** -- Aurora only
    downloads the APK legitimately, it does not provide Play Services at runtime, so apps that need
    those still need `gapps` too. This is the actual reason the "category" idea needs a second,
    separate field: `conflictsWith` (hard exclusion, enforced by `moduleGate.js` -- the first real use
    would be formalizing what `wifi-interno-virtwifi`'s own manifest already says in prose today, "do
    not enable both wifi modules on the same instance", never actually checked in code) vs
    `relatedModules` (soft, informational only -- what `gapps` and `aurora-store` need between them).
    Neither field exists yet; design only, nothing implemented.
  - **Flagged as worth doing soon (24/10/2026), now that `aurora-store` exists.** This was a hypothetical
    pairing when first designed; now it is a real one (both modules shipped, both can be requested on the
    same instance, right now with zero cross-module information shown to the user). Natural next candidate
    for whichever of `conflictsWith`/`relatedModules` gets built first: it would surface, on the `aurora-store`
    checkbox/contract, that it is complementary to (not a substitute for) `gapps` -- the actual gap today is
    that nothing tells a user requesting `aurora-store` alone that apps needing Play Services still need
    `gapps` too, it is only written in the manifest's `descripcion` prose.
  - **Validated by hand, 23/10/2026.** Two more real findings from testing Aurora manually on a
    throwaway instance (host GPU, 2 vCPU, 4 GB RAM, `arm-translation` only, no `gapps`/wifi): (1) Aurora
    4.8.4 crashes on its own app-list screens with `IllegalArgumentException: Key "..." was already
    used` (a Jetpack Compose `LazyColumn` duplicate-key bug introduced by that version's UI rewrite,
    confirmed against the official changelog -- 4.8.3, the last pre-Compose release, does not have it);
    (2) a *second*, unrelated crash the first time Aurora's own WebView-based screen (login) opened --
    same native `SIGSEGV` in the sandboxed WebView renderer that `gapps` already works around by writing
    `/data/local/tmp/webview-command-line` (`--no-sandbox --single-process
    --disable-features=WebViewSandboxedRenderer`); applying the exact same fix by hand resolved it.
    **Any real `aurora-store` module needs both: pin 4.8.3 (or whatever the next pre-crash release
    turns out to be) and write the webview-command-line fix itself, independent of `gapps`.**
    Separately: Aurora talks to the same Play catalog backend as the Play Store app, with the same
    device identity, so by itself it does NOT fix an app missing from the catalog on an uncertified
    device (confirmed: PvZ2 was missing from Aurora's listing too, same as Play Store). Aurora's own
    **device-spoofing setting** (present itself as a different device model) does fix catalog
    visibility -- tested, PvZ2 appeared and downloaded normally after spoofing to a different device
    profile. Worth exposing as a documented option of the module, not left for the user to find.
