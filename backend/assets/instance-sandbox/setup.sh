#!/.redroid-forge/busybox sh
# redroid-forge (#70) -- start-up of an UNPRIVILEGED instance, before Android's init.
# Runs under the AppArmor profile redroid-forge-instance-setup and execs Android's init under the
# strict profile redroid-forge-instance. Bind-mounted read-only into the container by the forge at
# /.redroid-forge/setup.sh, with a static busybox at /.redroid-forge/busybox as the entrypoint.
# See docs/design/70-unprivileged-instances.md. Everything global to the host is faked on tmpfs
# here so Android writes copies, never the host.
X=/.redroid-forge/busybox
RF=/.redroid-forge
set -e

# cgroups: the instance's own subtree (cgroupns private). The enforced ceiling lives on a parent
# slice the forge set up, above this namespace root, so making this rw is safe (the instance can
# only loosen its own scope, never the slice) -- see the design doc, "Limits".
$X mount -o remount,rw /sys/fs/cgroup

# Big module payloads via overlay (#70 L2, replaces `docker cp` into the throwaway container
# layer): <payload>/<part> is overlaid, highest priority, onto /<part>. Today only /system is
# produced (arm-translation + gapps -- gapps lands in /system/{product,system_ext}); the loop
# stays general. The payload is a read-only LOWER (wins over the original, bind-mounted aside
# because a dir cannot be its own lowerdir); the upper is an empty writable tmpfs so whatever the
# boot writes under /<part> still works, as on the plain rootfs (a read-only overlay does NOT
# boot -- zygote's socket never comes up).
PL=$RF/payload
if [ -d "$PL" ]; then
  $X mkdir -p $RF/ovl; $X mount -t tmpfs -o mode=755 rf-ovl $RF/ovl
  for part in system system_ext product; do
    [ -d "$PL/$part" ] || continue
    low="$RF/low-$part"; up="$RF/ovl/$part-up"; wk="$RF/ovl/$part-wk"
    $X mkdir -p "$low" "$up" "$wk"
    $X mount --bind "/$part" "$low"
    $X mount -t overlay "rf-$part" -o "lowerdir=$PL/$part:$low,upperdir=$up,workdir=$wk" "/$part"
  done
fi

# loop queue settings apexd writes (Android 15): copies, the real sysfs stays read-only
$X mount -t tmpfs -o mode=755 fakeblk /sys/devices/virtual/block
i=0; while [ $i -lt 1024 ]; do
  d=/sys/devices/virtual/block/loop$i/queue; $X mkdir -p $d
  echo 128 > $d/read_ahead_kb; echo "[none] mq-deadline" > $d/scheduler; echo 128 > $d/nr_requests
  i=$((i+1))
done
$X mkdir -p /dev/block
i=0; while [ $i -lt 1024 ]; do
  $X mknod /dev/block/loop$i b 7 $i 2>/dev/null || true; $X mknod /dev/loop$i b 7 $i 2>/dev/null || true
  i=$((i+1))
done

# debugfs: never the host's. redroid's gpu_config.sh only reads dri/<minor>/name to pick the
# render node and its Vulkan driver; a copy of that one file is enough.
$X mount -t tmpfs -o mode=755 fakedebug /sys/kernel/debug
for n in /sys/class/drm/renderD*; do
  m=${n##*renderD}; drv=$($X basename "$($X readlink "$n/device/driver")")
  $X mkdir -p /sys/kernel/debug/dri/$m
  echo "$drv dev=$($X basename "$($X readlink "$n/device")")" > /sys/kernel/debug/dri/$m/name
done

# /proc: Android's own mount (hidepid), done here because the strict profile forbids it
$X mount -t proc -o nosuid,nodev,noexec,hidepid=invisible,gid=3009 proc /proc

# meminfo fix (meminfoFix.js): the fake /proc/meminfo bind can no longer be done by Android's init
# (the strict profile denies `mount -> /proc/**`); do it here, under the setup profile, before
# Android starts. The forge still generates/refreshes the file on the host and binds it onto
# /vendor/.redroid-forge-meminfo at create -- only the final bind moves here.
[ -f /vendor/.redroid-forge-meminfo ] && $X mount -o bind /vendor/.redroid-forge-meminfo /proc/meminfo

# cpuFix (cpuFix.js) + psiFix (psiFix.js): same story as meminfo. The strict profile denies Android's
# init the binds these need (onto /sys/devices/** and `mount -> /proc/**`), so they are done here,
# under the setup profile, before Android starts -- NOT as the Android .rc the privileged path uses.
#  - CPU count: Android reads /sys/devices/system/cpu/{online,possible,present}, which leak the
#    HOST's cpu list; the forge copies this instance's real list to /vendor before start, bind it
#    over the three. No file (unpinned instance) -> nothing to do, the host list is already correct.
if [ -f /vendor/etc/redroid-forge-cpus ]; then
  for f in online possible present; do
    $X mount -o bind /vendor/etc/redroid-forge-cpus /sys/devices/system/cpu/$f
  done
fi
#  - Memory PRESSURE: lmkd reads /proc/pressure/memory, which is the whole HOST's; bind the
#    instance's OWN cgroup v2 memory.pressure over it (the cgroupns-private root is this instance's
#    cgroup). Unconditional -- every instance needs it, and there is no per-instance file.
[ -f /sys/fs/cgroup/memory.pressure ] && $X mount -o bind /sys/fs/cgroup/memory.pressure /proc/pressure/memory

# /proc/sys outside net.*: copies on tmpfs. Android writes these; the host's are never reached.
$X mkdir -p $RF-sys
for d in abi crypto debug dev fs kernel user vm; do
  [ -d /proc/sys/$d ] || continue
  $X mkdir -p $RF-sys/$d
  (cd /proc/sys/$d && $X find . -type f 2>/dev/null) | while read -r f; do
    $X mkdir -p "$RF-sys/$d/$($X dirname "$f")"
    $X cat "/proc/sys/$d/$f" > "$RF-sys/$d/$f" 2>/dev/null || : > "$RF-sys/$d/$f"
  done
done
for d in abi crypto debug dev fs kernel user vm; do
  [ -d $RF-sys/$d ] || continue
  $X mount -t tmpfs -o mode=755 fakesys-$d /proc/sys/$d
  $X cp -a $RF-sys/$d/. /proc/sys/$d/
done
$X rm -rf $RF-sys

# Enter the strict profile for Android's init, then exec it with the boot args.
echo "exec redroid-forge-instance" > /proc/self/attr/apparmor/exec 2>/dev/null \
  || echo "exec redroid-forge-instance" > /proc/self/attr/exec
exec /init "$@"
