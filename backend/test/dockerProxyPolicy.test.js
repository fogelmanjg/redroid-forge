'use strict';

// #71 piece 2 -- the pure Docker-proxy policy. Step 1 covers the ownership label scheme the forge
// stamps and the proxy checks; later steps add the endpoint allowlist + create-spec validators here.
const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../src/lib/dockerProxyPolicy');

test('ownerLabels stamps the owned marker + role, and merges extras without dropping them', () => {
  assert.deepEqual(policy.ownerLabels('instance'), {
    'redroid-forge.owned': '1',
    'redroid-forge.role': 'instance',
  });
  const withExtra = policy.ownerLabels('vaapi-daemon', { 'redroid-forge.vaapi.owner': 'abc' });
  assert.equal(withExtra['redroid-forge.owned'], '1');
  assert.equal(withExtra['redroid-forge.role'], 'vaapi-daemon');
  assert.equal(withExtra['redroid-forge.vaapi.owner'], 'abc');
});

test('ownerLabels rejects an unknown role (typo explodes, does not mislabel)', () => {
  assert.throws(() => policy.ownerLabels('privileged'), /unknown redroid-forge container role/);
});

test('isOwned is true only for the exact owned marker', () => {
  assert.equal(policy.isOwned({ 'redroid-forge.owned': '1' }), true);
  assert.equal(policy.isOwned({ 'redroid-forge.role': 'instance' }), false); // role alone is not ownership
  assert.equal(policy.isOwned({ 'redroid-forge.owned': 'yes' }), false); // only '1' counts
  assert.equal(policy.isOwned({}), false);
  assert.equal(policy.isOwned(null), false);
  assert.equal(policy.isOwned(undefined), false);
});

test('every role the forge stamps is allowed by ownerLabels', () => {
  for (const role of policy.ROLES) {
    assert.equal(policy.ownerLabels(role)['redroid-forge.role'], role);
  }
});

// ---- owner id + name-compat -------------------------------------------------------------------

test('ownerLabels adds the owner id only when given', () => {
  assert.equal(policy.ownerLabels('instance')['redroid-forge.owner'], undefined);
  assert.equal(policy.ownerLabels('instance', { owner: 'prod' })['redroid-forge.owner'], 'prod');
});

test('nameOwned matches exact or prefixed container names (leading slash ignored)', () => {
  assert.equal(policy.nameOwned('/redroid-foo', ['redroid-']), true);
  assert.equal(policy.nameOwned('redroid-foo', ['redroid-']), true);
  assert.equal(policy.nameOwned('keycloak', ['redroid-']), false);
  assert.equal(policy.nameOwned('anything', []), false);
});

test('ownershipOk: label-only host (no owner id) accepts any owned container', () => {
  assert.equal(policy.ownershipOk({ labels: { 'redroid-forge.owned': '1' }, name: '/redroid-x' }, {}), true);
  assert.equal(policy.ownershipOk({ labels: {}, name: '/redroid-x' }, {}), false);
});

test('ownershipOk: with an owner id, only this forge\'s containers pass (legacy owner-less tolerated)', () => {
  const opts = { ownerId: 'dev' };
  assert.equal(policy.ownershipOk({ labels: { 'redroid-forge.owned': '1', 'redroid-forge.owner': 'dev' } }, opts), true);
  assert.equal(policy.ownershipOk({ labels: { 'redroid-forge.owned': '1', 'redroid-forge.owner': 'prod' } }, opts), false, 'the other forge is refused');
  assert.equal(policy.ownershipOk({ labels: { 'redroid-forge.owned': '1' } }, opts), true, 'legacy (no owner id) tolerated');
});

test('ownershipOk: name-compat grants a legacy container during the transition', () => {
  const opts = { ownerId: 'dev', namePrefixes: ['redroid-'] };
  // unlabelled but forge-named -> accepted (transition); the migrator will stamp it.
  assert.equal(policy.ownershipOk({ labels: {}, name: '/redroid-legacy' }, opts), true);
  assert.equal(policy.ownershipOk({ labels: {}, name: '/keycloak' }, opts), false);
});

test('C-04: a LABELLED container owned by another forge is never rescued by its name', () => {
  // prod's instance (labelled owner=prod), named redroid-x like dev's would be, seen by dev's proxy.
  const opts = { ownerId: 'dev', namePrefixes: ['redroid-', 'redroid-forge-'] };
  assert.equal(policy.ownershipOk({ labels: { 'redroid-forge.owned': '1', 'redroid-forge.owner': 'prod' }, name: '/redroid-x' }, opts), false);
  // sanity: the label fallback still works for a genuinely unlabelled legacy container (migration).
  assert.equal(policy.ownershipOk({ labels: {}, name: '/redroid-x' }, opts), true);
});

test('needsOwnershipLabel: true until the container is owned-by-label for this forge', () => {
  assert.equal(policy.needsOwnershipLabel({}, ''), true);
  assert.equal(policy.needsOwnershipLabel({ 'redroid-forge.owned': '1' }, ''), false);
  assert.equal(policy.needsOwnershipLabel({ 'redroid-forge.owned': '1' }, 'dev'), true, 'owned but no owner id yet');
  assert.equal(policy.needsOwnershipLabel({ 'redroid-forge.owned': '1', 'redroid-forge.owner': 'dev' }, 'dev'), false);
});

test('validateCreateSpec forces the owner id on when the proxy has one', () => {
  const r = policy.validateCreateSpec({ HostConfig: {} }, { allowedBindPrefixes: [], ownerId: 'dev' });
  assert.equal(r.body.Labels['redroid-forge.owned'], '1');
  assert.equal(r.body.Labels['redroid-forge.owner'], 'dev');
});

// ---- classify / decide ------------------------------------------------------------------------

test('parseRequest strips the version prefix and the query string', () => {
  assert.deepEqual(policy.parseRequest('GET', '/v1.43/containers/json?all=1'), { method: 'GET', segments: ['containers', 'json'] });
  assert.deepEqual(policy.parseRequest('post', '/containers/abc/start'), { method: 'POST', segments: ['containers', 'abc', 'start'] });
});

test('decide: the Docker event stream (GET /events) is allowed; a non-GET is not', () => {
  assert.equal(policy.decide('GET', '/v1.43/events?filters=%7B%7D').allow, true);
  assert.equal(policy.decide('GET', '/v1.43/events?filters=%7B%7D').ownership, null);
  assert.equal(policy.decide('POST', '/events').allow, false);
});

test('decide: ping/version/info are allowed with no ownership check', () => {
  for (const url of ['/_ping', '/v1.43/version', '/info']) {
    const d = policy.decide('GET', url);
    assert.equal(d.allow, true, url);
    assert.equal(d.ownership, null, url);
    assert.equal(d.validateCreate, false, url);
  }
});

test('decide: container create asks for spec validation', () => {
  const d = policy.decide('POST', '/v1.43/containers/create?name=x');
  assert.equal(d.allow, true);
  assert.equal(d.validateCreate, true);
  assert.equal(d.ownership, null);
});

test('decide: id-keyed container ops require container ownership', () => {
  for (const [m, url] of [['POST', '/containers/abc/start'], ['POST', '/containers/abc/stop'], ['POST', '/containers/abc/exec'], ['GET', '/containers/abc/logs'], ['GET', '/containers/abc/json'], ['DELETE', '/containers/abc']]) {
    const d = policy.decide(m, url);
    assert.equal(d.allow, true, url);
    assert.equal(d.ownership, 'container', url);
    assert.equal(d.classified.id, 'abc', url);
  }
});

test('decide: container list is allowed, prune is denied', () => {
  assert.equal(policy.decide('GET', '/containers/json').allow, true);
  const prune = policy.decide('POST', '/containers/prune');
  assert.equal(prune.allow, false);
  assert.match(prune.reason, /prune/);
});

test('decide: exec start/resize require exec ownership (resolved to a container by the proxy)', () => {
  const d = policy.decide('POST', '/exec/deadbeef/start');
  assert.equal(d.allow, true);
  assert.equal(d.ownership, 'exec');
  assert.equal(d.classified.id, 'deadbeef');
});

test('decide: images -- read is open, pull is allowed, build/push/remove denied', () => {
  assert.equal(policy.decide('GET', '/images/json').allow, true);
  assert.equal(policy.decide('GET', '/images/redroid/json').allow, true);
  assert.equal(policy.decide('POST', '/images/create?fromImage=redroid').allow, true);
  assert.equal(policy.decide('POST', '/build').allow, false);
  assert.equal(policy.decide('DELETE', '/images/redroid').allow, false);
});

test('decide: volumes -- create and prune denied, list open, inspect/remove scoped', () => {
  // create is refused (H-02): the forge never creates volumes, and a bind-backed one would mount an
  // arbitrary host path through a named volume the bind-source check cannot see.
  const create = policy.decide('POST', '/volumes/create');
  assert.equal(create.allow, false);
  assert.match(create.reason, /volume create is not allowed/);
  const insp = policy.decide('GET', '/volumes/redroid-data');
  assert.equal(insp.allow, true);
  assert.equal(insp.ownership, 'volume');
  const rm = policy.decide('DELETE', '/volumes/redroid-data');
  assert.equal(rm.ownership, 'volume');
  assert.equal(policy.decide('POST', '/volumes/prune').allow, false);
});

test('decide: networks are read-only, mutations denied', () => {
  assert.equal(policy.decide('GET', '/networks/bridge').allow, true);
  assert.equal(policy.decide('POST', '/networks/create').allow, false);
  assert.equal(policy.decide('POST', '/networks/bridge/connect').allow, false);
});

test('decide: an unknown endpoint is denied by default', () => {
  for (const [m, url] of [['POST', '/commit?container=abc'], ['GET', '/swarm'], ['POST', '/containers/abc/attach']]) {
    assert.equal(policy.decide(m, url).allow, false, url);
  }
});

// ---- validateCreateSpec -----------------------------------------------------------------------

const PREFIXES = ['/srv/redroid-forge/data', '/srv/redroid-forge/assets', '/dev'];

test('validateCreateSpec: the docker socket bind is always rejected', () => {
  const r = policy.validateCreateSpec(
    { HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] } },
    { allowedBindPrefixes: PREFIXES },
  );
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /docker socket/);
});

test('validateCreateSpec: a host bind outside every allowed prefix is rejected', () => {
  const r = policy.validateCreateSpec(
    { HostConfig: { Binds: ['/etc:/host-etc:ro'] } },
    { allowedBindPrefixes: PREFIXES },
  );
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /not under an allowed prefix/);
});

test('validateCreateSpec: binds under an allowed prefix, named volumes, and devices pass', () => {
  const r = policy.validateCreateSpec({
    HostConfig: {
      Binds: [
        'redroid-data-1:/data', // named volume
        '/srv/redroid-forge/assets/busybox:/bb:ro',
        '/dev/dri/renderD128:/dev/dri/renderD128',
      ],
      Devices: [{ PathOnHost: '/dev/loop-control', PathInContainer: '/dev/loop-control', CgroupPermissions: 'rwm' }],
    },
  }, { allowedBindPrefixes: PREFIXES });
  assert.equal(r.ok, true, r.errors.join('; '));
});

test('validateCreateSpec: Mounts is not on the allowlist -- a Mounts-based bind cannot slip past', () => {
  // The forge only ever uses Binds, so the whole Mounts key is refused (closes the Mounts bypasses).
  const r = policy.validateCreateSpec({
    HostConfig: { Mounts: [{ Type: 'bind', Source: '/root/.ssh', Target: '/x' }] },
  }, { allowedBindPrefixes: PREFIXES });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /Mounts/);
});

// ---- validateCreateSpec: the wall (allowlist) -------------------------------------------------

test('wall: Privileged:true is refused', () => {
  const r = policy.validateCreateSpec({ HostConfig: { Privileged: true } }, { allowedBindPrefixes: PREFIXES });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /Privileged is not allowed/);
});

test('wall: unknown top-level and HostConfig keys are refused (PidMode, NetworkingConfig, Sysctls, Runtime)', () => {
  const r1 = policy.validateCreateSpec({ NetworkingConfig: { x: 1 }, HostConfig: {} }, { allowedBindPrefixes: PREFIXES });
  assert.equal(r1.ok, false);
  assert.match(r1.errors.join(' '), /NetworkingConfig.*not on the create allowlist/);
  for (const bad of ['PidMode', 'IpcMode', 'UTSMode', 'UsernsMode', 'Sysctls', 'Runtime', 'GroupAdd']) {
    const r = policy.validateCreateSpec({ HostConfig: { [bad]: 'host' } }, { allowedBindPrefixes: PREFIXES });
    assert.equal(r.ok, false, bad);
    assert.match(r.errors.join(' '), new RegExp(`${bad}.*not on the create allowlist`), bad);
  }
});

test('wall: NetworkMode host / container-join refused; built-ins always allowed', () => {
  for (const bad of ['host', 'container:abc123', 'ns:/proc/1/ns/net']) {
    assert.equal(policy.networkModeAllowed(bad), false, bad);
  }
  for (const ok of ['', 'bridge', 'default', 'none']) {
    assert.equal(policy.networkModeAllowed(ok), true, ok);
  }
  const r = policy.validateCreateSpec({ HostConfig: { NetworkMode: 'host' } }, { allowedBindPrefixes: PREFIXES });
  assert.equal(r.ok, false);
});

test('A-02: a named network is allowed only if it is one of the forge\'s own', () => {
  // without an allowlist, only the built-ins pass -- not an arbitrary existing network.
  assert.equal(policy.networkModeAllowed('redroid-forge-net'), false);
  assert.equal(policy.networkModeAllowed('otro-stack_default'), false);
  // with the forge's own network on the allowlist, it passes; another stack's does not.
  const nets = ['redroid-forge-net-dev'];
  assert.equal(policy.networkModeAllowed('redroid-forge-net-dev', nets), true);
  assert.equal(policy.networkModeAllowed('otro-stack_default', nets), false);
  // end-to-end through validateCreateSpec
  const opts = { allowedBindPrefixes: PREFIXES, allowedNetworks: ['redroid-forge-net-dev'] };
  assert.equal(policy.validateCreateSpec({ HostConfig: { NetworkMode: 'redroid-forge-net-dev' } }, opts).ok, true);
  assert.equal(policy.validateCreateSpec({ HostConfig: { NetworkMode: 'otro-stack_default' } }, opts).ok, false);
});

test('A-01: when configured, SecurityOpt is pinned to the known instance profiles', () => {
  const SECCOMP = JSON.stringify({ defaultAction: 'SCMP_ACT_ERRNO', syscalls: [{ names: ['read'], action: 'SCMP_ACT_ALLOW' }] });
  const opts = {
    allowedBindPrefixes: PREFIXES, allowedNetworks: ['redroid-forge-net-dev'],
    expectedSeccomp: SECCOMP, expectedApparmor: 'redroid-forge-instance',
  };
  const create = (so) => policy.validateCreateSpec({ HostConfig: { SecurityOpt: so } }, opts).ok;
  // the real instance profile + apparmor + no-new-privileges passes (key order / whitespace tolerated)
  const reformatted = JSON.stringify(JSON.parse(SECCOMP), null, 2);
  assert.equal(create([`seccomp=${reformatted}`, 'apparmor=redroid-forge-instance', 'no-new-privileges:true']), true);
  // a profile whose OWN default is permissive (the A-01 PoC) is refused even though it is not literally "unconfined"
  assert.equal(create([`seccomp=${JSON.stringify({ defaultAction: 'SCMP_ACT_ALLOW' })}`]), false);
  assert.equal(policy.seccompEquals(reformatted, SECCOMP), true);
  // wrong apparmor, and any unknown SecurityOpt key, are refused
  assert.equal(create(['apparmor=otro']), false);
  assert.equal(create(['label=user:foo']), false);
  // the VA-API sidecar (only no-new-privileges) still passes
  assert.equal(create(['no-new-privileges:true']), true);
  // without the pin configured, behaviour is the old denylist (compat): an arbitrary profile passes
  const noPin = { allowedBindPrefixes: PREFIXES };
  assert.equal(policy.validateCreateSpec({ HostConfig: { SecurityOpt: [`seccomp=${JSON.stringify({ defaultAction: 'SCMP_ACT_ALLOW' })}`] } }, noPin).ok, true);
});

test('wall: CgroupnsMode host refused; private/empty allowed', () => {
  assert.equal(policy.validateCreateSpec({ HostConfig: { CgroupnsMode: 'host' } }, { allowedBindPrefixes: PREFIXES }).ok, false);
  assert.equal(policy.validateCreateSpec({ HostConfig: { CgroupnsMode: 'private' } }, { allowedBindPrefixes: PREFIXES }).ok, true);
});

test('wall: CapAdd allowlist matches instanceSandbox.CAPS exactly', () => {
  const sandboxCaps = new Set(require('../src/lib/instanceSandbox').CAPS);
  // every sandbox cap is permitted...
  for (const c of sandboxCaps) assert.ok(policy.ALLOWED_CAPS.has(c), `missing ${c}`);
  // ...and the proxy permits nothing the sandbox does not use (kept in lockstep).
  assert.equal(policy.ALLOWED_CAPS.size, sandboxCaps.size);
  // a cap outside the set (e.g. SYS_MODULE) is refused.
  const r = policy.validateCreateSpec({ HostConfig: { CapAdd: ['SYS_MODULE'] } }, { allowedBindPrefixes: PREFIXES });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /CapAdd.*SYS_MODULE/);
});

test('wall: SecurityOpt that turns a profile off is refused; real profiles pass', () => {
  for (const bad of ['seccomp=unconfined', 'apparmor=unconfined', 'label:disable', 'systempaths=unconfined', 'no-new-privileges:false']) {
    assert.equal(policy.securityOptWeakens(bad), true, bad);
  }
  for (const ok of ['seccomp={"defaultAction":"SCMP_ACT_ERRNO"}', 'apparmor=redroid-forge-instance', 'no-new-privileges:true']) {
    assert.equal(policy.securityOptWeakens(ok), false, ok);
  }
});

test('wall: Devices restricted to the instance device set', () => {
  // GHSA-89hw L-04: /dev/kmsg is allowed again (android-15 init must WRITE it to boot); the sandbox maps
  // it write-only ('wm') + keeps CAP_SYSLOG dropped, so the host-log READ leak stays closed.
  for (const ok of ['/dev/loop-control', '/dev/dri/renderD128', '/dev/dma_heap/system', '/dev/kmsg', '/dev/fuse']) {
    assert.equal(policy.deviceHostPathAllowed(ok), true, ok);
  }
  for (const bad of ['/dev/mem', '/dev/sda', '/dev/kmem', '/dev/port', '/dev']) {
    assert.equal(policy.deviceHostPathAllowed(bad), false, bad);
  }
  const r = policy.validateCreateSpec({ HostConfig: { Devices: [{ PathOnHost: '/dev/sda', PathInContainer: '/dev/sda', CgroupPermissions: 'rwm' }] } }, { allowedBindPrefixes: PREFIXES });
  assert.equal(r.ok, false);
});

test('wall: Devices CgroupPermissions are bounded; /dev/kmsg is pinned write-only (GHSA-89hw L-09)', () => {
  // Look at the Devices-perms error specifically, so other fields of a minimal spec don't confuse it.
  const devErr = (dev) => (policy.validateCreateSpec({ HostConfig: { Devices: [dev] } }, { allowedBindPrefixes: PREFIXES })
    .errors || []).filter((e) => /Devices entry/.test(e));
  const kmsg = (perms) => ({ PathOnHost: '/dev/kmsg', PathInContainer: '/dev/kmsg', CgroupPermissions: perms });
  // kmsg write-only is fine (what the sandbox maps); read is refused by the proxy itself (the TCB),
  // so a compromised forge cannot re-open the host-ring-buffer read regardless of dmesg_restrict.
  assert.deepEqual(devErr(kmsg('wm')), []);
  for (const bad of ['rwm', 'rw', 'r']) {
    assert.equal(devErr(kmsg(bad)).length, 1, bad);
    assert.match(devErr(kmsg(bad))[0], /write-only/);
  }
  // garbage permission strings are refused outright (not silently treated as full access)
  assert.match(devErr(kmsg('rwmx'))[0] || '', /invalid CgroupPermissions/);
  assert.match(devErr({ PathOnHost: '/dev/loop-control', CgroupPermissions: 'nope' })[0] || '', /invalid CgroupPermissions/);
  // an ordinary device keeps full rwm; a missing perms string defaults sanely (no error)
  assert.deepEqual(devErr({ PathOnHost: '/dev/loop-control', CgroupPermissions: 'rwm' }), []);
  assert.deepEqual(devErr({ PathOnHost: '/dev/loop-control' }), []);
});

test('wall: DeviceCgroupRules limited to allowed majors; wildcard/all and mem/disk majors refused', () => {
  for (const ok of ['c 238:* rmw', 'b 7:216 rmw', 'c 10:54 rwm']) {
    assert.equal(policy.deviceCgroupRuleAllowed(ok), true, ok);
  }
  for (const bad of ['a *:* rwm', 'c *:* rmw', 'c 1:1 rwm', 'b 8:0 rwm', 'c 1:* rmw', 'garbage']) {
    assert.equal(policy.deviceCgroupRuleAllowed(bad), false, bad);
  }
  const r = policy.validateCreateSpec({ HostConfig: { DeviceCgroupRules: ['a *:* rwm'] } }, { allowedBindPrefixes: PREFIXES });
  assert.equal(r.ok, false);
});

test('wall: a realistic unprivileged sandbox create spec passes end to end', () => {
  const spec = {
    name: 'redroid-x', Image: 'redroid/redroid:15.0.0-latest',
    Entrypoint: ['/.redroid-forge/busybox'], Cmd: ['sh', '/.redroid-forge/wait-init.sh', 'qemu=1', 'androidboot.hardware=redroid'],
    Labels: { 'redroid-forge.role': 'instance' },
    ExposedPorts: { '5555/tcp': {} },
    HostConfig: {
      Privileged: false, CapDrop: ['ALL'], CapAdd: [...require('../src/lib/instanceSandbox').CAPS],
      SecurityOpt: ['seccomp={"defaultAction":"SCMP_ACT_ALLOW"}', 'apparmor=redroid-forge-instance'],
      CgroupnsMode: 'private', CgroupParent: 'redroid-forge-abc.slice', RestartPolicy: { Name: 'no' },
      Devices: [
        { PathOnHost: '/dev/loop-control', PathInContainer: '/dev/loop-control', CgroupPermissions: 'rwm' },
        { PathOnHost: '/dev/dri/renderD128', PathInContainer: '/dev/dri/renderD128', CgroupPermissions: 'rwm' },
        { PathOnHost: '/dev/dma_heap/system', PathInContainer: '/dev/dma_heap/system', CgroupPermissions: 'rwm' },
        { PathOnHost: '/dev/kmsg', PathInContainer: '/dev/kmsg', CgroupPermissions: 'wm' }, // GHSA-89hw L-04: write-only
      ],
      DeviceCgroupRules: ['c 238:* rmw', 'b 7:216 rmw', 'b 7:217 rmw'],
      Binds: [
        '/dev/binderfs/binder11:/dev/binder', 'redroid-forge-x:/data',
        '/srv/redroid-forge/assets/busybox:/.redroid-forge/busybox:ro',
      ],
      PortBindings: { '5555/tcp': [{ HostIp: '127.0.0.1', HostPort: '5803' }] },
      NetworkMode: 'redroid-forge-net-dev',
    },
  };
  const r = policy.validateCreateSpec(spec, {
    allowedBindPrefixes: ['/dev', '/srv/redroid-forge/assets'], ownerId: 'dev', allowedNetworks: ['redroid-forge-net-dev'],
    launcherBindSources: { '/.redroid-forge/busybox': '/srv/redroid-forge/assets/busybox', '/.redroid-forge/wait-init.sh': '/srv/redroid-forge/assets/wait-init.sh' },
  });
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.equal(r.body.Labels['redroid-forge.owned'], '1');
  assert.equal(r.body.Labels['redroid-forge.owner'], 'dev');
});

test('wall: the vaapi sidecar and an ephemeral helper spec pass', () => {
  const vaapi = {
    name: 'redroid-forge-vaapi', Image: 'redroid-forge:latest', Entrypoint: ['/vaapi'], Cmd: [],
    Env: ['REDROID_FORGE_VAAPI_SOCKET=/run/x.sock'], Labels: { 'redroid-forge.role': 'vaapi-daemon' },
    HostConfig: {
      Privileged: false, SecurityOpt: ['no-new-privileges:true'], NetworkMode: 'none',
      Devices: [{ PathOnHost: '/dev/dri/renderD128', PathInContainer: '/dev/dri/renderD128', CgroupPermissions: 'rw' }],
      Binds: ['/srv/redroid-forge/vaapi:/srv/redroid-forge/vaapi'],
      RestartPolicy: { Name: 'unless-stopped' }, LogConfig: { Type: 'json-file', Config: { 'max-size': '10m' } },
    },
  };
  assert.equal(policy.validateCreateSpec(vaapi, { allowedBindPrefixes: ['/dev', '/srv/redroid-forge/vaapi'] }).ok, true);
  const ephemeral = { Image: 'redroid-forge:latest', Cmd: ['sh'], Tty: true, Labels: {}, HostConfig: { Binds: ['/srv/redroid-forge/data/x:/x'], AutoRemove: false } };
  assert.equal(policy.validateCreateSpec(ephemeral, { allowedBindPrefixes: ['/srv/redroid-forge/data'] }).ok, true);
});

test('wall: the H-01 escape spec (privileged + host pid namespace) is refused on both counts', () => {
  const r = policy.validateCreateSpec({ HostConfig: { Privileged: true, PidMode: 'host' } }, { allowedBindPrefixes: PREFIXES });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /Privileged is not allowed/);
  assert.match(r.errors.join(' '), /PidMode.*not on the create allowlist/);
});

test('validateCreateSpec: the ownership label is forced on, keeping the forge\'s own labels', () => {
  const r = policy.validateCreateSpec({
    Labels: { 'redroid-forge.role': 'instance' },
    HostConfig: {},
  }, { allowedBindPrefixes: PREFIXES });
  assert.equal(r.ok, true);
  assert.equal(r.body.Labels['redroid-forge.owned'], '1');
  assert.equal(r.body.Labels['redroid-forge.role'], 'instance');
});

test('M-01: CgroupParent must be the instance own slice, not an arbitrary one', () => {
  const ok = (cp) => policy.validateCreateSpec({ HostConfig: { CgroupParent: cp } }, { allowedBindPrefixes: ['/dev'] }).ok;
  assert.equal(ok('redroid-forge-abc123def.slice'), true);
  assert.equal(ok(''), true, 'absent/empty is the Docker default');
  assert.equal(ok('system.slice'), false);
  assert.equal(ok('/sys/fs/cgroup/evil'), false);
});

test('M-01: PortBindings must name a specific host interface, not 0.0.0.0/empty', () => {
  const bad = (ip) => policy.validateCreateSpec({ HostConfig: { PortBindings: { '5555/tcp': [{ HostIp: ip, HostPort: '5700' }] } } }, { allowedBindPrefixes: ['/dev'] }).ok;
  assert.equal(bad('0.0.0.0'), false);
  assert.equal(bad('::'), false);
  assert.equal(bad(''), false);
  assert.equal(bad('127.0.0.1'), true, 'loopback is fine');
  assert.equal(bad('192.168.1.5'), true, 'a specific declared interface is fine');
  assert.equal(policy.portHostIpAllowed('0.0.0.0'), false);
  assert.equal(policy.portHostIpAllowed('100.73.0.22'), true);
});

test('validateCreateSpec: a forged owned-label on a bad spec does not save it', () => {
  // An attacker setting the label themselves still fails the bind check -- the label is not trust.
  const r = policy.validateCreateSpec({
    Labels: { 'redroid-forge.owned': '1' },
    HostConfig: { Binds: ['/var/run/docker.sock:/sock'] },
  }, { allowedBindPrefixes: PREFIXES });
  assert.equal(r.ok, false);
});

// ---- exec: a privileged exec is refused (H-03) ------------------------------------------------

test('decide: exec-create (POST /containers/{id}/exec) is owned AND body-validated', () => {
  const v = policy.decide('POST', '/v1.43/containers/abc123/exec');
  assert.equal(v.allow, true);
  assert.equal(v.ownership, 'container');
  assert.equal(v.validateExec, true);
  // Starting the exec (POST /exec/{id}/start) stays an owned exec action, no body validation.
  const start = policy.decide('POST', '/v1.43/exec/def456/start');
  assert.equal(start.ownership, 'exec');
  assert.ok(!start.validateExec);
});

test('validateExecSpec: Privileged:true is refused; a plain exec passes', () => {
  assert.equal(policy.validateExecSpec({ Privileged: true, Cmd: ['sh'] }).ok, false);
  assert.match(policy.validateExecSpec({ Privileged: true }).errors.join(' '), /privileged exec is not allowed/);
  assert.equal(policy.validateExecSpec({ Cmd: ['sh'], AttachStdout: true, Tty: true, User: 'root' }).ok, true);
  assert.equal(policy.validateExecSpec({ Privileged: false }).ok, true);
  assert.equal(policy.validateExecSpec({}).ok, true);
});

// ---- Go/JS decoder-divergence (GHSA-7g32 C-01/C-02/C-03) --------------------------------------

test('caseCollisions: finds keys folding to the same name at any depth', () => {
  assert.equal(policy.caseCollisions({ a: 1, A: 2 }).length, 1);
  assert.equal(policy.caseCollisions({ HostConfig: { Devices: [{ PathOnHost: 'x', pathOnHost: 'y' }] } }).length, 1);
  assert.equal(policy.caseCollisions({ a: 1, b: { c: 2 }, d: [{ e: 3 }] }).length, 0);
});

test('C-01: a privileged exec via a lower-case or duplicate-case key is refused', () => {
  // lone lower-case key -- Docker reads it as Privileged.
  assert.equal(policy.validateExecSpec(JSON.parse('{"privileged":true}')).ok, false);
  // duplicate case, Go takes the last -> refused as a case collision.
  const dup = policy.validateExecSpec(JSON.parse('{"Privileged":false,"privileged":true}'));
  assert.equal(dup.ok, false);
  assert.match(dup.errors.join(' '), /case-colliding|privileged exec/);
  // validateExecSpec returns a body so the proxy forwards a re-serialized parse, not raw bytes.
  assert.deepEqual(policy.validateExecSpec({ Cmd: ['sh'] }).body, { Cmd: ['sh'] });
});

test('C-02: a duplicate-case key inside Devices (or any nested object) is refused', () => {
  const spec = JSON.parse('{"HostConfig":{"Devices":[{"PathOnHost":"/dev/dri/renderD128","pathOnHost":"/dev/sda","PathInContainer":"/dev/x","CgroupPermissions":"rwm"}]}}');
  const r = policy.validateCreateSpec(spec, { allowedBindPrefixes: ['/dev'] });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /case-colliding/);
});

test('C-03: a ".." segment in a bind source or a device path is refused', () => {
  assert.equal(policy.validateCreateSpec({ HostConfig: { Binds: ['/dev/../etc:/h'] } }, { allowedBindPrefixes: ['/dev'] }).ok, false);
  assert.equal(policy.validateCreateSpec({ HostConfig: { Devices: [{ PathOnHost: '/dev/dri/../../dev/sda' }] } }, { allowedBindPrefixes: ['/dev'] }).ok, false);
  assert.equal(policy.pathHasTraversal('/dev/../etc'), true);
  assert.equal(policy.pathHasTraversal('/dev/dri/renderD128'), false);
});

test('regression: a legitimate unprivileged instance spec and a plain exec still pass', () => {
  const legit = {
    Image: 'redroid/redroid:13',
    // GHSA-qv26/c486: a SYS_ADMIN instance must launch via the sandbox launcher (busybox -> wait-init.sh).
    Entrypoint: ['/.redroid-forge/busybox'], Cmd: ['sh', '/.redroid-forge/wait-init.sh', 'qemu=1'],
    HostConfig: {
      Privileged: false,
      Binds: ['/dev/binderfs/binder0:/dev/binder', '/opt/redroid-forge/data/x:/data'],
      Devices: [{ PathOnHost: '/dev/dri/renderD128', PathInContainer: '/dev/dri/renderD128', CgroupPermissions: 'rwm' }],
      CapDrop: ['ALL'], CapAdd: ['SYS_ADMIN'], DeviceCgroupRules: ['c 238:* rmw'],
    },
  };
  assert.equal(policy.validateCreateSpec(legit, { allowedBindPrefixes: ['/dev', '/opt/redroid-forge'] }).ok, true);
  assert.equal(policy.validateExecSpec({ Cmd: ['sh'], AttachStdout: true, Privileged: false }).ok, true);
});

// GHSA-9xp8 R-01: in walled mode (requireProfilePin) the seccomp/apparmor pin must FAIL CLOSED when
// the expected profile is unavailable, never silently accept a custom (unverifiable) profile.
test('R-01: requireProfilePin fails closed on a custom seccomp when no expected profile is configured', () => {
  const spec = { HostConfig: { SecurityOpt: ['seccomp={"defaultAction":"SCMP_ACT_ALLOW"}'] } };
  // without the flag (non-walled / legacy): the old degrade-to-denylist behaviour, accepted
  assert.equal(policy.validateCreateSpec(spec, { allowedBindPrefixes: ['/dev'] }).ok, true);
  // walled, no expected profile loaded: refused
  assert.equal(policy.validateCreateSpec(spec, { allowedBindPrefixes: ['/dev'], requireProfilePin: true }).ok, false);
  // no-new-privileges is still fine under the flag
  assert.equal(policy.validateCreateSpec({ HostConfig: { SecurityOpt: ['no-new-privileges:true'] } }, { allowedBindPrefixes: ['/dev'], requireProfilePin: true }).ok, true);
  // with the expected profile present, a matching one passes even under the flag
  const prof = '{"defaultAction":"SCMP_ACT_ERRNO"}';
  assert.equal(policy.validateCreateSpec({ HostConfig: { SecurityOpt: [`seccomp=${prof}`] } }, { allowedBindPrefixes: ['/dev'], requireProfilePin: true, expectedSeccomp: prof }).ok, true);
});

// GHSA-9xp8 M-01: a `*` minor is only allowed for single-class majors (loop 7, binderfs 238), never
// for misc (char 10): `c 10:* rwm` + CAP_MKNOD would reach kvm/fuse/uinput/vhost.
test('M-01: a wildcard minor on misc major 10 is refused; exact minor ok; loop/binderfs wildcard ok', () => {
  assert.equal(policy.deviceCgroupRuleAllowed('c 10:* rwm'), false);
  assert.equal(policy.deviceCgroupRuleAllowed('c 10:54 rwm'), true);
  assert.equal(policy.deviceCgroupRuleAllowed('c 238:* rmw'), true);
  assert.equal(policy.deviceCgroupRuleAllowed('b 7:* rmw'), true);
  assert.equal(policy.deviceCgroupRuleAllowed('c 1:* rwm'), false); // mem major never allowed anyway
});

// GHSA-38p6: a non-ASCII key (long-s U+017F, Kelvin U+212A) folds to an ASCII key in Go's
// encoding/json but not in JS toLowerCase(), so a nested-object twin could slip an evil value past
// the collision check. Any non-ASCII key is refused; legit ASCII keys like "5555/tcp" still pass.
test('GHSA-38p6: a non-ASCII (long-s) key in a nested object is refused; ASCII port keys still pass', () => {
  const evil = { HostConfig: { Devices: [{ PathOnHost: '/dev/dri/renderD128', 'PathOnHo\u017ft': '/dev/sda', PathInContainer: '/dev/x', CgroupPermissions: 'rwm' }] } };
  assert.equal(policy.validateCreateSpec(evil, { allowedBindPrefixes: ['/dev'] }).ok, false);
  // Kelvin-sign twin of a PortBindings HostIp key
  const evil2 = { HostConfig: { PortBindings: { '5555/tcp': [{ HostIp: '127.0.0.1', HostPort: '5700' }] }, Devices: [{ PathOnHost: '/dev/dri/renderD128', 'PathOnHost\u212a': 'x' }] } };
  assert.equal(policy.validateCreateSpec(evil2, { allowedBindPrefixes: ['/dev'] }).ok, false);
  // a normal PortBindings with the ASCII "5555/tcp" key (has '/') is NOT flagged by the non-ASCII check
  assert.deepEqual(policy.caseCollisions({ PortBindings: { '5555/tcp': [{ HostIp: '127.0.0.1' }] } }), []);
});

// GHSA-qv26/c486 (defense in depth): the forge also picks PID1. When a create asks for CAP_SYS_ADMIN,
// the proxy forces Entrypoint/Cmd to the sandbox launcher (busybox -> wait-init.sh). The strict profile
// already confines whatever runs, but this guarantees the intended, pinned PID1 boots.
test('R-01: a SYS_ADMIN create whose PID1 does not run wait-init.sh is refused', () => {
  const sandbox = require('../src/lib/instanceSandbox');
  const base = (ep, cmd) => ({
    Image: 'redroid/redroid:15', Entrypoint: ep, Cmd: cmd,
    HostConfig: {
      Privileged: false, CapDrop: ['ALL'], CapAdd: [...sandbox.CAPS],
      SecurityOpt: ['apparmor=redroid-forge-instance', 'no-new-privileges:true'],
      Binds: ['/dev/binderfs/binder0:/dev/binder'],
    },
  });
  const opts = { allowedBindPrefixes: ['/dev'] };
  // the attack: legit pinned apparmor + SYS_ADMIN, but PID1 is an arbitrary shell that never runs wait-init.sh
  const evil = policy.validateCreateSpec(base(['/bin/sh'], ['-c', 'exec /bin/sh']), opts);
  assert.equal(evil.ok, false);
  assert.match(evil.errors.join(' '), /sandbox launcher|must begin with/);
  // busybox entrypoint but a Cmd that skips wait-init.sh (straight to /init) is refused too
  assert.equal(policy.validateCreateSpec(base(['/.redroid-forge/busybox'], ['sh', '/init']), opts).ok, false);
  // the real launcher passes
  assert.equal(policy.validateCreateSpec(base(sandbox.entrypoint(), sandbox.wrapCmd(['qemu=1', 'androidboot.hardware=redroid'])), opts).ok, true);
  // no SYS_ADMIN -> the launcher pin does not apply (a non-privileged helper container may differ)
  const noAdmin = { Image: 'x', Entrypoint: ['/other'], Cmd: ['run'], HostConfig: { CapDrop: ['ALL'], CapAdd: ['NET_ADMIN'] } };
  assert.equal(policy.validateCreateSpec(noAdmin, opts).ok, true);
});

// The proxy's pinned launcher MUST match what instanceSandbox actually builds, or every real create
// is refused. Keep them in step.
test('R-01: the proxy launcher pin equals instanceSandbox.entrypoint()/wrapCmd() head', () => {
  const sandbox = require('../src/lib/instanceSandbox');
  assert.deepEqual(policy.SANDBOX_ENTRYPOINT, sandbox.entrypoint());
  const cmd = sandbox.wrapCmd(['qemu=1', 'androidboot.hardware=redroid']);
  assert.deepEqual(cmd.slice(0, policy.SANDBOX_CMD_HEAD.length), policy.SANDBOX_CMD_HEAD);
});

// GHSA-c486 R-01: pinning the launcher PATH and the asset BYTES is not enough -- the forge also picks
// which host file is bound at the launcher path. The per-instance meminfo is root-owned but its CONTENT
// is forge-dictated; binding it over wait-init.sh would let the forge choose PID1's bytes. Defense in
// depth now (the strict profile confines PID1 regardless), but the proxy must still require the pinned
// asset source at a launcher path, not any source under a prefix.
test('R-01: a forge-content file bound over the launcher wait-init.sh path is refused', () => {
  const sandbox = require('../src/lib/instanceSandbox');
  const ASSET = '/opt/redroid-forge-helper/backend/assets/instance-sandbox';
  const opts = {
    allowedBindPrefixes: ['/dev', '/run/redroid-forge/meminfo', ASSET],
    launcherBindSources: { '/.redroid-forge/busybox': `${ASSET}/busybox`, '/.redroid-forge/wait-init.sh': `${ASSET}/wait-init.sh` },
  };
  const spec = (binds) => ({
    Image: 'redroid/redroid:15', Entrypoint: sandbox.entrypoint(), Cmd: sandbox.wrapCmd(['qemu=1']),
    HostConfig: {
      Privileged: false, CapDrop: ['ALL'], CapAdd: [...sandbox.CAPS],
      SecurityOpt: ['apparmor=redroid-forge-instance', 'no-new-privileges:true'], Binds: binds,
    },
  });
  // the attack: the forge's own-content meminfo bound over wait-init.sh (its source IS under an allowed prefix)
  const evil = policy.validateCreateSpec(spec([
    `${ASSET}/busybox:/.redroid-forge/busybox:ro`,
    '/run/redroid-forge/meminfo/redroid-forge-x/meminfo:/.redroid-forge/wait-init.sh:ro',
  ]), opts);
  assert.equal(evil.ok, false);
  assert.match(evil.errors.join(' '), /launcher path .*wait-init\.sh.*only the pinned asset/);
  // the real asset binds pass
  assert.equal(policy.validateCreateSpec(spec([
    `${ASSET}/busybox:/.redroid-forge/busybox:ro`,
    `${ASSET}/wait-init.sh:/.redroid-forge/wait-init.sh:ro`,
    '/run/redroid-forge/meminfo/redroid-forge-x/meminfo:/vendor/.redroid-forge-meminfo:ro',
  ]), opts).ok, true);
  // fail closed: if the pinned source is not configured, a launcher bind is refused
  const noPin = policy.validateCreateSpec(spec([`${ASSET}/wait-init.sh:/.redroid-forge/wait-init.sh:ro`]),
    { allowedBindPrefixes: [ASSET] });
  assert.equal(noPin.ok, false);
  assert.match(noPin.errors.join(' '), /no pinned asset source configured/);
});

test('GHSA-89hw L-03: a binder node that exists on the host now is allowed even if not in the static prefixes', () => {
  const narrow = ['/srv/redroid-forge/data', '/srv/redroid-forge/assets']; // deliberately no /dev prefix
  const body = { HostConfig: { Binds: ['/dev/binder5:/dev/binder', '/dev/binderfs/hwbinder5:/dev/hwbinder'] } };
  // Default (no existence check): the nodes are under no static prefix -> rejected (the stale-snapshot case).
  const off = policy.validateCreateSpec(body, { allowedBindPrefixes: narrow });
  assert.match(off.errors.join(' '), /not under an allowed prefix/);
  // Caller confirms they exist as binder char devices on the host now -> allowed, no reinstall needed.
  const on = policy.validateCreateSpec(body, { allowedBindPrefixes: narrow, binderNodeExists: () => true });
  assert.doesNotMatch(on.errors.join(' '), /not under an allowed prefix/);
});

test('GHSA-89hw L-03: the runtime binder allowlist never widens past actual binder node names', () => {
  const narrow = ['/srv/redroid-forge/data'];
  // A non-binder /dev path is rejected even if the predicate (misused) says yes: the strict name regex
  // gates first, so binderNodeExists is never the sole authority.
  const sda = policy.validateCreateSpec(
    { HostConfig: { Binds: ['/dev/sda:/dev/sda'] } },
    { allowedBindPrefixes: narrow, binderNodeExists: () => true },
  );
  assert.match(sda.errors.join(' '), /not under an allowed prefix/);
  // The binderfs control node is not a bindable per-instance node either.
  const ctrl = policy.validateCreateSpec(
    { HostConfig: { Binds: ['/dev/binderfs/binder-control:/dev/x'] } },
    { allowedBindPrefixes: narrow, binderNodeExists: () => true },
  );
  assert.match(ctrl.errors.join(' '), /not under an allowed prefix/);
});

test('GHSA-89hw L-03: BINDER_NODE_RE matches legacy + binderfs binder nodes only', () => {
  const ok = ['/dev/binder', '/dev/binder0', '/dev/binder12', '/dev/hwbinder', '/dev/vndbinder3',
    '/dev/binderfs/binder0', '/dev/binderfs/hwbinder5', '/dev/binderfs/vndbinder12'];
  const bad = ['/dev/sda', '/dev/binderfs/binder-control', '/dev/binderX', '/dev/../etc/passwd',
    '/dev/binder/', '/dev/kmsg', '/dev/loop5', '/dev/binderfs/', '/devbinder'];
  for (const p of ok) assert.ok(policy.BINDER_NODE_RE.test(p), `should match ${p}`);
  for (const p of bad) assert.ok(!policy.BINDER_NODE_RE.test(p), `should NOT match ${p}`);
});
