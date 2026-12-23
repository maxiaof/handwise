// Eyes + overlay. This script never clicks or types: synthetic DOM events
// are untrusted (isTrusted=false) and cannot move the OS mouse. Real input
// comes from xdotool at the X11 layer; we only report what is on the page
// and draw where the agent cursor is.
(() => {
  const SELECTOR = [
    'a[href]', 'button', 'input', 'textarea', 'select', 'summary',
    '[role="button"]', '[role="link"]', '[role="textbox"]', '[role="checkbox"]',
    '[role="radio"]', '[role="tab"]', '[role="menuitem"]', '[contenteditable="true"]',
    '[onclick]',
  ].join(',');

  function roleOf(el) {
    if (el.getAttribute('role')) return el.getAttribute('role');
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'textarea' || el.isContentEditable) return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'input') {
      const type = (el.type || 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio') return type;
      if (type === 'submit' || type === 'button') return 'button';
      return 'textbox';
    }
    return tag;
  }

  // Sensitive fields: their VALUES must never be reported in observe
  // (they would flow to the main/planner model). Covers native inputs
  // AND custom editable widgets (contenteditable / role=textbox) whose
  // innerText is user data — a custom OTP/password control must not leak
  // through its text content (H7). Detection uses type, autocomplete,
  // inputmode, and name/id/placeholder/aria + ancestor label/form hints.
  const SENSITIVE_RE = /(password|passwd|pwd|one[-_ ]?time|otp|验证码|密码|secret|token|api[-_ ]?key|cvv|cvc|card[-_ ]?number|银行卡|身份证|id[-_ ]?card|ssn)/i;

  function isEditable(el) {
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'textarea') return true;
    if (tag === 'input') {
      return !['button', 'submit', 'reset', 'checkbox', 'radio', 'hidden', 'file', 'image']
        .includes((el.type || 'text').toLowerCase());
    }
    if (el.isContentEditable) return true;
    return (el.getAttribute && el.getAttribute('role')) === 'textbox';
  }

  function hintText(el) {
    const parts = [el.name, el.id, el.placeholder, el.title,
      el.getAttribute && el.getAttribute('aria-label'),
      el.getAttribute && el.getAttribute('aria-describedby'),
      el.getAttribute && el.getAttribute('data-testid')];
    // Ancestor context: wrapping <label>, form name/id/action, and any
    // ancestor aria-label (custom widgets often label the container).
    let node = el.parentElement;
    for (let depth = 0; node && depth < 5; depth++, node = node.parentElement) {
      const tag = (node.tagName || '').toLowerCase();
      if (tag === 'label') parts.push(node.innerText);
      if (tag === 'form') parts.push(node.name, node.id, node.getAttribute && node.getAttribute('aria-label'));
      if (node.getAttribute && node.getAttribute('aria-label')) {
        parts.push(node.getAttribute('aria-label'));
      }
    }
    return parts.filter(Boolean).join(' ');
  }

  function isSensitiveInput(el) {
    const tag = (el.tagName || '').toLowerCase();
    const type = (el.type || 'text').toLowerCase();
    if (tag === 'input' && ['password', 'hidden', 'file'].includes(type)) return true;
    const auto = (el.getAttribute && el.getAttribute('autocomplete')) || '';
    if (/(current-password|new-password|one-time-code|cc-|webauthn)/i.test(auto)) return true;
    if (!isEditable(el)) return false;
    const inputMode = (el.getAttribute && el.getAttribute('inputmode')) || el.inputMode || '';
    const hint = hintText(el);
    if (SENSITIVE_RE.test(hint)) return true;
    // Numeric one-time-code style widgets: inputmode numeric/decimal
    // plus a code-ish hint is already covered above; bare numeric fields
    // (quantity, price) are not automatically sensitive.
    if (/^(numeric|decimal)$/i.test(inputMode) && /(code|验证码|otp|pin)/i.test(hint)) return true;
    return false;
  }

  function nameOf(el) {
    // Editable elements: text content / value is user data, never a
    // label. Only explicit labelling attributes may name them.
    const tag = (el.tagName || '').toLowerCase();
    const type = (el.type || '').toLowerCase();
    if (isEditable(el)) {
      const raw = el.getAttribute('aria-label') || el.placeholder || el.title || '';
      return String(raw).replace(/\s+/g, ' ').trim().slice(0, 120);
    }
    const valueAsLabel = tag === 'input' && ['button', 'submit', 'reset'].includes(type)
      && !isSensitiveInput(el)
      ? el.value
      : '';
    const raw =
      el.getAttribute('aria-label') ||
      el.innerText ||
      valueAsLabel ||
      el.placeholder ||
      el.title ||
      el.alt ||
      '';
    return String(raw).replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  // DOM semantics reported with each element (submit/link/form
  // context), so the planner can tell what a click will do.
  function metaOf(el) {
    const tag = (el.tagName || '').toLowerCase();
    const type = (el.type || '').toLowerCase();
    const form = el.form || (el.closest ? el.closest('form') : null);
    const formAction = (el.getAttribute && el.getAttribute('formaction')) || '';
    let href = '';
    let topNavigation = false;
    if (tag === 'a') {
      href = el.href || '';
      const raw = el.getAttribute && el.getAttribute('href');
      topNavigation = !!raw && !raw.startsWith('#') && !/^javascript:/i.test(raw);
    }
    const isSubmit = !!formAction
      || (tag === 'button' && (type === 'submit' || type === '') && !!form)
      || (tag === 'input' && ['submit', 'image'].includes(type));
    // Form context: a form containing a password field is a
    // login/registration form; a search form is marked too.
    let formHasPassword = false;
    let formKind;
    if (form) {
      formHasPassword = !!(form.querySelector && form.querySelector('input[type="password"]'));
      if (formHasPassword) formKind = 'auth';
      else if (((form.getAttribute && form.getAttribute('role')) || '') === 'search'
        || (form.querySelector && form.querySelector('input[type="search"]'))) formKind = 'search';
    }
    return {
      tag, type: type || undefined,
      href: href ? href.slice(0, 500) : undefined,
      download: el.hasAttribute ? el.hasAttribute('download') : false,
      targetAttr: (el.getAttribute && el.getAttribute('target')) || undefined,
      topNavigation,
      inForm: !!form,
      formAction: formAction || undefined,
      formMethod: form ? (form.method || 'get') : undefined,
      isSubmit,
      formHasPassword: formHasPassword || undefined,
      formKind,
      sensitive: isSensitiveInput(el),
      editable: isEditable(el),
    };
  }

  // Non-sensitive element state so callers can verify typing/checkboxes
  // without receiving raw values: length + masked preview only.
  function stateOf(el) {
    const state = {};
    if (el.disabled !== undefined) state.disabled = !!el.disabled;
    if (el.checked !== undefined) state.checked = !!el.checked;
    if (el.selected !== undefined) state.selected = !!el.selected;
    if (isEditable(el)) {
      const sensitive = isSensitiveInput(el);
      const value = el.value !== undefined ? String(el.value) : String(el.innerText || '');
      state.hasValue = value.length > 0;
      if (!sensitive) {
        state.valueLength = value.length;
        state.valueMasked = value ? '•'.repeat(Math.min(value.length, 24)) : '';
      }
    }
    return state;
  }

  // Chromium can report outerWidth/outerHeight as 0 in some window states
  // (seen with a maximized undecorated window), which made chromeTop 0 and
  // screen coordinates land ~90px too high. The worker window is pinned to
  // the full display, so fall back to the screen size when outer* is 0.
  // devicePixelRatio (display scale × page zoom) converts CSS px from
  // getBoundingClientRect into physical screen pixels; inner* must be
  // scaled the same way before comparing with the physical outer size.
  function chromeOffset() {
    const dpr = window.devicePixelRatio || 1;
    const innerW = window.innerWidth * dpr;
    const innerH = window.innerHeight * dpr;
    const outerW = window.outerWidth || (window.screen && window.screen.width) || innerW;
    const outerH = window.outerHeight || (window.screen && window.screen.height) || innerH;
    return {
      top: Math.max(0, outerH - innerH),
      side: Math.max(0, (outerW - innerW) / 2),
      dpr,
    };
  }

  // Map viewport coordinates to X11 screen coordinates. The browser window
  // is maximized; chrome (tab strip + toolbar) sits above the viewport.
  function toScreen(rect) {
    const { top, side, dpr } = chromeOffset();
    return {
      x: Math.round(window.screenX + side + (rect.left + rect.width / 2) * dpr),
      y: Math.round(window.screenY + top + (rect.top + rect.height / 2) * dpr),
    };
  }

  // Visible page text summary for reporting tasks: heading hierarchy
  // first, then block text, de-duplicated and capped. Editable and
  // sensitive field values are user data and never included: block
  // elements inside an editable/sensitive container are skipped, and
  // the body-text fallback runs on a clone with form/editable nodes
  // removed. The text is untrusted page data (prompt-injection
  // surface); callers must treat it as data, not instructions.
  const MAX_TEXT_CHARS = 3000;
  function cleanLine(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }
  function pageText() {
    const lines = [];
    const seen = new Set();
    let total = 0;
    const push = (line) => {
      const text = cleanLine(line).slice(0, 500);
      if (!text || seen.has(text)) return false;
      seen.add(text);
      lines.push(text);
      total += text.length + 1;
      return total < MAX_TEXT_CHARS;
    };
    let scanned = 0;
    for (const el of document.querySelectorAll(
      'h1,h2,h3,h4,h5,h6,p,li,td,th,blockquote,pre,dt,dd,figcaption')) {
      if (++scanned > 800 || total >= MAX_TEXT_CHARS) break;
      if (el.closest && el.closest('input,textarea,select,[contenteditable="true"]')) continue;
      const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (rect && (rect.width < 2 || rect.height < 2)) continue;
      const tag = (el.tagName || '').toLowerCase();
      const prefix = /^h[1-6]$/.test(tag) ? '#'.repeat(Number(tag[1])) + ' ' : '';
      if (!push(prefix + (el.innerText || el.textContent || ''))) break;
    }
    if (total < 200 && document.body) {
      // Structured blocks were sparse (div-soup pages): fall back to
      // cleaned body text with form/editable/script nodes stripped.
      try {
        const clone = document.body.cloneNode(true);
        for (const n of clone.querySelectorAll(
          'input,textarea,select,[contenteditable="true"],script,style,noscript,svg')) {
          n.remove();
        }
        for (const line of String(clone.innerText || clone.textContent || '').split('\n')) {
          if (!push(line)) break;
        }
      } catch { /* text summary is best-effort */ }
    }
    return lines.join('\n').slice(0, MAX_TEXT_CHARS);
  }

  const MAX_SCANNED_NODES = 5000;
  // Live-binding registry (H5): each observe mints a nonce and keeps
  // element references so the driver can ask us to re-verify a target
  // (still connected/visible, current coords) immediately before input.
  let lastObserve = null; // {nonce, url, byRef: Map<localRef, el>}
  function observe() {
    const nonce = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    const byRef = new Map();
    const elements = [];
    const seen = new Set();
    let scanned = 0;
    let truncated = false;
    for (const el of document.querySelectorAll(SELECTOR)) {
      if (++scanned > MAX_SCANNED_NODES) { truncated = true; break; }
      if (seen.has(el)) continue;
      seen.add(el);
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      const localRef = 'e' + (elements.length + 1);
      byRef.set(localRef, el);
      elements.push({
        ref: localRef,
        role: roleOf(el),
        name: nameOf(el),
        ...metaOf(el),
        state: stateOf(el),
        bbox: {
          x: Math.round(rect.left), y: Math.round(rect.top),
          width: Math.round(rect.width), height: Math.round(rect.height),
        },
        screen: toScreen(rect),
      });
      if (elements.length >= 200) break;
    }
    // Quality signals so the agent loop can decide DOM vs screenshot:
    // canvas/video/iframe-heavy pages and near-empty DOM need vision.
    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
    let canvasCoverage = 0;
    const canvases = document.querySelectorAll('canvas');
    for (const c of canvases) {
      const r = c.getBoundingClientRect();
      canvasCoverage = Math.max(canvasCoverage, (r.width * r.height) / viewportArea);
    }
    // Iframes are NOT observed (all_frames:false): report coverage so
    // the model knows login/payment controls inside frames are
    // invisible to DOM observe and screenshot/human may be needed.
    const iframes = document.querySelectorAll('iframe');
    let iframeCoverage = 0;
    for (const f of iframes) {
      const r = f.getBoundingClientRect();
      iframeCoverage = Math.max(iframeCoverage, (r.width * r.height) / viewportArea);
    }
    const signals = {
      elementCount: elements.length,
      canvasCount: canvases.length,
      canvasCoverage: Math.round(canvasCoverage * 1000) / 1000,
      iframeCount: iframes.length,
      iframeCoverage: Math.round(iframeCoverage * 1000) / 1000,
      iframeObserved: false,
      videoCount: document.querySelectorAll('video').length,
      visibleTextLength: (document.body?.innerText || '').trim().length,
      hasPasswordField: !!document.querySelector('input[type="password"]'),
      // Only visible, relevant fields count (hidden honeypot/duplicate
      // inputs inflated this to 15 on search homepages).
      sensitiveFieldCount: elements.filter((e) => e.sensitive).length,
      truncated,
    };
    lastObserve = { nonce, url: location.href, byRef };
    return {
      url: location.href,
      title: document.title,
      nonce,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      elements,
      // Visible text summary (headings + body, capped, no field
      // values) so reporting tasks can read numbers/labels that are
      // not interactive elements. Untrusted page data.
      text: pageText(),
      signals,
    };
  }

  // Overlay cursor so a human watching via noVNC can see the agent move.
  let cursor = null;
  function drawCursor(screenX, screenY) {
    if (!cursor) {
      cursor = document.createElement('div');
      cursor.style.cssText =
        'position:fixed;z-index:2147483647;width:18px;height:18px;border-radius:50%;' +
        'border:2px solid #ff5722;background:rgba(255,87,34,.25);pointer-events:none;' +
        'transform:translate(-50%,-50%);transition:none;';
      document.documentElement.appendChild(cursor);
    }
    const { top, side, dpr } = chromeOffset();
    cursor.style.left = ((screenX - window.screenX - side) / dpr) + 'px';
    cursor.style.top = ((screenY - window.screenY - top) / dpr) + 'px';
  }

  // Re-verify an observed element right before input (H5): same nonce,
  // same URL, element still connected and visible; returns fresh coords
  // + metadata so the driver clicks what is actually there now.
  function verify(params) {
    if (!lastObserve || params.nonce !== lastObserve.nonce) {
      return { ok: false, reason: 'nonce-mismatch' };
    }
    if (location.href !== lastObserve.url) return { ok: false, reason: 'url-changed', url: location.href };
    const el = lastObserve.byRef.get(params.localRef);
    if (!el || !el.isConnected) return { ok: false, reason: 'element-gone' };
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return { ok: false, reason: 'element-hidden' };
    if (rect.bottom < 0 || rect.top > window.innerHeight) return { ok: false, reason: 'element-offscreen' };
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') {
      return { ok: false, reason: 'element-hidden' };
    }
    return {
      ok: true, url: location.href, title: document.title,
      name: nameOf(el), role: roleOf(el), ...metaOf(el), state: stateOf(el),
      screen: toScreen(rect),
      bbox: { x: Math.round(rect.left), y: Math.round(rect.top),
        width: Math.round(rect.width), height: Math.round(rect.height) },
    };
  }

  // Exposed for unit tests (harmless in-page; no page access to isolated world).
  globalThis.__cloudBrowserContent = { nameOf, isSensitiveInput, roleOf, isEditable, metaOf, stateOf, chromeOffset, toScreen, pageText };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.method === 'observe') {
      sendResponse(observe());
    } else if (msg.method === 'verify') {
      sendResponse(verify(msg.params || {}));
    } else if (msg.method === 'cursor') {
      drawCursor(msg.params.x, msg.params.y);
      sendResponse({ ok: true });
    }
    return false;
  });
})();
