// Optional third-party services on the customer pages (Google Sign-In, Turnstile, map, weather...).
// The admin switches them on/off under Integrations; this file only reads what is on.
(function () {
  const API = window.API_ROOT || '/api';
  let configPromise = null;

  const loadScript = (src) => new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.async = true; s.defer = true;
    s.onload = resolve; s.onerror = () => reject(new Error('load failed'));
    document.head.appendChild(s);
  });

  /** { googleClientId (staff), customerGoogleClientId, turnstileSiteKey, features: { map, weather, addToCalendar, email, qrCheckin } } */
  function config() {
    if (!configPromise) {
      configPromise = fetch(API + '/integrations/config')
        .then((r) => r.json())
        .catch(() => ({}))
        .then((c) => ({ googleClientId: '', customerGoogleClientId: '', googleSignIn: {}, turnstileSiteKey: '', features: {}, ...c }));
    }
    return configPromise;
  }

  function newState() {
    if (!window.crypto || !window.crypto.getRandomValues) throw new Error('Secure Google sign-in is unavailable in this browser.');
    const bytes = new Uint8Array(32);
    window.crypto.getRandomValues(bytes);
    let binary = '';
    bytes.forEach((b) => { binary += String.fromCharCode(b); });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /*
   * Google sign-in: the whole page goes to Google and comes straight back, signed in.
   * (It used to open a popup, but Google's sign-in pages cut a popup off from the page that opened it
   * (Cross-Origin-Opener-Policy), so the result usually never arrived and the sign-in seemed to do nothing.)
   * This tab saves a random state, goes to Google, and comes back to the same address with the result in its
   * #fragment, which no server sees. A result counts only when its state is the one this tab saved.
   */
  const GOOGLE_RESULT_RE = /^#google-auth=([A-Za-z0-9_-]+)$/;
  const GOOGLE_PENDING = 'googleAuthPending';

  /** Leaves for Google. purpose 'verify' (admin -> Integrations) only checks the setup and signs nobody in. */
  async function googleSignIn({ portal, purpose = 'signin' }) {
    if (!['http:', 'https:'].includes(window.location.protocol)) {
      throw new Error('Open the app from its http:// or https:// address to sign in with Google.');
    }
    const cfg = await config();
    // Start on the server Google comes back to (GOOGLE_CALLBACK_URL): the sign-in's state cookie must be there,
    // also when this page was opened from another address (e.g. a tunnel link while the callback is localhost).
    let startApi = API;
    try { if (cfg.googleCallbackUrl) startApi = `${new URL(cfg.googleCallbackUrl).origin}/api`; } catch (e) { /* keep API */ }
    const state = newState();
    try {
      // the #route (e.g. #/integrations) comes back too, after the result has been read
      sessionStorage.setItem(GOOGLE_PENDING, JSON.stringify({ state, portal, purpose, hash: window.location.hash }));
    } catch (e) {
      throw new Error('Allow this site to save data (cookies and site data) to sign in with Google.');
    }
    const params = new URLSearchParams({
      portal, state, mode: 'redirect',
      return: window.location.origin + window.location.pathname + window.location.search,
    });
    if (purpose !== 'signin') params.set('purpose', purpose);
    window.location.assign(`${startApi}/auth/google/start?${params.toString()}`);
  }

  /**
   * The result this page came back from Google with: null when it did not, otherwise { error } or
   * { token, user } (signin) / { verified, email } (verify), each with the portal and purpose it was started for.
   * The result is removed from the address at once (not kept in history or bookmarks) and can be taken only once.
   */
  let googleReturn;
  function takeGoogleResult() {
    if (googleReturn !== undefined) return googleReturn;
    googleReturn = null;
    const match = window.location.hash.match(GOOGLE_RESULT_RE);
    if (!match) return null;
    let pending = null;
    try {
      pending = JSON.parse(sessionStorage.getItem(GOOGLE_PENDING) || 'null');
      sessionStorage.removeItem(GOOGLE_PENDING);
    } catch (e) { pending = null; }
    const hash = pending && typeof pending.hash === 'string' && !GOOGLE_RESULT_RE.test(pending.hash) ? pending.hash : '';
    history.replaceState(history.state, '', window.location.pathname + window.location.search + hash);
    let result = null;
    try {
      const b64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
      result = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
    } catch (e) { result = null; }
    if (!result || result.type !== 'google-auth-result') {
      googleReturn = { error: 'Google sign-in did not return a valid result. Try again.' };
    } else if (!pending || !pending.state || result.state !== pending.state) {
      // never use a result this tab did not ask for (someone else's sign-in slipped into a link)
      googleReturn = { error: 'That Google sign-in was not started from this page. Try again.' };
    } else if (!result.error && (pending.purpose === 'verify' ? result.verified !== true : !result.token)) {
      googleReturn = { error: 'Google sign-in did not return a valid result. Try again.' };
    } else {
      googleReturn = { ...result, portal: pending.portal, purpose: pending.purpose };
    }
    return googleReturn;
  }

  /**
   * Renders the Google sign-in action into `box` (which also holds the "or" divider), and finishes a sign-in
   * that just came back from Google (onCredential(result) with result.token, or onError(message)).
   * New servers use the OAuth callback flow; older servers can still use their browser credential endpoint.
   */
  async function mountGoogle(box, slot, { text = 'continue_with', portal = 'customer', onCredential, onError }) {
    const returned = takeGoogleResult(); // first, so the result leaves the address right away
    const finishReturned = () => {
      if (!returned || returned.purpose === 'verify' || (returned.portal && returned.portal !== portal)) return;
      if (returned.error) { if (onError) onError(returned.error); } else onCredential(returned);
    };
    const cfg = await config();
    const enabled = cfg.googleSignIn && cfg.googleSignIn[portal];
    if (enabled) {
      const labels = { continue_with: 'Continue with Google', signup_with: 'Sign up with Google', signin_with: 'Sign in with Google' };
      const label = labels[text] || labels.continue_with;
      const content = `<span class="google-oauth-mark" aria-hidden="true">G</span>${label}`;
      slot.innerHTML = `<button type="button" class="google-oauth-button">${content}</button>`;
      const button = slot.querySelector('button');
      const ready = () => { button.disabled = false; button.innerHTML = content; };
      button.addEventListener('click', async () => {
        if (button.disabled) return;
        button.disabled = true;
        button.innerHTML = '<span class="google-oauth-mark" aria-hidden="true">G</span>Opening Google…';
        try {
          await googleSignIn({ portal });
        } catch (error) {
          ready();
          if (onError) onError(error.message);
        }
      });
      // back from Google with the Back button: the browser may show this page as it was left, button busy
      window.addEventListener('pageshow', (e) => { if (e.persisted) ready(); });
      box.hidden = false;
      requestAnimationFrame(() => box.classList.add('is-ready'));
      finishReturned();
      return true;
    }
    finishReturned();

    const clientId = portal === 'staff' ? cfg.googleClientId : cfg.customerGoogleClientId || cfg.googleClientId;
    if (!clientId) return false;
    try { await loadScript('https://accounts.google.com/gsi/client'); } catch (e) { return false; }
    google.accounts.id.initialize({ client_id: clientId, ux_mode: 'popup', itp_support: true, callback: ({ credential }) => onCredential(credential) });
    box.hidden = false;
    const width = Math.max(200, Math.min(400, Math.floor(slot.getBoundingClientRect().width) || 320));
    google.accounts.id.renderButton(slot, { type: 'standard', theme: 'outline', size: 'large', shape: 'rectangular', text, logo_alignment: 'center', width });
    requestAnimationFrame(() => box.classList.add('is-ready'));
    return true;
  }

  /**
   * Cloudflare Turnstile, invisible unless Cloudflare needs a click.
   * Returns { getToken(): Promise<string>, reset() }. When Turnstile is off, getToken() gives ''.
   */
  function mountTurnstile(slot, onError) {
    const state = { enabled: false, id: null, token: '', waiters: [] };
    const ready = (t) => { state.token = t; state.waiters.splice(0).forEach((fn) => fn(t)); };
    const started = config().then(async (cfg) => {
      if (!cfg.turnstileSiteKey) return;
      try { await loadScript('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'); } catch (e) {
        if (onError) onError('Could not load the security check. Check your connection and reload the page.');
        return;
      }
      state.enabled = true;
      state.id = turnstile.render(slot, {
        sitekey: cfg.turnstileSiteKey, appearance: 'interaction-only', theme: 'light',
        callback: ready,
        'expired-callback': () => { state.token = ''; },
        'error-callback': () => { state.token = ''; if (onError) onError('The security check failed. Reload the page and try again.'); },
      });
    });
    return {
      async getToken() {
        await started;
        if (!state.enabled) return '';
        if (state.token) return state.token;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('The security check is taking too long. Reload the page and try again.')), 15000);
          state.waiters.push((t) => { clearTimeout(timer); resolve(t); });
        });
      },
      needsWait() { return state.enabled && !state.token; },
      reset() {
        state.token = '';
        if (state.enabled && window.turnstile && state.id !== null) turnstile.reset(state.id); // a token works only once
      },
    };
  }

  let leaflet = null;
  function loadLeaflet() {
    if (window.L) return Promise.resolve();
    if (!leaflet) {
      leaflet = new Promise((resolve, reject) => {
        const css = document.createElement('link');
        css.rel = 'stylesheet'; css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
        document.head.appendChild(css);
        loadScript('https://unpkg.com/leaflet@1.9.4/dist/leaflet.js').then(resolve, (e) => { leaflet = null; reject(e); });
      });
    }
    return leaflet;
  }

  /* ---------- Map: the facility on OpenStreetMap ---------- */
  let facilityPromise = null;
  const facility = () => {
    if (!facilityPromise) facilityPromise = fetch(API + '/facility').then((r) => r.json()).catch(() => ({ map: false }));
    return facilityPromise;
  };
  const directionsUrl = (loc) => `https://www.openstreetmap.org/directions?to=${loc.lat}%2C${loc.lng}`;
  /** Directions to the pin in the apps people use (plain links, no keys). */
  const directionLinks = (loc) => ({
    google: `https://www.google.com/maps/dir/?api=1&destination=${loc.lat}%2C${loc.lng}`,
    waze: `https://waze.com/ul?ll=${loc.lat}%2C${loc.lng}&navigate=yes`,
    osm: directionsUrl(loc),
  });

  /** A Leaflet map with OpenStreetMap tiles inside `el` (loads Leaflet first). */
  async function osmMap(el, center, zoom, options = {}) {
    await loadLeaflet();
    const map = L.map(el, { scrollWheelZoom: false, ...options }).setView(center, zoom);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    setTimeout(() => map.invalidateSize(), 60);
    return map;
  }

  /**
   * Fills `card` (hidden until ready) with a map of the facility, its address and a directions link.
   * Does nothing when the map is switched off or the facility isn't pinned yet. Returns true if shown.
   */
  async function mountFacilityMap(card, { height = 220, zoom = 16 } = {}) {
    const f = await facility();
    if (!card || !f.map || !f.location) return false;
    const { lat, lng, address } = f.location;
    card.innerHTML = `
      <div class="find-us-head">
        <div><b>Find us</b><span>${String(address || "MAKI's PickleBall Court").replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))}</span></div>
        <a class="btn secondary small" href="${directionsUrl(f.location)}" target="_blank" rel="noopener">Get directions</a>
      </div>
      <div class="facility-map" style="height:${height}px" role="img" aria-label="Map showing where the facility is"></div>`;
    card.hidden = false;
    try {
      const map = await osmMap(card.querySelector('.facility-map'), [lat, lng], zoom);
      L.marker([lat, lng]).addTo(map);
    } catch (e) {
      card.querySelector('.facility-map').outerHTML = '<p class="subtitle" style="margin:8px 0 0;">The map could not load. Use "Get directions" instead.</p>';
    }
    return true;
  }

  /* ---------- Calendar: add a booking to Google, Apple or Outlook calendars ---------- */
  const minutes = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };
  const utcStamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); // 20261112T020000Z
  const icsText = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');

  /** { google, ics, filename } for a booking ({ date, startTime, endTime, courtName, referenceNumber }). */
  function calendarLinks(b, location) {
    const start = new Date(new Date(b.date).getTime() + minutes(b.startTime) * 60000);
    const end = new Date(new Date(b.date).getTime() + minutes(b.endTime) * 60000);
    const court = (b.court && b.court.name) || b.courtName || 'Court';
    const title = `Pickleball · ${court}`;
    const details = `Booking ${b.referenceNumber} at MAKI's PickleBall Court. Show this reference at check-in.`;
    const where = location || (b.court && b.court.location) || "MAKI's PickleBall Court";
    const google = 'https://calendar.google.com/calendar/render?' + new URLSearchParams({
      action: 'TEMPLATE', text: title, dates: `${utcStamp(start)}/${utcStamp(end)}`, details, location: where,
    });
    const ics = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//MAKI PickleBall Court//Bookings//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
      'BEGIN:VEVENT', `UID:${b.referenceNumber}@makis-pickleball`, `DTSTAMP:${utcStamp(new Date())}`,
      `DTSTART:${utcStamp(start)}`, `DTEND:${utcStamp(end)}`, `SUMMARY:${icsText(title)}`,
      `DESCRIPTION:${icsText(details)}`, `LOCATION:${icsText(where)}`,
      'BEGIN:VALARM', 'TRIGGER:-PT2H', 'ACTION:DISPLAY', `DESCRIPTION:${icsText(title)}`, 'END:VALARM',
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
    return { google, ics: 'data:text/calendar;charset=utf-8,' + encodeURIComponent(ics), filename: `pickleball-${b.referenceNumber}.ics` };
  }

  /** Small "Add to calendar" links (Google + .ics for Apple/Outlook), or '' when switched off / not confirmed. */
  async function calendarButtons(b, { compact = false } = {}) {
    const cfg = await config();
    if (!cfg.features.addToCalendar || b.status !== 'confirmed') return '';
    const f = await facility();
    const l = calendarLinks(b, f.location && f.location.address);
    return `<span class="cal-links${compact ? ' compact' : ''}">
      <a href="${l.google}" target="_blank" rel="noopener" title="Add to Google Calendar">${compact ? '+ Google Calendar' : 'Add to Google Calendar'}</a>
      <a href="${l.ics}" download="${l.filename}" title="For Apple Calendar or Outlook">${compact ? '+ Apple/Outlook' : 'Apple / Outlook (.ics)'}</a>
    </span>`;
  }

  /* ---------- the facility's rules (booking rules, cancellation policy, payment) ---------- */
  const escText = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const POLICY_TITLES = { booking: 'Booking rules', cancellation: 'Cancellation and refunds', payment: 'Payment' };
  /**
   * Fills `el` with the rules the admin set (admin -> Hours & rules) as lists, and shows it.
   * parts: any of 'booking', 'cancellation', 'payment'. Returns the rules, or null when they could not load.
   */
  async function mountPolicy(el, parts = ['cancellation'], { headings = false } = {}) {
    if (!el) return null;
    const f = await facility();
    const lines = f && f.rules && f.rules.lines;
    if (!lines) return null;
    el.innerHTML = parts.filter((p) => lines[p] && lines[p].length)
      .map((p) => `${headings ? `<h2>${POLICY_TITLES[p]}</h2>` : ''}<ul class="policy-list">${lines[p].map((l) => `<li>${escText(l)}</li>`).join('')}</ul>`).join('');
    el.hidden = false;
    return f.rules;
  }

  window.Integrations = {
    config, mountGoogle, googleSignIn, takeGoogleResult, mountTurnstile, loadLeaflet, osmMap, facility, mountFacilityMap, directionsUrl, directionLinks, calendarLinks, calendarButtons,
    mountPolicy,
  };
})();
