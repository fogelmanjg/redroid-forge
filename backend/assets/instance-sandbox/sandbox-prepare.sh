#!/bin/sh
# redroid-forge (#70, GHSA-qv26/c486 structural fix) -- prepares an UNPRIVILEGED instance's mount
# namespace from OUTSIDE, run by the privileged helper via `nsenter -m -p -C` into the container's
# namespaces BEFORE Android's init starts. This is everything the old setup.sh did under the weak
# `-setup` AppArmor profile; moving it here lets the instance run ENTIRELY under the STRICT profile
# (which denies `mount -t proc`, `remount /proc`, sysrq, kcore, core_pattern) with NO weak window. So
# it no longer matters what PID1 the forge chooses (qv26) or what it binds over the launcher (c486):
# a compromised forge's code runs under the strict profile and cannot reach the host.
#
# Runs as root in the HOST's AppArmor context (nsenter does not change the profile), so it CAN do the
# proc/tmpfs/overlay mounts the strict profile forbids the instance. Idempotent is not required: it
# runs exactly once per instance start, before init. Uses the container's own static busybox so the
# toolset matches setup.sh's and is identical across host distros (Ubuntu here, Debian on the auditor).
X=/.redroid-forge/busybox
RF=/.redroid-forge
set -e

# cgroups: the instance's own subtree (cgroupns private). The enforced ceiling is on a parent slice
# above this namespace root, so rw here is safe (the instance can only loosen its own scope). The
# explicit `-t cgroup2 cgroup` form is required: busybox's path-only remount cannot resolve a cgroup2
# mount (its device field is "cgroup", not a path), unlike util-linux. Host is cgroup v2.
$X mount -t cgroup2 -o remount,rw cgroup /sys/fs/cgroup

# Big module payloads via overlay: <payload>/<part> overlaid, highest priority, onto /<part>.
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

# debugfs: never the host's. redroid's gpu_config.sh only reads dri/<minor>/name; a copy is enough.
$X mount -t tmpfs -o mode=755 fakedebug /sys/kernel/debug
for n in /sys/class/drm/renderD*; do
  [ -e "$n" ] || continue
  m=${n##*renderD}; drv=$($X basename "$($X readlink "$n/device/driver")")
  $X mkdir -p /sys/kernel/debug/dri/$m
  echo "$drv dev=$($X basename "$($X readlink "$n/device")")" > /sys/kernel/debug/dri/$m/name
done

# /proc: Android's own mount (hidepid). Done from here because the instance (strict profile) cannot.
$X mount -t proc -o nosuid,nodev,noexec,hidepid=invisible,gid=3009 proc /proc

# meminfo fix: bind the forge-generated fake /proc/meminfo (bound onto /vendor at create) over /proc.
[ -f /vendor/.redroid-forge-meminfo ] && $X mount -o bind /vendor/.redroid-forge-meminfo /proc/meminfo

# cpuFix: bind the strict profile forbids the instance (onto /sys/devices/**).
if [ -f /vendor/etc/redroid-forge-cpus ]; then
  for f in online possible present; do
    $X mount -o bind /vendor/etc/redroid-forge-cpus /sys/devices/system/cpu/$f
  done
fi

# PSI / lmkd (#129): NO per-instance cgroup bind. lmkd registers its PSI trigger on the host-global
# /proc/pressure/memory -- a kernel procfs file (present via the /proc mount above), NOT a cgroup
# control file -- so the write never hits cgroup2 `nsdelegate`. The old "bind the instance's own
# cgroup memory.pressure over /proc/pressure/memory" made lmkd write a cgroup control file; on a host
# whose cgroup2 carries `nsdelegate` (Debian 13 / systemd default; Ubuntu/6.8 does not) a process
# cannot write the control files of its own cgroup-namespace root, and redroid's /init unshares a
# cgroupns that lands lmkd AT that root -> EPERM -> lmkd crash-loops -> system_server never comes up
# -> SurfaceFlinger composes black. Writing the host-global PSI instead has no such boundary, so lmkd
# boots stable on every host. Per-instance memory safety does NOT depend on in-container lmkd:
# containment is the cgroup memory.max cap on the parent slice (host-enforced; the kernel OOM-killer
# is scoped to this instance's cgroup), and graceful per-instance degradation is the helper's
# host-side memory watchdog (which the forge drives via `am kill` on the most-expendable bg app).

# /proc/sys outside net.*: copies on tmpfs. Android writes these; the host's are never reached. This
# is also what HIDES the host's core_pattern/sysrq from the instance (the strict profile also denies
# writing them, so this is defense in depth now).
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

# Signal the in-container waiter (wait-init.sh) that preparation is complete. /dev is a container
# tmpfs the instance can read but not usefully forge (the strict profile + the waiter only read it).
$X touch /dev/.rf-prepared
