# How-to — common tasks, step by step

**Languages:** English | [Español](HOWTO.es.md)

Short, task-oriented recipes for things people asked "how do I do this?" about. Same spirit as
`TROUBLESHOOTING.md`: this grows from real questions, not a speculative checklist written in one
sitting — open an issue if the task you're after isn't here yet.

## Open an instance in scrcpy on your computer

The **📲** button on a running instance opens it in the real [scrcpy](https://github.com/Genymobile/scrcpy)
desktop app on the computer you are browsing from — native window, your own scrcpy settings. A web
page cannot start programs by itself, so this needs the small **local launcher** installed once on
that computer; it handles the `scrcpy-redroid://` links the button uses. Linux only for now.

1. **Install scrcpy and adb** on your computer (Debian/Ubuntu:
   `sudo apt install scrcpy adb desktop-file-utils xdg-utils`). `desktop-file-utils` matters: without
   it some browsers do not see the handler even though it is registered.
2. **Install the launcher**, as your normal user (no root). redroid-forge serves its own copy; the
   **Settings → Local scrcpy** dialog shows these lines with your forge's address filled in:

   ```
   mkdir -p ~/redroid-forge-launcher && cd ~/redroid-forge-launcher
   curl -fsSLO http://<your-forge>/launcher/linux/scrcpy-redroid-launcher \
        -O http://<your-forge>/launcher/linux/install.sh -O http://<your-forge>/launcher/linux/config.example
   bash install.sh
   ```

   (The same files are in the repository under `launcher/linux/`.)
3. In redroid-forge, go to **Settings → Local scrcpy**, press **▶ Test local scrcpy** and then **Test**. The first
   time, the browser asks whether to open the link with "redroid-forge scrcpy launcher": accept, and
   tick "always" if it offers it. The test is real, not a guess: the forge opens a temporary fake ADB
   device on its host, the launcher connects to it with your adb and answers, and only then is the
   feature turned on.
4. It is now **on in this browser** (the button reads "Local scrcpy ● on") and every running
   instance shows **📲**. The setting lives in the browser: test once per browser/computer. Press the
   same button in Settings → Local scrcpy again to turn it off, or to test again after changing
   something.

**Your own scrcpy flags** go in `~/.config/redroid-forge-launcher/config` (created by the installer):
e.g. `SCRCPY_ARGS=(--hwdec=disabled)` to force software decode, or `ALLOWED_HOSTS=(...)` to only accept
links to your forges. The launcher never takes free scrcpy/adb options from a link: a link says which
`host:port` to open and, at most, the instance's scrcpy profile below, as a few fixed options it checks
one by one.

**A scrcpy profile per instance** (launcher version 4 or later): in the instance's ⚙ menu, **scrcpy
profile** sets the size, video codec, bitrate, fps and audio 📲 opens it with. **Open right away** uses
it as it is; **Show this first** opens it prefilled so you can change it for that time (for example a
lower bitrate on a slow network) and, if you want, save it. Your config's `SCRCPY_ARGS` still apply and
win. An older launcher opens scrcpy without the profile, and the page says so: install it again with the
same three commands above, and run the test again (the page only knows the launcher's version from
the test). The launcher dialog also says when the launcher tested in that browser is older than the one
the forge ships, and from version 5 the launcher itself warns when a link needs a newer launcher.

**If the test fails:**

- Nothing happened at all (no notification): the launcher is not installed, or the browser was not
  allowed to open it. Check `xdg-mime query default x-scheme-handler/scrcpy-redroid` prints
  `scrcpy-redroid-launcher.desktop`, and that the browser did not remember a "never open" answer.
- A notification says adb could not reach the host: the computer has no network path to the forge
  host on the test port (default TCP **15599**, `REDROID_FORGE_LAUNCHER_TEST_PORT`). The forge opens
  that port (and, when it has iptables access, a temporary firewall rule for it) only while a test
  runs, and closes both right after. A VPN, a router or a firewall between you and the host can still
  block it — and then it would block the instances' ADB ports too.
- **Two forges on one host:** the test port is published to the host, so a second forge on the same
  machine needs its own `REDROID_FORGE_LAUNCHER_TEST_PORT` — one of its per-forge settings, like its
  id, ADB range, helper ranges and VA-API directory. Both default to **15599**, so without a distinct
  value the second forge's container fails to start with Docker's "port is already allocated".
- The launcher writes everything it does to `~/.cache/redroid-forge-launcher/launcher.log`.

Uninstall: `bash install.sh --uninstall` (and turn the feature off in the browser — it cannot tell by
itself).

## Update, rebuild or recreate redroid-forge

**Settings → This redroid-forge** (admin only) does it without touching the host. A one-shot helper
container, started from the forge's own image with the checkout and the Docker socket, does the work
while the forge restarts; instances keep running.

- **Update to vX.Y.Z** appears after **Look for a new release** finds one, and only when the checkout
  sits on a release tag (how a production install is kept). A checkout that follows a branch is never
  taken off it: update that one with git.
- **Rebuild** builds the same checkout again (for example after changing `REDROID_HWENC_VERSION` and
  `REDROID_HWENC_COMMIT` in `.env`). **Recreate** restarts the container from the same image, in seconds.
- Local changes to tracked files are kept aside and put back on top of the new release; if they
  conflict with it, nothing changes. A failed build leaves the running forge untouched. If the new
  forge does not answer within two minutes, it goes back to the previous release and image by itself.
- The result and its log stay under **Settings → This redroid-forge** (and in
  `backend/data/self-update/`).

**From the command line**, for when the forge itself does not answer (in the checkout's folder):

```
docker compose up -d --force-recreate      # recreate
docker compose up -d --build               # rebuild
git fetch --tags && git stash && git checkout vX.Y.Z && git stash pop && docker compose up -d --build   # update
```

## Control an instance from the expanded viewer (full-screen)

The **expanded viewer** (⛶) gives full control of the instance from the browser:

- **Mouse:** the left button touches and drags, as a finger; the **wheel** scrolls; the **right
  button** is Back and the **middle button** Home (as in scrcpy).
- **Keyboard:** click the picture once so the viewer has the focus, then type. Every key goes through,
  Enter, Backspace, arrows, Tab and F-keys included, with Shift, Ctrl and Alt (games read the keys as
  key presses). **Ctrl+V** pastes your computer's clipboard on the device. **Esc** closes the viewer.
- **Touch devices** (tablet, phone): several fingers at once, for pinch, rotate and multi-finger
  gestures. **⌨** opens the device's own on-screen keyboard to type text.

It needs a browser with WebCodecs: Chrome, Edge, Safari or desktop Firefox. **Firefox for Android**
cannot show the video (the viewer says so); on that device use scrcpy instead.

## Pin an instance to specific CPU cores (and read the core picker correctly)

Open the instance's **Resources** panel. The CPU-core grid lays out one column per *physical*
core and one row per *thread* — on a host with SMT/Hyper-Threading (e.g. an AMD 5700G), logical
core `N` and `N + (total cores / 2)` are two threads of the **same** physical core and share part
of its circuitry (on this host's convention, core `0` pairs with `8`, `7` with `15`, and so on).
The grid places them in the same column, one above the other, specifically so that's visible at a
glance instead of something you have to work out by counting.

Practical upshot: pinning an instance to, say, cores `0` and `8` does **not** give it two
independent cores worth of headroom — it gives it both threads of one physical core, which share
capacity. If you want two instances to genuinely not compete for the same silicon, pick cores from
different columns in the grid, not just different numbers.

## Give an instance some swap

By default an instance has no swap: when it reaches its RAM limit, Android closes apps. In the
instance's **Resources** panel, **Swap** lets it use a bounded amount of the host's swap beyond
that limit (0 = none). It needs a RAM limit, and it is applied live, up or down.

- It is the **host's** swap, shared by everything on the host, not a separate zram per instance. If
  the host has none, the instance gets none (Doctor warns about it).
- It keeps Android from closing apps when it is a little short. It does not make anything faster:
  whatever lands in swap is slower to come back, so a game may stutter. Better for instances that
  keep apps in the background than for one you play on.
- Android sees it (`SwapTotal` / `SwapFree` in its `/proc/meminfo`).

## See what crashed or was closed in an instance

**Events** (next to Instances) lists the crashes and unexpected closures of every instance: an app that
failed, one that stopped responding, one Android closed to free memory or killed, and Android restarting
inside the instance. They are read from Android's own records every two minutes, so nothing is lost when
the instance keeps running, and kept for 30 days. **Events** in an instance's menu opens the page
filtered to it.

- **It was** says what the app was to you at that moment: *on screen* is the one you were using, *cached*
  is Android trimming something you were not using (normal, and usually not worth worrying about).
- Filters: instance, kind, part of the app's name, period, only apps you installed, and only apps that
  were on screen or in use. The last two together answer "did my game close on me?".
- **saved text** downloads what Android recorded for a crash or an ANR; an Android restart offers the
  logs the forge kept.

Closures done on purpose (by you, by **Apps in memory**, or by an instance dedicated to one app) are
not listed.

## See which apps are using an instance's memory

When Android runs short of memory it closes apps to make room, sometimes the one you are using, while
a browser or a game you left a while ago stays loaded. **Apps in memory**, in a running instance's menu,
shows what is loaded and lets you act on it:

- **Each app's real memory** (shared pages split among the apps that share them) and its **state**: on
  screen, in use (music, the keyboard), background work, or only cached. Hover over an app for its
  processes. It is read from the host, without asking Android for a memory report: that report alone
  can push an instance near its limit over it.
- **Close** an app you installed that is not on screen. It frees its memory until you open it again.
- **Background**: untick it and Android stops that app shortly after it leaves the screen, and it does
  not start on its own.
- **Cached apps Android keeps**: a phone keeps about 32; redroid ships 1024, so in practice every app
  opened since the start stays loaded. A lower number (16 or 24) closes cached apps earlier, before
  the one you are using is at risk. New instances start at 16; Doctor offers 16 for older ones.
- **Instance dedicated to** one app, for an instance that runs a single game: while it is on screen,
  what is left cached is closed every minute (an ad often opens the Play Store, a browser or the Google
  app, and they stay loaded afterwards), and Android keeps at most 4 cached apps. The game itself and
  anything in use are never touched.

System apps (the launcher, the keyboard, Play services) are shown but left alone: closing or
restricting them breaks the instance instead of freeing memory. The background choices and the cached
limit are kept across restarts.
