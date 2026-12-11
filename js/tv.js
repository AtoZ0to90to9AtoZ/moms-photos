// Showing photos on a TV.
//  - Android app: Google Cast, through the phone app (window.photoAppHost.cast).
//  - Chrome on a computer or an Android phone: Google Cast, through Chrome's own Cast support.
//  - iPhone, iPad, Safari and Firefox: no TV button (people use the phone's own screen mirroring).
// No accounts, no keys, nothing to pay: casting uses Google's free Default Media Receiver.
(function () {
  const host = window.photoAppHost || null;
  const ua = navigator.userAgent || "";
  const listeners = new Set();
  const tv = {
    kind: null, // "cast", or null (nothing to offer)
    available: false, // a Cast device can be picked
    connected: false,
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const changed = () => listeners.forEach((fn) => {
    try { fn(tv); } catch (e) { /* a screen that's gone */ }
  });
  let last = null; // what the TV should be showing: { url, type, title, subtitle }

  // ---------- phone app (Android): native Cast ----------
  function useNative() {
    const c = host.cast;
    tv.kind = "cast";
    tv.available = true; // the picker itself says if no TV is found
    c.onState((s) => {
      const was = tv.connected;
      tv.available = !!s && s.available !== false; // false: no Google Play services on this phone
      tv.connected = !!(s && s.connected);
      if (tv.connected && !was && last) send(last);
      changed();
    });
    tv.connect = () => c.start();
    tv.stop = () => c.stop();
    const send = (m) => c.show(m).catch(() => {});
    tv.show = (m) => {
      last = m;
      if (tv.connected) send(m);
    };
  }

  // ---------- Chrome: the Cast web sender, loaded only when it's first needed ----------
  let loading = null;
  function loadWebCast() {
    if (loading) return loading;
    loading = new Promise((resolve) => {
      window.__onGCastApiAvailable = (ok) => {
        if (!ok || !window.cast || !cast.framework) return resolve(false);
        const ctx = cast.framework.CastContext.getInstance();
        ctx.setOptions({
          receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
          autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
        });
        const update = () => {
          const st = ctx.getCastState();
          const was = tv.connected;
          tv.available = st !== cast.framework.CastState.NO_DEVICES_AVAILABLE;
          tv.connected = st === cast.framework.CastState.CONNECTED;
          if (tv.connected && !was && last) sendWeb(last);
          changed();
        };
        ctx.addEventListener(cast.framework.CastContextEventType.CAST_STATE_CHANGED, update);
        update();
        resolve(true);
      };
      const s = document.createElement("script");
      s.src = "https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1";
      s.async = true;
      s.onerror = () => resolve(false);
      document.head.append(s);
    });
    return loading;
  }
  function sendWeb(m) {
    const session = cast.framework.CastContext.getInstance().getCurrentSession();
    if (!session) return;
    const info = new chrome.cast.media.MediaInfo(m.url, m.type);
    if (/^image\//.test(m.type)) {
      info.metadata = new chrome.cast.media.PhotoMediaMetadata();
      info.streamType = chrome.cast.media.StreamType.OTHER;
    } else {
      info.metadata = new chrome.cast.media.GenericMediaMetadata();
      info.streamType = chrome.cast.media.StreamType.BUFFERED;
    }
    info.metadata.title = m.title || "";
    if (m.subtitle) info.metadata.subtitle = m.subtitle;
    session.loadMedia(new chrome.cast.media.LoadRequest(info)).catch(() => {});
  }
  function useWeb() {
    tv.kind = "cast";
    tv.prepare = loadWebCast;
    tv.connect = async () => {
      if (!(await loadWebCast())) throw new Error("Casting isn't working in this browser right now.");
      await cast.framework.CastContext.getInstance().requestSession();
    };
    tv.stop = async () => {
      if (window.cast && cast.framework) cast.framework.CastContext.getInstance().endCurrentSession(true);
    };
    tv.show = (m) => {
      last = m;
      if (tv.connected) sendWeb(m);
    };
  }

  if (host && host.cast) useNative();
  else if (window.chrome && /^https:$/.test(location.protocol) && !/\bwv\b|Electron/.test(ua)) useWeb();
  else {
    tv.show = () => {};
    tv.stop = async () => {};
  }
  tv.prepare = tv.prepare || (async () => tv.kind !== null);
  window.TV = tv;
})();
