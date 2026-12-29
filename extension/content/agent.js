// Page agent. Injected on demand into the top frame of a tab. Runs in the
// extension's isolated content-script world, so page scripts can't see or
// tamper with it, though it shares the page's DOM.
//
// Each element the agent reports gets a short ref ("e12"). Refs are stable:
// the same element keeps the same ref for as long as it stays in the page.

(() => {
  if (window.__fmbAgent) return;

  const refToEl = new Map(); // "e12" -> WeakRef<Element>
  const elToRef = new WeakMap(); // Element -> "e12"
  let nextRef = 1;

  class AgentError extends Error {
    constructor(message, code) {
      super(message);
      this.code = code;
    }
  }

  const INTERACTIVE = [
    'a[href]',
    'button',
    'input:not([type=hidden])',
    'select',
    'textarea',
    'summary',
    '[contenteditable=""]',
    '[contenteditable=true]',
    '[role=button]',
    '[role=link]',
    '[role=checkbox]',
    '[role=radio]',
    '[role=switch]',
    '[role=tab]',
    '[role=menuitem]',
    '[role=option]',
    '[role=combobox]',
    '[role=textbox]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  // ------------------------------------------------------------ utilities

  const clean = (s, max = 100) => {
    const t = (s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  };

  function refFor(el) {
    let ref = elToRef.get(el);
    if (!ref) {
      ref = `e${nextRef++}`;
      elToRef.set(el, ref);
      refToEl.set(ref, new WeakRef(el));
    }
    return ref;
  }

  function elFor(ref) {
    const el = refToEl.get(ref)?.deref();
    if (!el || !el.isConnected) {
      throw new AgentError(`Element ${ref} is no longer on the page. Call read_page again for fresh refs.`, 'STALE_REF');
    }
    return el;
  }

  function isVisible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    return el.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true;
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }

  // "Show password" buttons turn password fields into text fields, so
  // remember every field that has been a password.
  const passwords = new WeakSet();
  const SENSITIVE_AUTOCOMPLETE = /\b(cc-(number|csc|exp)|one-time-code|(current|new)-password)/;
  const SENSITIVE_NAME =
    /pass(word|code|phrase|wd)|\bpwd\b|\bpin\b|cvv|cvc|\bcsc\b|security.?code|card.?(num|no\b)|\bssn\b|social.?security|\botp\b|one.?time.?(code|pass)|\b2fa\b|api.?key|secret|(seed|recovery).?(phrase|code)/i;

  function isSensitive(el) {
    if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return false;
    if (el.type === 'password') passwords.add(el);
    if (passwords.has(el)) return true;
    if (['checkbox', 'radio', 'button', 'submit', 'reset', 'search'].includes(el.type)) return false;
    if (SENSITIVE_AUTOCOMPLETE.test((el.getAttribute('autocomplete') || '').toLowerCase())) return true;
    return [el.name, el.id, labelOf(el), el.getAttribute('placeholder')].some((s) => SENSITIVE_NAME.test(s || ''));
  }

  function labelOf(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText ?? '')
        .join(' ');
      if (text.trim()) return clean(text);
    }
    if (el.labels?.length) return clean([...el.labels].map((l) => l.innerText).join(' '));
    const tag = el.tagName;
    if (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type)) return clean(el.value);
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      const text = clean(el.innerText);
      if (text) return text;
    }
    const alt = el.querySelector?.('img[alt]')?.alt;
    return clean(el.getAttribute('placeholder') || el.getAttribute('title') || alt || el.getAttribute('name') || '');
  }

  function roleOf(el) {
    const role = el.getAttribute('role');
    if (role) return role;
    switch (el.tagName) {
      case 'A':
        return 'link';
      case 'BUTTON':
      case 'SUMMARY':
        return 'button';
      case 'SELECT':
        return 'select';
      case 'TEXTAREA':
        return 'textbox';
      case 'INPUT': {
        const t = el.type;
        if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
        if (t === 'checkbox' || t === 'radio' || t === 'range' || t === 'file') return t;
        return `textbox(${t})`;
      }
      default:
        return el.isContentEditable ? 'editable' : el.tagName.toLowerCase();
    }
  }

  function refuseIfSensitive(el) {
    if (!isSensitive(el)) return;
    throw new AgentError(
      'Refusing to fill in what looks like a password, payment-card, one-time-code or other secret field. Please do that yourself.',
      'SENSITIVE_FIELD',
    );
  }

  function describe(el) {
    const parts = [`[${refFor(el)}]`, roleOf(el)];
    const label = labelOf(el);
    if (label) parts.push(JSON.stringify(label));
    if (el.tagName === 'A') {
      const href = el.getAttribute('href');
      if (href && !href.startsWith('javascript:')) parts.push(`→ ${clean(href, 80)}`);
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (el.type === 'checkbox' || el.type === 'radio') parts.push(el.checked ? 'checked' : 'unchecked');
      else if (isSensitive(el)) parts.push(el.value ? 'value=(hidden)' : '');
      else if (el.value) parts.push(`value=${JSON.stringify(clean(el.value, 60))}`);
    }
    if (el.tagName === 'SELECT') {
      const hide = isSensitive(el);
      const opts = [...el.options].slice(0, 25).map((o) => (o.selected && !hide ? `*${clean(o.text, 40)}` : clean(o.text, 40)));
      parts.push(`options=[${opts.join(' | ')}${el.options.length > 25 ? ' | …' : ''}]`);
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') parts.push('(disabled)');
    return parts.filter(Boolean).join(' ');
  }

  function center(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  function mouse(el, type, x, y) {
    const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
    el.dispatchEvent(
      new Ctor(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, view: window }),
    );
  }

  function setNativeValue(el, value) {
    // Use the prototype's setter rather than the element's own property so
    // frameworks that wrap `value` (React, for one) notice the change.
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  }

  function header() {
    return `${document.title}\n${location.href}\nViewport ${innerWidth}x${innerHeight}, scrolled to y=${Math.round(scrollY)} of ${document.documentElement.scrollHeight}`;
  }

  // ------------------------------------------------------------ operations

  const ops = {
    pageInfo() {
      return {
        title: document.title,
        url: location.href,
        viewportWidth: innerWidth,
        viewportHeight: innerHeight,
        devicePixelRatio,
        scrollY: Math.round(scrollY),
      };
    },

    readPage({ mode = 'interactive', query, viewportOnly = false, maxChars = 20000 }) {
      for (const el of document.querySelectorAll('input[type=password]')) passwords.add(el);
      const sections = [header()];

      if (mode === 'interactive' || mode === 'both') {
        const q = query?.toLowerCase();
        const lines = [];
        for (const el of document.querySelectorAll(INTERACTIVE)) {
          if (!isVisible(el)) continue;
          if (viewportOnly && !inViewport(el)) continue;
          const line = describe(el);
          if (q && !line.toLowerCase().includes(q)) continue;
          lines.push(line);
        }
        sections.push(`\nInteractive elements (${lines.length}):\n${lines.join('\n') || '(none)'}`);
      }

      if (mode === 'text' || mode === 'both') {
        const text = (document.body?.innerText ?? '').replace(/\n{3,}/g, '\n\n').trim();
        sections.push(`\nText:\n${text}`);
      }

      let out = sections.join('\n');
      if (out.length > maxChars) out = `${out.slice(0, maxChars)}\n… [truncated at ${maxChars} characters]`;
      return out;
    },

    click({ ref, x, y }) {
      let el;
      if (ref) {
        el = elFor(ref);
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        ({ x, y } = center(el));
      } else {
        el = document.elementFromPoint(x, y);
        if (!el) throw new AgentError(`Nothing at (${x}, ${y}); it may be off screen.`, 'NO_ELEMENT');
      }
      if (el.disabled) throw new AgentError(`${describe(el)} is disabled.`, 'DISABLED');

      const desc = describe(el);
      mouse(el, 'pointerdown', x, y);
      mouse(el, 'mousedown', x, y);
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      mouse(el, 'pointerup', x, y);
      mouse(el, 'mouseup', x, y);
      el.click(); // fires "click" and the element's default action
      return desc;
    },

    type({ ref, text, clear = true, submit = false }) {
      const el = elFor(ref);
      refuseIfSensitive(el);
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.focus();

      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        const value = clear ? text : el.value + text;
        setNativeValue(el, value);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (el.isContentEditable) {
        // Select the target range ourselves: selectAll would grab the whole
        // page if the editable element doesn't have focus.
        const sel = getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        if (!clear) range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
        // execCommand keeps the editor's undo history and fires the events
        // rich-text editors expect, but it fails when the window isn't
        // focused. If so, edit the DOM directly and fire "input" ourselves.
        const before = el.textContent;
        const ok = document.execCommand('insertText', false, text);
        if (!ok || el.textContent === before) {
          range.deleteContents();
          const node = document.createTextNode(text);
          range.insertNode(node);
          range.setStartAfter(node);
          range.collapse(true);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        }
      } else {
        throw new AgentError(`${describe(el)} isn't a text field.`, 'NOT_EDITABLE');
      }

      if (submit) {
        if (el.form) el.form.requestSubmit();
        else ops.pressKey({ key: 'Enter' });
      }
      return describe(el);
    },

    selectOption({ ref, option }) {
      const el = elFor(ref);
      if (el.tagName !== 'SELECT') throw new AgentError(`${describe(el)} isn't a dropdown.`, 'NOT_SELECT');
      refuseIfSensitive(el);
      const want = option.trim().toLowerCase();
      const match =
        [...el.options].find((o) => o.value === option) ||
        [...el.options].find((o) => o.text.trim().toLowerCase() === want) ||
        [...el.options].find((o) => o.text.toLowerCase().includes(want));
      if (!match) {
        throw new AgentError(`No option matching "${option}". Options: ${[...el.options].map((o) => o.text).join(', ')}`, 'NO_OPTION');
      }
      el.value = match.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return `${describe(el)} → ${match.text}`;
    },

    pressKey({ key }) {
      const target = document.activeElement || document.body;
      const init = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true, composed: true };
      const proceed = target.dispatchEvent(new KeyboardEvent('keydown', init));
      if (key.length === 1) target.dispatchEvent(new KeyboardEvent('keypress', init));
      target.dispatchEvent(new KeyboardEvent('keyup', init));

      // Synthetic key events don't trigger browser default actions, so
      // emulate the most useful ones.
      if (proceed) {
        if (key === 'Enter' && target.form && target.tagName === 'INPUT') target.form.requestSubmit();
        else if (key === 'Enter' && (target.tagName === 'A' || target.tagName === 'BUTTON')) target.click();
        else if (key === 'Tab') {
          const focusable = [...document.querySelectorAll(INTERACTIVE)].filter((e) => isVisible(e) && !e.disabled);
          const i = focusable.indexOf(target);
          focusable[(i + 1) % focusable.length]?.focus();
        }
      }
      const now = document.activeElement;
      return `${key} → ${now && now !== document.body ? describe(now) : 'page'}`;
    },

    scroll({ direction, amount, ref }) {
      if (ref) {
        elFor(ref).scrollIntoView({ block: 'center', behavior: 'instant' });
      } else {
        const step = amount ?? Math.round(innerHeight * 0.8);
        const max = document.documentElement.scrollHeight;
        if (direction === 'up') scrollBy({ top: -step, behavior: 'instant' });
        else if (direction === 'down' || !direction) scrollBy({ top: step, behavior: 'instant' });
        else if (direction === 'top') scrollTo({ top: 0, behavior: 'instant' });
        else if (direction === 'bottom') scrollTo({ top: max, behavior: 'instant' });
      }
      return {
        scrollY: Math.round(scrollY),
        scrollHeight: document.documentElement.scrollHeight,
        viewportHeight: innerHeight,
        atBottom: Math.ceil(scrollY + innerHeight) >= document.documentElement.scrollHeight,
      };
    },

    hasText({ text }) {
      return (document.body?.innerText ?? '').toLowerCase().includes(text.toLowerCase());
    },

    consoleLogs({ level = 'all', clear = false }) {
      const buf = window.__fmbConsole;
      if (!buf) {
        return {
          entries: [],
          note: 'No console capture on this page. Pages loaded before the bridge connected need a reload.',
        };
      }
      const entries = level === 'all' ? [...buf.entries] : buf.entries.filter((e) => e.level === level);
      if (clear) buf.entries.length = 0;
      return { entries, dropped: buf.dropped };
    },
  };

  window.__fmbAgent = {
    // Returns a plain value, or { __error, code } so error details survive
    // the trip back through tabs.executeScript.
    run(op, args) {
      try {
        if (!Object.hasOwn(ops, op)) throw new AgentError(`Unknown operation ${op}`, 'UNKNOWN_OP');
        return ops[op](args ?? {});
      } catch (err) {
        return { __error: err.message, code: err.code || 'PAGE_ERROR' };
      }
    },
  };
})();
