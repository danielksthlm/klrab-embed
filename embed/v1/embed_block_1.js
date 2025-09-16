// Prevent double-loading if this embed is pasted more than once
if (window.__KLRAB_EMBED1_INITED__) { try { console.debug("⚠️ embed_block_1.js already initialized"); } catch {} ; /* do not run twice */ }
if (window.__KLRAB_EMBED1_INITED__) { /* short-circuit */ ; } else { window.__KLRAB_EMBED1_INITED__ = true; }
// --- Cloudflare API base + helpers (new backend)
const API_BASE = "https://api.klrab.se"; // prod
// One-time guards for meeting types loading
window.__KLRAB_TYPES_REQUESTED__ = window.__KLRAB_TYPES_REQUESTED__ || false;
window.__KLRAB_TYPES_READY__ = window.__KLRAB_TYPES_READY__ || false;
window.__KLRAB_TYPES_LOADING__ = window.__KLRAB_TYPES_LOADING__ || null;
// const API_BASE = "http://127.0.0.1:8787"; // dev

// Global API singleton so all embeds share the same client
if (typeof window.Api === 'undefined') {
  window.Api = {
    async get(path, opts = {}) {
      // Memoize selected GETs (notably /settings/meeting_lengths and /meeting_types) for 5 minutes
      try {
        window.__KLRAB_GET_CACHE__ = window.__KLRAB_GET_CACHE__ || new Map();
        const cacheKey = String(path || '');
        const now = Date.now();
        const isSettings = cacheKey === '/settings/meeting_lengths';
        const isTypes = cacheKey === '/meeting_types';

        const cached = window.__KLRAB_GET_CACHE__.get(cacheKey);
        if ((isSettings || isTypes) && cached && cached.v && (now - cached.t) < 5 * 60 * 1000) {
          return cached.v;
        }
        if ((isSettings || isTypes) && cached && cached.p) {
          return await cached.p; // coalesce concurrent requests
        }

        const p = (async () => {
          const res = await fetch(`${API_BASE}${path}`, { credentials: 'include', ...(opts.signal ? { signal: opts.signal } : {}) });
          // Throw on HTTP errors so callers can fall back cleanly
          if (!res.ok) {
            const txt = await res.text().catch(() => "");
            let errJson;
            try { errJson = txt ? JSON.parse(txt) : undefined; } catch {}
            const err = new Error(`GET ${path} failed: ${res.status}`);
            err.status = res.status;
            err.body = errJson || txt;
            throw err;
          }
          const text = await res.text().catch(() => "");
          try { return text ? JSON.parse(text) : {}; } catch { return { raw: text }; }
        })();

        if (isSettings || isTypes) {
          window.__KLRAB_GET_CACHE__.set(cacheKey, { p, t: now, v: undefined });
          const v = await p;
          window.__KLRAB_GET_CACHE__.set(cacheKey, { v, t: Date.now() });
          return v;
        }

        return await p;
      } catch (e) {
        // Last-resort fallback: try a plain GET once (do not cache failures)
        try {
          const res = await fetch(`${API_BASE}${path}`, { credentials: 'include', ...(opts.signal ? { signal: opts.signal } : {}) });
          if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
          const text = await res.text().catch(() => "");
          try { return text ? JSON.parse(text) : {}; } catch { return { raw: text }; }
        } catch {
          throw e; // rethrow original so caller can decide fallback
        }
      }
    },
    async post(path, payload, opts = {}) {
      const url = `${API_BASE}${path}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });

      const text = await res.text().catch(() => "");
      let data;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        return { raw: text };
      }

      // 🔒 Never allow stub-slots to leak into UI
      try {
        const isSlotsEndpoint =
          /\/getavailableslots(\?|$)/.test(url) ||
          (typeof path === 'string' && /\/getavailableslots(\?|$)/.test(path));

        if (isSlotsEndpoint && data && data.meta && data.meta.source === 'stub') {
          console.warn('⚠️ API returned stub slots – sanitized to empty array at Api.post()');
          try { window.dispatchEvent(new CustomEvent('klrab:slots:sanitized')); } catch {}
          return { ok: true, slots: [], meta: { sanitized: true, reason: 'stub_blocked' } };
        }
      } catch {}

      return data;
    }
  };
}

const Api = window.Api;
// --- Slot readiness helpers + hard guards (ensure we never fetch/render stub times)
function __klrab_getValuesForSlots() {
  // Prefer MacSpotUtils, fall back to DOM
  const email = (window?.MacSpotUtils?.getVal?.('#clt_email') || document.querySelector('#clt_email')?.value || '').trim();
  const meetingType = (window?.MacSpotUtils?.getVal?.('#clt_meetingtype') || '').trim().toLowerCase();
  const meetingLength = parseInt((window?.MacSpotUtils?.getVal?.('#clt_meetinglength') || '').trim(), 10) || 0;

  // Address (allow one-line or structured)
  const singleAddr = (window?.MacSpotUtils?.getVal?.('#client_address') || document.getElementById('client_address')?.value || '').trim();
  const address = (document.getElementById('address')?.value || '').trim();
  const postal_code = (document.getElementById('postal_code')?.value || '').trim();
  const city = (document.getElementById('city')?.value || '').trim();
  const country = (document.getElementById('country')?.value || '').trim();
  const structuredOk = !!(address && postal_code && city);
  const addressOk = !!singleAddr || structuredOk;

  return { email, meetingType, meetingLength, singleAddr, address, postal_code, city, country, addressOk };
}

function __klrab_readyForSlots() {
  const v = __klrab_getValuesForSlots();
  if (!v.email || !/\S+@\S+\.\S+/.test(v.email)) return false;
  if (!v.meetingType) return false;
  if (!v.meetingLength) return false;
  if (v.meetingType === 'atclient' && !v.addressOk) return false;
  return true;
}

// Monkey patch fetch so calls to /getavailableslots are validated and stub responses are blocked
(function patchFetchForSlots(){
  if (window.__KLRAB_FETCH_PATCHED__) return;
  window.__KLRAB_FETCH_PATCHED__ = true;

  const originalFetch = window.fetch.bind(window);

  window.fetch = async function(input, init = {}) {
    try {
      const url = (typeof input === 'string') ? input : (input?.url || '');
      const isSlots = /\/getavailableslots(\?|$)/.test(url);

      // Pre-flight validation: avoid calling backend with incomplete data for on-site (atclient)
      if (isSlots) {
        if (!__klrab_readyForSlots()) {
          console.warn('⛔ Blocked /getavailableslots – form not ready ...');
          try { window.dispatchEvent(new CustomEvent('klrab:slots:sanitized')); } catch {}
          const body = JSON.stringify({ ok: false, error: 'form_not_ready' });
          return new Response(body, { status: 400, headers: { 'content-type': 'application/json' } });
        }
      }

      const res = await originalFetch(input, init);

      // Post-process: if backend ever returns a stub payload, do NOT let UI render it
      if (isSlots) {
        try {
          const cloned = res.clone();
          const text = await cloned.text();
          if (text) {
            try {
              const data = JSON.parse(text);
              if (data?.meta?.source === 'stub') {
                console.warn('⚠️ API returned stub slots – suppressing render (sanitized to empty list).');
                try { window.dispatchEvent(new CustomEvent('klrab:slots:sanitized')); } catch {}
                const blocked = JSON.stringify({ ok: true, slots: [], meta: { sanitized: true, reason: 'stub_blocked' } });
                return new Response(blocked, { status: 200, headers: { 'content-type': 'application/json' } });
              }
              // Reconstruct original response so downstream can read the body
              return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
            } catch {
              // Not JSON – fall through and return original
            }
          }
        } catch {
          // If anything fails, just return original
        }
      }

      return res;
    } catch (e) {
      // Preserve network errors
      return Promise.reject(e);
    }
  };
})();
// --- Address flow flags (atclient)
window.__KLRAB_ADDR_FLOW_OPEN = false;   // adresspaketet visas/aktivt
window.__KLRAB_ADDR_FLOW_DONE = false;   // blir true efter lyckad Uppdatera

// Return a Set of currently visible metadata field IDs
function getVisibleFieldIds() {
  const ids = ['first_name','last_name','phone','company','orgnr','address','postal_code','city','country'];
  return new Set(ids.filter(id => {
    const el = document.getElementById(id);
    return el && (el.offsetParent !== null || el.offsetHeight > 0) && (el.style.display !== 'none');
  }));
}
// Ensure we always have a baseline formState while the user is filling data

function ensureFormState() {
  if (!window.formState || typeof window.formState !== 'object') {
    window.formState = { status: 'incomplete' };
  }
  return window.formState;
}

// Ensure a visible Update button exists, creating one if needed, and return it
function ensureUpdateButton() {
  // Prefer existing buttons
  let btn = document.getElementById('boo_contact-update-button') || document.getElementById('contact-update-button');
  if (!btn) {
    // Create a lightweight fallback button for Webflow pages that don't have one
    btn = document.createElement('input');
    btn.type = 'submit';
    btn.id = 'contact-update-button';
    btn.className = 'button w-button';
    btn.value = 'Uppdatera';
    // Place it right under the address fields if possible, otherwise at the end of the first form
    const addrWrap = document.getElementById('address_fields');
    const form = document.querySelector('form');
    if (addrWrap && addrWrap.parentNode) {
      addrWrap.parentNode.insertBefore(btn, addrWrap.nextSibling);
    } else if (form) {
      form.appendChild(btn);
    } else {
      document.body.appendChild(btn);
    }
  }
  // Make sure a click handler is attached exactly once
  if (!btn.__klrabUpdateBound) {
    btn.addEventListener('click', submitboo_contact);
    btn.__klrabUpdateBound = true;
  }
  return btn;
}

// Helper: Unhide ancestor containers for a given element
function unhideAncestors(el) {
  try {
    let n = el && el.parentElement;
    let guard = 0;
    while (n && guard++ < 25) {
      try { n.classList.remove('w-condition-invisible', 'is-hidden', 'w-hidden', 'hidden'); } catch {}
      if (n.style && (n.style.display === 'none' || n.style.visibility === 'hidden')) {
        n.style.display = 'block';
        n.style.visibility = 'visible';
      }
      n = n.parentElement;
    }
  } catch {}
}

function forceShowUpdateButton() {
  // Ensure we actually have a button in the DOM
  ensureUpdateButton();
  const btnA = document.getElementById('boo_contact-update-button');
  const btnB = document.getElementById('contact-update-button');
  // Remove prehide stylesheet (with !important) so we can show the button
  try {
    const pre = document.getElementById('klrab-prehide-update-btns');
    if (pre && pre.parentNode) pre.parentNode.removeChild(pre);
  } catch {}
  // Add an override stylesheet to force visibility in case other CSS hides it
  try {
    if (!document.getElementById('klrab-unhide-update-btns')) {
      const st = document.createElement('style');
      st.id = 'klrab-unhide-update-btns';
      st.innerHTML = `
#boo_contact-update-button, #contact-update-button {
  display: block !important;
  visibility: visible !important;
  opacity: 1 !important;
  pointer-events: auto !important;
  position: relative !important;
}
`;
      document.head.appendChild(st);
    }
  } catch {}
  const apply = (btn) => {
    if (!btn) return;
    // Remove any classes/attrs that may hide the element
    try { btn.classList.remove('w-hidden', 'is-hidden', 'hidden'); } catch {}
    try { btn.classList.remove('w-condition-invisible'); } catch {}
    try { unhideAncestors(btn); } catch {}
    try { btn.removeAttribute('aria-hidden'); } catch {}
    try { btn.removeAttribute('hidden'); } catch {}
    // Force visible
    btn.value = btn.textContent = 'Uppdatera';
    btn.style.display = 'block';
    btn.style.visibility = 'visible';
    btn.style.opacity = '1';
    btn.style.pointerEvents = 'auto';
    // Tweak label for atclient flows
    try {
      const typeNorm = (window?.MacSpotUtils?.getVal?.('#clt_meetingtype') || '').toLowerCase();
      if (typeNorm === 'atclient') { btn.value = btn.textContent = 'Uppdatera adress'; }
    } catch {}
    btn.disabled = false;
  };
  apply(btnA);
  apply(btnB);
}

function hideUpdateButton() {
  // Remove any previous force-unhide stylesheet to avoid resurrecting the button later
  try {
    const un = document.getElementById('klrab-unhide-update-btns');
    if (un && un.parentNode) un.parentNode.removeChild(un);
  } catch {}
  const btnA = document.getElementById('boo_contact-update-button');
  const btnB = document.getElementById('contact-update-button');
  const apply = (btn) => {
    if (!btn) return;
    // Hide via inline styles (wins over most CSS), and add an accessibility hint
    btn.style.display = 'none';
    btn.style.visibility = 'hidden';
    btn.style.opacity = '1';
    btn.style.pointerEvents = 'auto';
    btn.setAttribute('aria-hidden', 'true');
  };
  apply(btnA);
  apply(btnB);
}

// --- Pre-hide update buttons via CSS to prevent initial flash before JS runs
(function prehideUpdateButtons(){
  try {
    const st = document.createElement('style');
    st.id = 'klrab-prehide-update-btns';
    st.innerHTML = `
#boo_contact-update-button, #contact-update-button {
  display: none !important;
  visibility: hidden !important;
}
.w-condition-invisible #boo_contact-update-button,
.w-condition-invisible #contact-update-button {
  display: none !important;
}
`;
    document.head.appendChild(st);
  } catch {}
})();

(function addEmptyCalendarHider(){
  try {
    const st = document.createElement('style');
    st.id = 'klrab-empty-calendar-hider';
    st.innerHTML = `
      #calendar_slots:empty,
      .calendar-times:empty,
      .calendar-day-times:empty { display: none !important; }
    `;
    document.head.appendChild(st);
  } catch {}
})();

/** Extra hard guard: never show the update button until a meeting type exists */
function __hideUpdateIfNoTypeSelected() {
  try {
    const typeNorm = (window?.MacSpotUtils?.getVal?.('#clt_meetingtype') || '').toLowerCase();
    if (!typeNorm) { hideUpdateButton(); }
  } catch {}
}
// Run a very short-lived enforcement loop during the first 2 seconds after load
(function earlyNoTypeGuard(){
  let ticks = 0;
  const iv = setInterval(() => {
    __hideUpdateIfNoTypeSelected();
    if (++ticks >= 8) clearInterval(iv); // ~2 seconds at 250ms
  }, 250);
})();

// --- Keep buttons hidden until a meeting type is actually selected
(function keepButtonsHiddenUntilType(){
  const hideNow = () => { try { hideUpdateButton(); } catch {} };
  hideNow();
  try {
    const observer = new MutationObserver(() => {
      const typeNorm = (window?.MacSpotUtils?.getVal?.('#clt_meetingtype') || '').toLowerCase();
      if (!typeNorm) hideNow();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    window.__KLRAB_EMBED1_BTN_OBS__ = observer;
  } catch {
    // Fallback: last-resort polling (very light)
    try {
      window.__KLRAB_EMBED1_BTN_POLL__ = setInterval(() => {
        const typeNorm = (window?.MacSpotUtils?.getVal?.('#clt_meetingtype') || '').toLowerCase();
        if (!typeNorm) hideNow();
      }, 500);
    } catch {}
  }
})();

// Fallback-längder per mötestyp (kan överskridas av /settings/meeting_lengths från backend)
const meetingLengthsByType = {
  intro: [30, 60],
  teams:    [10, 20, 60],
  zoom:     [10, 20, 60],
  facetime: [10, 20, 60],
  atclient: [90, 180, 270, 360],
  atoffice: [60, 90]
};

// --- small utilities: debounce + abort handling for validate_boo_contact
function debounce(fn, wait = 250) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
}

let _validateCtl = null;

// --- Dual-ID helpers to support both old/new Webflow IDs
function _getEl(id1, id2) { return document.getElementById(id1) || document.getElementById(id2); }
function getMeetingTypeContainer() { return _getEl('boo_meeting_type_select', 'meeting_type_select'); }
function getMeetingTypeGroup() { return _getEl('boo_meeting_type_group', 'meeting_type_group'); }
function getContactId() { return MacSpotUtils.getVal('#clt_boo_contact_id') || MacSpotUtils.getVal('#clt_contact_id'); }
function setContactId(val) {
  const a = document.getElementById('clt_boo_contact_id');
  const b = document.getElementById('clt_contact_id');
  if (a) a.value = val || '';
  if (b) b.value = val || '';
}
function getContactUpdateButton() { return _getEl('boo_contact-update-button', 'contact-update-button'); }

  const METADATA_KEYS = ['first_name', 'last_name', 'phone', 'company', 'orgnr', 'address', 'postal_code', 'city', 'country'];
  const ADDRESS_FIELD_IDS = ['address', 'postal_code', 'city', 'country'];
  const displayNames = {
    zoom: 'Digitalt via Zoom',
    facetime: 'Digitalt via FaceTime',
    teams: 'Digitalt via Teams',
    atclient: 'Möte hos dig (ange adress)',
    atoffice: 'Möte på mitt kontor i Stockholm'
  };
  let boo_bookingsettings = null;

  document.addEventListener('DOMContentLoaded', async () => {
    // (valfritt) läsa settings senare från backend; just nu tom bas
    boo_bookingsettings = { required_fields: { base: [], intro: [] } };
    ensureFormState();
    console.log('📦 SETTINGS:', boo_bookingsettings);
    MacSpotUtils.setVal('#clt_ready', 'false');
    try { hideUpdateButton(); } catch {}
    try { __hideUpdateIfNoTypeSelected(); } catch {}
    document.querySelector('#booking_email')?.addEventListener('input', onEmailInput);
    // (Removed: Ensure checkReady runs when any metadata field is typed in)
    // Also update MacSpotUtils.setVal for each metadata field on input, and sync DOM value
    METADATA_KEYS.forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener('input', () => {
          MacSpotUtils.setVal(`#${id}`, el.value);
          // 💡 Uppdatera också el.value för att säkerställa att DOM är synkad
          el.setAttribute('value', el.value);
          checkReady();
        });
      }
    });
    // Removed live validateboo_contact() on metadata field input to prevent overwrites while typing.
    // Ensure the Update button stays visible while the user fills on-site address
    ['address','postal_code','city','country'].forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener('input', () => {
          try { forceShowUpdateButton(); } catch {}
          try { checkReady(); } catch {}
        });
      }
    });
    // METADATA_KEYS.concat('clt_boo_contact_id').forEach(id => {
    //   document.getElementById(id)?.addEventListener('input', validateboo_contact);
    // });
    const contactBtn = getContactUpdateButton();
    if (contactBtn) contactBtn.addEventListener('click', submitboo_contact);
    // Ensure an update button exists on pages missing it
    const ensuredBtn = ensureUpdateButton();
  });

  function onEmailInput() {
    if (typeof MacSpotUtils.resetContactState === 'function') {
      MacSpotUtils.resetContactState();
    } else if (typeof MacSpotUtils.resetboo_contactState === 'function') {
      // Backward compatibility with older util name
      MacSpotUtils.resetboo_contactState();
    } else {
      // Defensive reset if util is missing
      window.formState = {};
      setContactId('');
      MacSpotUtils.setVal('#clt_email', '');
      MacSpotUtils.setVal('#clt_meetingtype', '');
      MacSpotUtils.setVal('#clt_meetinglength', '');
      MacSpotUtils.setVal('#clt_ready', 'false');
    }
    const email = MacSpotUtils.getVal('#booking_email');
    ensureFormState();
    MacSpotUtils.setVal('#clt_email', email);
    checkTriggerValidateboo_contact();
    if (!email.includes('@')) return;
    // Load meeting types only once per page
    if (!window.__KLRAB_TYPES_REQUESTED__) {
      window.__KLRAB_TYPES_REQUESTED__ = true;
      loadMeetingTypes();
    }
  }

  async function loadMeetingTypes() {
    if (window.__KLRAB_TYPES_READY__) return;
    if (window.__KLRAB_TYPES_LOADING__) { try { await window.__KLRAB_TYPES_LOADING__; } catch {} ; return; }

    // Default static meeting types (no intro, only prod types)
    const defaultTypes = [
      { code: 'zoom',     name: 'Digitalt via Zoom',                     is_active: true },
      { code: 'facetime', name: 'Digitalt via FaceTime',                 is_active: true },
      { code: 'teams',    name: 'Digitalt via Teams',                    is_active: true },
      { code: 'atclient', name: 'Möte hos dig (ange adress)',            is_active: true },
      { code: 'atoffice', name: 'Möte på mitt kontor i Stockholm',       is_active: true },
    ];

    // 1) Try to fetch settings for dynamic meeting length overrides
    try {
      const settings = await Api.get('/settings/meeting_lengths');
      if (settings && typeof settings === 'object') {
        Object.entries(settings).forEach(([code, arr]) => {
          const key = String(code || '').toLowerCase();
          if (Array.isArray(arr) && arr.length) {
            meetingLengthsByType[key] = arr.map(n => parseInt(n, 10)).filter(n => !isNaN(n) && n > 0);
          }
        });
      }
    } catch (e) {
      try { console.warn('⚠️ loadMeetingTypes: settings fetch failed, using static lengths', e); } catch {}
    }

    // 2) Use local defaults (no remote /meeting_types fetch in prod to avoid 500s)
    window.__KLRAB_TYPES_LOADING__ = (async () => {
      const items = defaultTypes;
      const active = items.filter(t => t && t.is_active !== false);

      const container = getMeetingTypeContainer();
      if (!container) {
        console.warn('⚠️ Saknar mötestyp-container (#boo_meeting_type_select/#meeting_type_select) – hoppar över loadMeetingTypes()');
        return;
      }
      container.innerHTML = '';

      active.forEach(t => {
        const value = String(t.code || '').toLowerCase();
        const label = displayNames[value] || (t.name || value);
        container.appendChild(
          MacSpotUtils.createRadio('boo_meeting_type', value, label, () => {
            MacSpotUtils.setVal('#clt_meetingtype', value);
            renderMeetingLengths(value);
            checkTriggerValidateboo_contact();
            try { checkReady(); } catch {}
          })
        );
      });

      const group = getMeetingTypeGroup();
      if (group) group.style.display = 'block';

      window.__KLRAB_TYPES_READY__ = true;
    })();

    try { await window.__KLRAB_TYPES_LOADING__; } finally { window.__KLRAB_TYPES_LOADING__ = null; }
  }


  function renderMeetingLengths(type) {
    const container = document.getElementById('time_slot_select');
    if (!container) {
      console.warn('⚠️ Saknar #time_slot_select på sidan – hoppar över renderMeetingLengths()');
      return;
    }
    container.innerHTML = '';
    (meetingLengthsByType[type] || [30]).forEach(length => {
      container.appendChild(MacSpotUtils.createRadio('meeting_length', length, `${length} min`, () => {
        MacSpotUtils.setVal('#clt_meetinglength', String(length));
        document.querySelector('#clt_meetinglength')?.setAttribute('value', String(length));
        checkTriggerValidateboo_contact();
        // Reflect readiness / button visibility immediately after length pick
        try { checkReady(); } catch {}
      }));
    });
    const tsg = document.getElementById('time_slot_group');
    if (tsg) tsg.style.display = 'block';
    // If user picked atclient, reveal address section proactively
    try {
      const typeNorm = String(type || '').toLowerCase();
      const addrWrap = document.getElementById('address_fields');
      if (typeNorm === 'atclient' && addrWrap) {
        window.__KLRAB_ADDR_FLOW_OPEN = true;
        window.__KLRAB_ADDR_FLOW_DONE = false;
        addrWrap.style.display = 'block';
        ['address','postal_code','city','country'].forEach(id => {
          const el = document.getElementById(id);
          if (el) el.style.display = 'block';
        });
        // Ensure the update button exists before showing
        ensureUpdateButton();
        // Make sure update button is visible/enabled when address fields are shown
        try {
          forceShowUpdateButton();
        } catch {}
      }
    } catch {}
    // Final pass to sync button/address visibility after (re)render
    try { checkReady(); } catch {}
  }


  async function validateboo_contact() {
    const email = MacSpotUtils.getVal('#booking_email'), type = MacSpotUtils.getVal('#clt_meetingtype');
    if (!email.includes('@') || !type) return;
    // abort previous request (if any)
    try { if (_validateCtl) _validateCtl.abort(); } catch {}
    _validateCtl = new AbortController();
    const name = MacSpotUtils.getVal('#first_name') + ' ' + MacSpotUtils.getVal('#last_name');
    const phone = MacSpotUtils.getVal('#phone');
    const payload = { email, name: (name || '').trim() || undefined, phone: (phone || '').trim() || undefined };
    let response;
    try {
      response = await Api.post('/validate_contact', payload, { signal: _validateCtl.signal });
    } catch (e) {
      return; // aborted or fetch error – just stop silently
    }
    const { ok, contact_id, created } = response || {};
    const status = created === true ? 'new_customer' : 'existing_customer';
    const boo_contact_id = contact_id;
    const metadata = {}; // new API does not return field metadata
    const ccrelation_metadata = { email };
    const mfRaw = Array.isArray(response?.missing_fields) ? response.missing_fields : [];
    const missing_fields = mfRaw.map(x => String(x || '').trim()).filter(Boolean);
    console.log('📦 missing_fields:', missing_fields);
    console.log('📦 metadata:', metadata);
    window.formState = {
      status,
      boo_contact_id,
      email: ccrelation_metadata.email,
      boo_meeting_type: type,
      meeting_length: MacSpotUtils.getVal('#clt_meetinglength'),
      metadata,
      ccrelation_metadata
    };
    const baseRequired = boo_bookingsettings?.required_fields?.base || [];
    const extraRequired = boo_bookingsettings?.required_fields?.[type?.toLowerCase()] || [];
    const required = [...new Set([...baseRequired, ...extraRequired])];
    console.log('🧪 validateboo_contact() boo_contact_id:', boo_contact_id);
    if (boo_contact_id) setContactId(boo_contact_id);
    toggleFields(status, missing_fields || [], required, metadata || {});
    checkReady();
    console.log('📡 boo_meeting_type vid validateboo_contact():', MacSpotUtils.getVal('#clt_meetingtype'));
    console.log('📡 meeting_length vid validateboo_contact():', MacSpotUtils.getVal('#clt_meetinglength'));
    console.log('📡 clt_ready vid validateboo_contact():', MacSpotUtils.getVal('#clt_ready'));
    if (MacSpotUtils.getVal('#clt_ready') === 'true' && boo_contact_id) {
      console.log('📡 clt_ready är true – triggar initAvailableSlotFetch (auto), status:', status);
      safeTriggerSlots({
        email: ccrelation_metadata.email,
        boo_meeting_type: MacSpotUtils.getVal('#clt_meetingtype'),
        meeting_length: MacSpotUtils.getVal('#clt_meetinglength'),
        boo_contact_id: getContactId(),
        // also pass any address fields if present
        address: (document.getElementById('address')?.value || '').trim(),
        postal_code: (document.getElementById('postal_code')?.value || '').trim(),
        city: (document.getElementById('city')?.value || '').trim(),
        country: (document.getElementById('country')?.value || '').trim()
      });
    }
  }

  const debouncedValidateboo_contact = debounce(validateboo_contact, 250);

// --- Guard against duplicate slot fetches and ensure correct payload types
let __KLRAB_LAST_SLOT_KEY__ = "";
let __KLRAB_LAST_SLOT_TS__ = 0;

function __normalizeSlotParams(p) {
  const len = parseInt(p.meeting_length || p.length || 0, 10);
  const out = { ...p, meeting_length: isNaN(len) ? 0 : len };
  return out;
}

function safeTriggerSlots(p) {
  const norm = __normalizeSlotParams(p || {});
  // Guard: for on-site (atclient), require address readiness before triggering fetch
  const typeLc = String(norm.boo_meeting_type || '').toLowerCase();
  if (typeLc === 'atclient') {
    const structuredOk = !!((norm.address || '').trim() && (norm.postal_code || '').trim() && (norm.city || '').trim());
    const singleAddr = (window?.MacSpotUtils?.getVal?.('#client_address') || '').trim();
    if (!structuredOk && !singleAddr) {
      try { console.warn('⏸️ safeTriggerSlots: address not complete yet – skipping fetch'); } catch {}
      return;
    }
  }
  const key = JSON.stringify({
    email: norm.email || "",
    type: (norm.boo_meeting_type || "").toLowerCase(),
    len: norm.meeting_length || 0,
    cid: norm.boo_contact_id || "",
    // include address bits so atclient re-renders only when they change
    addr: norm.address || "",
    pc: norm.postal_code || "",
    city: norm.city || "",
    co: norm.country || ""
  });
  const now = Date.now();
  // Skip if same params were requested in the last 1200ms
  if (key === __KLRAB_LAST_SLOT_KEY__ && (now - __KLRAB_LAST_SLOT_TS__) < 1200) {
    try { console.log('⏱️ Skipping duplicate initAvailableSlotFetch within 1.2s'); } catch {}
    return;
  }
  __KLRAB_LAST_SLOT_KEY__ = key;
  __KLRAB_LAST_SLOT_TS__ = now;
  // Delegate to existing implementation if present
  if (typeof window.initAvailableSlotFetch === 'function') {
    window.initAvailableSlotFetch(norm);
  } else {
    try { console.warn('⚠️ initAvailableSlotFetch saknas på window – kunde inte hämta tider'); } catch {}
  }
}

  function toggleFields(status, missing_fields, required, metadata) {
    const containerVisibleFields = new Set();

    // Decide which fields to show:
    // 1) If backend provided explicit missing_fields, show exactly those.
    // 2) Else if new customer, show required set.
    // 3) Else for existing customer + atclient, show only address subfields that are empty in the DOM.
    const typeNormForToggle = (MacSpotUtils.getVal('#clt_meetingtype') || '').toLowerCase();

    if (Array.isArray(missing_fields) && missing_fields.length > 0) {
      missing_fields.forEach(id => containerVisibleFields.add(id));
    } else if (status === 'new_customer') {
      required.forEach(id => containerVisibleFields.add(id));
    } else if (typeNormForToggle === 'atclient') {
      ['address', 'postal_code', 'city', 'country'].forEach(id => {
        const v = (document.getElementById(id)?.value || '').trim();
        if (!v) containerVisibleFields.add(id);
      });
    }

    METADATA_KEYS.forEach(key => {
      const el = document.getElementById(key);
      if (!el) return;
      const shouldShow = containerVisibleFields.has(key);
      if (!shouldShow) {
        el.style.display = 'none';
        // do not wipe values the user already typed; only hide
      } else {
        el.style.display = 'block';
      }
    });

    // Address wrapper visibility
    const addr = document.getElementById('address_fields');
    if (addr) {
      const showAddr = ['address','postal_code','city','country'].some(id => containerVisibleFields.has(id));
      addr.style.display = showAddr ? 'block' : 'none';
      // If address pack is visible, ensure the Update button is visible immediately
      if (showAddr) {
        // Mark address flow as open whenever the address pack is shown
        window.__KLRAB_ADDR_FLOW_OPEN = true;
        window.__KLRAB_ADDR_FLOW_DONE = false;
        ensureUpdateButton();
        try { forceShowUpdateButton(); } catch {}
      }
    }

    // Keep Update button visible only when there is something concrete to complement.
    // For on-site (atclient), we also keep it visible proactively once type/length is chosen,
    // so the user understands they must complete the address.
    const btn = getContactUpdateButton();
    if (btn) {
      const hasType = !!typeNormForToggle;
      const anyToFill = containerVisibleFields.size > 0;
      const isAtClient = (typeNormForToggle === 'atclient');

      if (!hasType) {
        // No meeting type picked yet → always hide button
        hideUpdateButton();
      } else if (isAtClient) {
        // Atclient: force-show button as guidance while address/length is incomplete.
        // (Final hiding happens in checkReady() when the form becomes fully ready.)
        forceShowUpdateButton();
      } else if (anyToFill) {
        // Non atclient but there is something explicitly missing from backend
        forceShowUpdateButton();
      } else if (status === 'new_customer') {
        // New customer but nothing missing (rare) → show "Skapa"
        btn.value = btn.textContent = 'Skapa';
        btn.style.display = 'block';
        btn.style.visibility = 'visible';
        btn.disabled = false;
      } else {
        // Existing customer and nothing is missing → hide
        hideUpdateButton();
      }
    }
  }

  async function submitboo_contact(e) {
    e.preventDefault();
    console.log('🛠 DEBUG submitboo_contact start – current formState:', window.formState);
    let status = window.formState?.status || 'incomplete';
    // Build minimal payload: always include email; include soft/addr fields only if visible & non-empty
    const vis = getVisibleFieldIds();
    const pick = id => (document.getElementById(id)?.value || '').trim();
    const payload = { email: MacSpotUtils.getVal('#clt_email') };

    // Soft business fields (only if user is looking at them and filled something)
    [['first_name','first_name'],['last_name','last_name'],['company','company'],['orgnr','orgnr'],['phone','phone']].forEach(([id,key]) => {
      if (vis.has(id)) {
        const v = pick(id);
        if (v) payload[key] = v;
      }
    });

    // On-site address: include only what the user filled
    const typeNorm = (MacSpotUtils.getVal('#clt_meetingtype') || '').toLowerCase();
    if (typeNorm === 'atclient') {
      ['address','postal_code','city','country'].forEach(id => {
        if (vis.has(id)) {
          const v = pick(id);
          if (v) payload[id] = v;
        }
      });
      const parts = [payload.address, [payload.postal_code, payload.city].filter(Boolean).join(' '), payload.country].filter(Boolean);
      const from_address = parts.join(', ');
      if (from_address) payload.from_address = from_address;
    }

    const { ok, contact_id, created } = await Api.post('/validate_contact', payload);
    const boo_contact_id = contact_id;
    const newStatus = created === true ? 'new_customer' : 'existing_customer';
    if (!boo_contact_id) {
      MacSpotUtils.setVal('#clt_ready', 'false');
      alert('Kunde inte skapa eller uppdatera kontakt. Kontrollera att alla fält är korrekt ifyllda.');
      return;
    }
    setContactId(boo_contact_id);

    window.formState = {
      boo_contact_id,
      email: window.formState?.ccrelation_metadata?.email || MacSpotUtils.getVal('#clt_email'),
      boo_meeting_type: MacSpotUtils.getVal('#clt_meetingtype'),
      meeting_length: MacSpotUtils.getVal('#clt_meetinglength'),
      status: newStatus || status,
      ccrelation_metadata: window.formState?.ccrelation_metadata
    };

    // If atclient and address still missing, keep fields + button visible, else collapse them
    try {
      const tNorm = (MacSpotUtils.getVal('#clt_meetingtype') || '').toLowerCase();
      const needAddr = ['address','postal_code','city','country'].some(id => !((document.getElementById(id)?.value || '').trim()));
      const upd = getContactUpdateButton();
      if (tNorm === 'atclient' && needAddr) {
        // Stay in the address flow: keep button visible until user submits with all fields
        window.__KLRAB_ADDR_FLOW_OPEN = true;
        window.__KLRAB_ADDR_FLOW_DONE = false;
        forceShowUpdateButton();
      } else {
        // Address flow completed: collapse fields and mark as done
        const addrWrap = document.getElementById('address_fields');
        if (addrWrap) addrWrap.style.display = 'none';
        ['address','postal_code','city','country'].forEach(id => { const el = document.getElementById(id); if (el) el.style.display = 'none'; });
        if (upd) { upd.style.display = 'none'; upd.style.visibility = 'hidden'; }
        // Ensure any CSS overrides are removed and the button stays hidden
        hideUpdateButton();
        // Mark address flow closed & done after successful update
        window.__KLRAB_ADDR_FLOW_OPEN = false;
        window.__KLRAB_ADDR_FLOW_DONE = true;
      }
    } catch {}

    checkReady();
    // If meeting length is already chosen and fields are now complete, fetch slots immediately
    try {
      const typeNorm = (MacSpotUtils.getVal('#clt_meetingtype') || '').toLowerCase();
      const hasLen = !!(MacSpotUtils.getVal('#clt_meetinglength') || '').trim();
      const readyNow = (MacSpotUtils.getVal('#clt_ready') || '').trim() === 'true';
      if (readyNow && getContactId() && (typeNorm !== 'atclient' || hasLen)) {
        safeTriggerSlots({
          email: MacSpotUtils.getVal('#clt_email'),
          boo_meeting_type: MacSpotUtils.getVal('#clt_meetingtype'),
          meeting_length: MacSpotUtils.getVal('#clt_meetinglength'),
          boo_contact_id: getContactId(),
          address: (document.getElementById('address')?.value || '').trim(),
          postal_code: (document.getElementById('postal_code')?.value || '').trim(),
          city: (document.getElementById('city')?.value || '').trim(),
          country: (document.getElementById('country')?.value || '').trim()
        });
      }
    } catch {}
    await validateboo_contact();

    if (MacSpotUtils.getVal('#clt_ready') === 'true' && getContactId()) {
      // After successful creation or update, initAvailableSlotFetch and hide form
      console.log('✅ Triggering initAvailableSlotFetch after successful submitboo_contact');
      safeTriggerSlots({
        email: MacSpotUtils.getVal('#clt_email'),
        boo_meeting_type: MacSpotUtils.getVal('#clt_meetingtype'),
        meeting_length: MacSpotUtils.getVal('#clt_meetinglength'),
        boo_contact_id: getContactId(),
        address: (document.getElementById('address')?.value || '').trim(),
        postal_code: (document.getElementById('postal_code')?.value || '').trim(),
        city: (document.getElementById('city')?.value || '').trim(),
        country: (document.getElementById('country')?.value || '').trim()
      });
      hideboo_contactForm();
    }
  }

  // updateSubmitButton removed; logic now unified in checkReady()

  function checkReady() {
    ensureFormState();
    const status = window.formState?.status || '';
    console.log('🧪 checkReady → email:', MacSpotUtils.getVal('#clt_email'));
    console.log('🧪 checkReady → boo_meeting_type:', MacSpotUtils.getVal('#clt_meetingtype'));
    console.log('🧪 checkReady → meeting_length:', MacSpotUtils.getVal('#clt_meetinglength'));
    console.log('🧪 formState.status:', window.formState?.status);
    if (status === 'existing_customer') {
      // För befintliga kunder: kräv fortfarande att ev. required fields (t.ex. atclient-adress) är ifyllda
      console.log('🧪 checkReady – existing_customer, verifierar required fields innan ready');
      // Fall-through till unified readiness-beräkning nedan
    }
    const allCltFilled = ['#clt_email', '#clt_meetingtype', '#clt_meetinglength'].every(id => {
      const el = document.querySelector(id);
      return el && typeof el.value === 'string' && el.value.trim();
    });
    const type = MacSpotUtils.getVal('#clt_meetingtype');
    const typeNorm = (type || '').toLowerCase();
    // Use the same required fields logic as in validateboo_contact()
    const baseRequired = boo_bookingsettings?.required_fields?.base || [];
    const extraRequired = boo_bookingsettings?.required_fields?.[typeNorm] || [];
    let required = [...new Set([...baseRequired, ...extraRequired])];

    // — Atclient: tillåt EITHER en enradig adress ELLER strukturerad adress (address+postal_code+city)
    const singleAddr = (MacSpotUtils.getVal('#client_address') || MacSpotUtils.getVal('#address') || '').trim();
    const structuredOk = ['address','postal_code','city'].every(id => {
      const v = (MacSpotUtils.getVal(`#${id}`) || '').trim();
      return !!v;
    });
    const addressOk = !!singleAddr || structuredOk;

    // Logga vilken modell vi använder
    console.log('🧪 Kontroll checkReady – required (from settings only):', required);
    console.log('🧪 Kontroll checkReady – baseRequired:', baseRequired);
    console.log('🧪 Kontroll checkReady – extraRequired:', extraRequired);
    console.log('🧪 DEBUG current values (settings-required):', required.map(id => [id, MacSpotUtils.getVal(`#${id}`)]));

    // Beräkna fyllda fält för icke-atclient-flöden
    const allRequiredFilled = required.every(id => {
      const val = (MacSpotUtils.getVal(`#${id}`) || window.formState?.metadata?.[id] || '').trim();
      console.log('🧪 checkReady field:', id, 'value:', val);
      return !!val;
    });

    // Readiness-logik
    //  - För atclient: email+typ+längd måste finnas OCH addressOk måste vara sant
    //  - För övriga: email+typ+längd och alla settings-required fält måste vara ifyllda
    let isReady;
    if (typeNorm === 'atclient') {
      isReady = allCltFilled && addressOk;
    } else {
      isReady = allCltFilled && allRequiredFilled;
    }

    const btn = getContactUpdateButton();

    // Special-case: on-site (atclient) flow — always keep the update button visible
    // while EITHER en enradig adress ELLER strukturerad adress saknas, eller möteslängd ej vald.
    const meetingLenVal = (MacSpotUtils.getVal('#clt_meetinglength') || '').trim();
    const needsLength = (meetingLenVal === '');
    const needsAddress = !(addressOk); // nytt: baserat på single/structured OK ovan
    const mustShowAtClientUpdate = (typeNorm === 'atclient' && (needsAddress || needsLength));

    if (btn && mustShowAtClientUpdate) {
      const addrWrap = document.getElementById('address_fields');
      if (addrWrap) { addrWrap.style.display = 'block'; }
      ['address','postal_code','city','country'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'block';
      });
      forceShowUpdateButton();
      // Microtask: re-assert visibility in case of Webflow reflows
      try {
        setTimeout(() => { try { forceShowUpdateButton(); } catch {} }, 0);
        requestAnimationFrame(() => { try { forceShowUpdateButton(); } catch {} });
      } catch {}
      // Never mark ready until address and meeting length are both satisfied for on-site flow
      MacSpotUtils.setVal('#clt_ready', 'false');
      console.log('🧪 checkReady – forcing update button visible for atclient until address and length are complete');
      return; // prevent later logic from hiding the button
    }
    // If atclient and not ready yet, show update button to collect address even if status is not set yet
    if (btn && typeNorm === 'atclient' && !isReady) {
      forceShowUpdateButton();
    }
    // For existing customers: if on-site flow requires address and it's missing, force show update button and block readiness
    if (status === 'existing_customer' && required.length > 0 && !allRequiredFilled) {
      isReady = false; // block automatic proceed until required data provided (e.g., address)
      if (btn) {
        forceShowUpdateButton();
      }
    } else if (btn) {
      const addrFlowOpen = (typeNorm === 'atclient') && window.__KLRAB_ADDR_FLOW_OPEN && !window.__KLRAB_ADDR_FLOW_DONE;
      if (isReady && status === 'existing_customer' && !addrFlowOpen) {
        // Endast auto-göm när vi INTE är mitt i ett aktivt adressflöde
        btn.style.display = 'none';
        btn.style.visibility = 'hidden';
      } else if (addrFlowOpen) {
        // Håll knappen synlig under adressflödet tills användaren faktiskt trycker Uppdatera
        forceShowUpdateButton();
      } else if (status === 'incomplete' || status === 'new_customer') {
        btn.value = btn.textContent = status === 'new_customer' ? 'Skapa' : 'Uppdatera';
        btn.style.display = 'block';
        btn.style.opacity = '1';
        btn.style.pointerEvents = 'auto';
        btn.style.visibility = 'visible';
        btn.disabled = !isReady;
      } else {
        btn.style.display = 'none';
        btn.style.visibility = 'hidden';
      }
    }

    MacSpotUtils.setVal('#clt_ready', isReady ? 'true' : 'false');
    // If everything is ready, ensure the update button is fully hidden and any override CSS removed
    // Om allt är klart: göm knappen, UTOM ifall vi är i aktivt atclient-adressflöde
    try {
      const addrFlowOpen = (typeNorm === 'atclient') && window.__KLRAB_ADDR_FLOW_OPEN && !window.__KLRAB_ADDR_FLOW_DONE;
      if (isReady && !addrFlowOpen) {
        hideUpdateButton();
      } else if (addrFlowOpen) {
        forceShowUpdateButton();
      }
    } catch {}
    console.log('🧪 clt_ready just set:', isReady);
    console.log('🧪 checkReady – status:', status, '| clt_ready:', isReady);
    // 🧪 DEBUG: Logga elementvärden för alla required-fält
    console.log('🧪 DEBUG element values:');
    required.forEach(id => {
      const el = document.getElementById(id);
      if (!el) {
        console.warn(`❗ Saknar DOM-element för id "${id}"`);
      } else {
        console.log(`🔍 ${id} =`, el.value);
      }
    });
  }


function __klrab_clearCalendarUI() {
  try {
    const selectors = [
      '#time_slot_results',
      '#time_slots',
      '#calendar_slots',
      '.klrab-times-list',
      '.calendar-times',
      '.calendar-day-times',
      '#slot_time_list'
    ];
    selectors.forEach(sel => {
      document.querySelectorAll(sel).forEach(node => {
        while (node.firstChild) node.removeChild(node.firstChild);
      });
    });
    // Dölj tomma wraps/headings
    document.querySelectorAll('.calendar-times, .calendar-day-times').forEach(n => {
      if (!n.childElementCount) n.style.display = 'none';
    });
    // Hide the main calendar wrapper as well, to avoid rendering an empty calendar
    try {
      const wrap = document.getElementById('calendar_wrapper');
      if (wrap) {
        wrap.style.display = 'none';
        wrap.style.opacity = '0';
        wrap.style.visibility = 'hidden';
      }
    } catch {}
  } catch {}
}

function hideboo_contactForm() {
  // Hide only the metadata fields
  METADATA_KEYS.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  });
  // Only hide the boo_contact update button, keep boo_meeting_type_group and time_slot_group visible
  const sections = ['boo_contact-update-button', 'contact-update-button'];
  sections.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  });
}

function groupSlotsByDay(slots) {
  return (Array.isArray(slots) ? slots : []).reduce((acc, slot) => {
    const day = slot && typeof slot.slot_local === 'string' ? slot.slot_local.slice(0, 10) : '';
    if (!day) return acc;
    if (!acc[day]) acc[day] = [];
    acc[day].push(slot);
    return acc;
  }, {});
}

function checkTriggerValidateboo_contact() {
  const email = MacSpotUtils.getVal('#booking_email');
  const type = (MacSpotUtils.getVal('#clt_meetingtype') || '').toLowerCase();
  const length = MacSpotUtils.getVal('#clt_meetinglength');

  // Set address flow flags only for atclient type
  if (type === 'atclient') {
    window.__KLRAB_ADDR_FLOW_OPEN = true;
    window.__KLRAB_ADDR_FLOW_DONE = false;
  }

  // Proactively reveal address section + show update button for atclient once type/length are chosen
  try {
    if (type === 'atclient') {
      const addrWrap = document.getElementById('address_fields');
      if (addrWrap) addrWrap.style.display = 'block';
      ['address','postal_code','city','country'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'block';
      });
      // Ensure the update button exists before showing
      ensureUpdateButton();
      // Keep the button visible while address/length are incomplete
      forceShowUpdateButton();
      // While address is incomplete, guarantee clt_ready is false to prevent external auto-fetchers
      const partsOk = !!(document.getElementById('address')?.value && document.getElementById('postal_code')?.value && document.getElementById('city')?.value);
      const singleOk = !!(document.getElementById('client_address')?.value);
      if (!partsOk && !singleOk) {
        window?.MacSpotUtils?.setVal?.('#clt_ready', 'false');
      }
    }
  } catch {}

  // Always refresh UI (buttons/required fields) even if we don't validate yet
  try { checkReady(); } catch {}

  // Trigger validation when we have an email and either type or length (to hydrate status/contact_id ASAP)
  if (email.includes('@') && (type || length)) {
    debouncedValidateboo_contact();
  }
}

// Safety net: ensure visibility policy remains consistent even if Webflow re-renders parts of the form
try {
  const enforcePolicy = () => {
    const typeNorm = (MacSpotUtils.getVal('#clt_meetingtype') || '').toLowerCase();
    const btnA = document.getElementById('boo_contact-update-button');
    const btnB = document.getElementById('contact-update-button');
    const hideBtn = () => hideUpdateButton();
    // If the form is fully ready, keep the update button hidden regardless
    const showBtn = () => {
      const b = ensureUpdateButton();
      try { unhideAncestors(b); } catch {}
      forceShowUpdateButton();
    };
    const addrFlowOpen = (typeNorm === 'atclient') && window.__KLRAB_ADDR_FLOW_OPEN && !window.__KLRAB_ADDR_FLOW_DONE;
    // Om formuläret är klart: göm bara om vi inte är i aktivt adressflöde
    const cltReadyVal = (document.getElementById('clt_ready')?.value || '').trim();
    if (cltReadyVal === 'true' && !addrFlowOpen) { hideBtn(); return; }

    // No meeting type picked yet → always hide
    if (!typeNorm) {
      hideBtn();
      return;
    }

    // Non on-site types → hide (we only show explicitly during atclient completion)
    if (typeNorm !== 'atclient') {
      hideBtn();
      return;
    }

    // On-site: keep visible while either address or length is incomplete
    const addr = document.getElementById('address');
    const pc = document.getElementById('postal_code');
    const city = document.getElementById('city');
    const co = document.getElementById('country');
    const lengthMissing = !((document.getElementById('clt_meetinglength')?.value || '').trim());
    const incomplete = lengthMissing || [addr, pc, city, co].some(el => el && !(el.value || '').trim());

    if (incomplete || addrFlowOpen) {
      showBtn();
    } else {
      hideUpdateButton();
    }
  };

  // Mutation-based enforcement instead of tight polling
  const mo2 = new MutationObserver(enforcePolicy);
  mo2.observe(document.getElementById('address_fields') || document.body, { childList: true, subtree: true, attributes: true, characterData: true });
  window.__KLRAB_EMBED1_POLICY_OBS__ = mo2;

  // Also hook common inputs
  ['clt_meetingtype','clt_meetinglength','address','postal_code','city','country'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', enforcePolicy);
  });

  // Initial pass
  enforcePolicy();
} catch {}
try {
  window.addEventListener('klrab:slots:sanitized', __klrab_clearCalendarUI);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', __klrab_clearCalendarUI);
  } else {
    __klrab_clearCalendarUI();
  }
} catch {}