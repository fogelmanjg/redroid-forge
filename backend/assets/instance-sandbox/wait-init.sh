#!/.redroid-forge/busybox sh
# redroid-forge (#70, GHSA-qv26/c486 structural fix) -- PID1 of an UNPRIVILEGED instance. Runs ENTIRELY
# under the STRICT AppArmor profile (redroid-forge-instance); there is NO weak `-setup` window any
# more. It does NO mounts: the privileged helper prepares the mount namespace from outside (via
# sandbox-prepare.sh, nsenter'd in before this is unblocked). This PID1 only waits for the helper's
# done-signal, then execs Android's init with the boot args. Because the strict profile is in force
# from the very first instruction, it no longer matters that the forge chooses this PID1 (qv26) or
# what it binds over the launcher path (c486): the code here cannot mount proc, remount /proc/sys, or
# write core_pattern/sysrq, so it cannot reach the host.
X=/.redroid-forge/busybox
i=0
while [ ! -e /dev/.rf-prepared ]; do
  $X sleep 0.1; i=$((i + 1))
  if [ $i -ge 600 ]; then
    echo "redroid-forge: sandbox not prepared after 60s -- the helper did not run sandbox-prepare" >&2
    exit 1
  fi
done
exec /init "$@"
