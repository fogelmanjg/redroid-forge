'use strict';

// #65: the gapps and aurora-store modules used to write a WebView command line
// (--no-sandbox --single-process) on every start, for a sign-in screen whose sandboxed renderer
// crashed inside the container (October 2026, an older custom image and WebView). Tested again on
// 05/12/2026 with the official Android 15 image and its WebView 128 (com.android.webview), in host
// and guest GPU mode: the Google and Aurora sign-ins work with the sandbox on. The same instances
// had in fact been running sandboxed renderers for days WITH the file in place -- this WebView
// does not apply it -- so the line no longer did anything except claim it did.
//
// Nothing writes it any more. Instances created before keep the file in /data, so it is removed
// on start, but only when it holds exactly the line this project wrote: a command line someone
// put there by hand is theirs and stays.

const { execAndroidWithRetry } = require('./androidExec');

const PATH = '/data/local/tmp/webview-command-line';
const LEGACY_LINE = '_ --no-sandbox --single-process --disable-features=WebViewSandboxedRenderer';

function removeLegacyScript() {
  // `[ -f ]` first: no file is the normal case and must not count as a failure.
  return `f=${PATH}; if [ -f "$f" ] && [ "$(cat "$f")" = '${LEGACY_LINE}' ]; then rm -f "$f" && echo removed; fi; true`;
}

// -> true when the legacy file was there and got removed.
async function removeLegacy(containerId, opts = {}) {
  const { stdout } = await execAndroidWithRetry(containerId, ['sh', '-c', removeLegacyScript()], opts);
  return String(stdout || '').includes('removed');
}

module.exports = { PATH, LEGACY_LINE, removeLegacyScript, removeLegacy };
