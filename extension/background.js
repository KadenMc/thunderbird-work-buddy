/* global browser */

/**
 * Work Buddy Bridge — extension entry point.
 *
 * Triggers the privileged Experiment API (`wbBridge.start`) on extension
 * install / Thunderbird startup / direct enable. The Experiment API binds
 * a localhost HTTP server, generates a per-session bearer token, and
 * writes a connection file under <TmpD>/thunderbird-work-buddy/connection.json
 * so work-buddy Python can discover where to talk.
 *
 * The bridge does nothing without work-buddy Python connecting to it —
 * the extension by itself is a narrow, idle HTTP listener.
 */

async function init() {
  try {
    const result = await browser.wbBridge.start();
    if (result && result.success) {
      console.log("[work-buddy] bridge listening on port", result.port);
    } else {
      console.error("[work-buddy] bridge failed to start:", result && result.error);
    }
  } catch (e) {
    console.error("[work-buddy] error starting bridge:", e);
  }
}

browser.runtime.onInstalled.addListener(init);
browser.runtime.onStartup.addListener(init);

// Also call init() directly — onInstalled / onStartup don't fire when the
// user disables and re-enables the extension from the Add-ons Manager.
init();
