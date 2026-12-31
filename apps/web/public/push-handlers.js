// What the service worker does with a push and with a click on a notification. A plain script (loaded by sw.js with
// importScripts) that puts its functions on `reiPush`, so the tests can load it and hand it a fake worker scope.
// A notification only ever opens the app at a place; nothing can be decided from it.
((root) => {
  var FALLBACK_TITLE = "Rei";

  /** The payload a push carries: { event, sessionId, messageId?, title, body } (and a deprecated `path`). Anything else still shows something. */
  function parsePayload(event) {
    var data = {};
    try {
      data = event.data ? event.data.json() : {};
    } catch (_) {
      try {
        data = { body: event.data.text() };
      } catch (__) {
        data = {};
      }
    }
    return data && typeof data === "object" ? data : {};
  }

  function str(value, max) {
    return typeof value === "string" ? value.slice(0, max) : "";
  }

  /**
   * The app route a payload points at, built from its ids: "/s/<sessionId>?m=<messageId>", or "/" with no session. A
   * payload from an older server with only a hash `path` ("#/s/<id>") gets that path's route form.
   */
  function routeOf(p) {
    var sessionId = str(p.sessionId, 100);
    var messageId = str(p.messageId, 200);
    if (sessionId)
      return "/s/" + encodeURIComponent(sessionId) + (messageId ? "?m=" + encodeURIComponent(messageId) : "");
    var path = str(p.path, 200);
    return path.indexOf("#/") === 0 ? path.slice(1) : "/";
  }

  /**
   * What a new notification replaces. One per chat: a newer one for the same session takes the older one's place. A
   * reminder or a ring is a thing of its own, so only a repeat of the same one replaces it.
   */
  function tagOf(p) {
    var sessionId = str(p.sessionId, 100);
    if (!sessionId) return undefined;
    var tag = "session:" + sessionId;
    if (p.event === "trigger_report" && str(p.messageId, 200)) return tag + ":" + str(p.messageId, 200);
    if (p.event === "ring") return tag + ":ring:" + str(p.title, 100) + ":" + str(p.body, 300);
    return tag;
  }

  /** Shows the notification, in the place of the one it replaces, and alerts again. */
  function onPush(event, sw) {
    var p = parsePayload(event);
    var tag = tagOf(p);
    var options = { body: str(p.body, 300), data: { path: routeOf(p) } };
    if (tag) {
      options.tag = tag;
      options.renotify = true;
    }
    // A push that shows nothing would make the browser warn the user, so something is always shown.
    event.waitUntil(sw.registration.showNotification(str(p.title, 100) || FALLBACK_TITLE, options));
  }

  var ANSWER_MS = 1000;

  /**
   * Asks an open window to move to `path` itself, so nothing in it reloads. Resolves false when the page does not answer
   * (one from before it learned to, or one still loading).
   */
  function askWindow(win, path) {
    return new Promise((resolve) => {
      var channel = new MessageChannel();
      var timer = setTimeout(() => resolve(false), ANSWER_MS);
      channel.port1.onmessage = () => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(true);
      };
      win.postMessage({ type: "navigate", path: path }, [channel.port2]);
    });
  }

  /** Focuses a window of the app and moves it to the notification's place, or opens one. */
  function onNotificationClick(event, sw) {
    event.notification.close();
    var raw =
      event.notification.data && typeof event.notification.data.path === "string" ? event.notification.data.path : "/";
    // A notification shown by an older worker holds a hash route ("#/s/<id>").
    var path = raw.indexOf("#/") === 0 ? raw.slice(1) : raw.charAt(0) === "/" && raw.charAt(1) !== "/" ? raw : "/";
    var target = sw.location.origin + path;
    event.waitUntil(
      sw.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
        var mine = windows.filter((w) => w.url.indexOf(sw.location.origin + "/") === 0);
        var client = mine.filter((w) => w.focused)[0] || mine[0];
        if (!client) return sw.clients.openWindow(target);
        return Promise.resolve(client.focus()).then((focused) => {
          var win = focused || client;
          return askWindow(win, path).then((moved) => {
            if (!moved && typeof win.navigate === "function") return win.navigate(target);
          });
        });
      }),
    );
  }

  root.reiPush = {
    onPush: onPush,
    onNotificationClick: onNotificationClick,
    parsePayload: parsePayload,
    routeOf: routeOf,
  };
})(typeof self !== "undefined" ? self : globalThis);
