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
    '[contenteditable="plaintext-only"]',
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

  /** The element's shadow root, where web components keep their contents. */
  const shadowOf = (el) => el.openOrClosedShadowRoot ?? null;

  /** Every element under `root`, including those inside web components. */
  function* deepElements(root = document) {
    for (const el of root.querySelectorAll('*')) {
      yield el;
      const shadow = shadowOf(el);
      if (shadow) yield* deepElements(shadow);
    }
  }

  function deepQuery(selector) {
    const found = [];
    for (const el of deepElements()) if (el.matches(selector)) found.push(el);
    return found;
  }

  function deepActiveElement() {
    let el = document.activeElement;
    for (let inner; el && (inner = shadowOf(el)?.activeElement); ) el = inner;
    return el;
  }

  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    for (let shadow; el && (shadow = shadowOf(el)); ) {
      const inner = shadow.elementFromPoint(x, y);
      if (!inner || inner === el || inner.getRootNode() !== shadow) break;
      el = inner;
    }
    return el;
  }

  /** The page's readable text. innerText leaves out web components' own text. */
  function pageText() {
    const parts = [document.body?.innerText ?? ''];
    const skip = ['STYLE', 'SCRIPT', 'TEMPLATE', 'NOSCRIPT'];
    const rendered = (el) => el.checkVisibility() || getComputedStyle(el).display === 'contents';
    for (const host of deepElements()) {
      const shadow = shadowOf(host);
      if (!shadow || !rendered(host)) continue;
      for (const node of shadow.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) parts.push(node.data.trim());
        else if (node.nodeType === Node.ELEMENT_NODE && !skip.includes(node.tagName) && rendered(node)) parts.push(node.innerText ?? '');
      }
    }
    return parts.filter((t) => t.trim()).join('\n');
  }

  function isVisible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    return el.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true;
  }

  /**
   * What the user sees of an element, or null. Sites often hide the real
   * checkbox or radio button and style its label instead.
   */
  function visiblePart(el) {
    if (isVisible(el)) return el;
    if (el.tagName !== 'INPUT' || !['checkbox', 'radio'].includes(el.type)) return null;
    return [...(el.labels ?? [])].find(isVisible) ?? null;
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }

  /** Whether a form control, or the one `el` is part of, is disabled (perhaps by its fieldset). */
  function isDisabled(el) {
    return el.closest('button, input, select, textarea')?.matches(':disabled') ?? false;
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
    const names = [el.name, el.id, labelOf(el), el.getAttribute('placeholder')];
    // Web components often carry the name and label on the outer element.
    const host = el.getRootNode().host;
    if (host) {
      if (SENSITIVE_AUTOCOMPLETE.test((host.getAttribute('autocomplete') || '').toLowerCase())) return true;
      names.push(...['name', 'id', 'label', 'aria-label', 'placeholder'].map((a) => host.getAttribute(a)));
    }
    return names.some((s) => SENSITIVE_NAME.test(s || ''));
  }

  function labelOf(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => el.getRootNode().getElementById?.(id)?.innerText ?? '')
        .join(' ');
      if (text.trim()) return clean(text);
    }
    if (el.labels?.length) return clean([...el.labels].map((l) => l.innerText).join(' '));
    const tag = el.tagName;
    if (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type)) return clean(el.value);
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      const text = clean(el.innerText);
      if (text) return text;
      // Inside a web component, the text may come from the page through a slot.
      const slotted = [...el.querySelectorAll('slot')].flatMap((slot) => slot.assignedNodes({ flatten: true }));
      const slottedText = clean(slotted.map((n) => n.innerText ?? (n.nodeType === Node.TEXT_NODE ? n.data : '')).join(' '));
      if (slottedText) return slottedText;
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
        if (BUTTON_TYPES.includes(t)) return 'button';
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

  const ARIA_STATES = {
    'aria-checked': { true: 'checked', false: 'unchecked', mixed: 'partly checked' },
    'aria-expanded': { true: 'expanded', false: 'collapsed' },
    'aria-pressed': { true: 'pressed', false: 'not pressed', mixed: 'partly pressed' },
    'aria-selected': { true: 'selected' },
  };

  function ariaStates(el) {
    const states = Object.entries(ARIA_STATES).map(([attr, words]) => {
      const value = el.getAttribute(attr);
      return Object.hasOwn(words, value) ? words[value] : '';
    });
    if (el.tagName === 'SUMMARY' && el.parentElement?.tagName === 'DETAILS') states.push(el.parentElement.open ? 'expanded' : 'collapsed');
    return states;
  }

  const BUTTON_TYPES = ['button', 'submit', 'reset', 'image'];
  const isTextField = (el) =>
    el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && ![...BUTTON_TYPES, 'checkbox', 'radio', 'file'].includes(el.type));

  // Fields that silently drop text they can't use, and what they accept.
  const FORMATS = {
    number: 'a number such as 12.5',
    range: "a number within the slider's range",
    date: 'YYYY-MM-DD',
    time: 'HH:MM',
    'datetime-local': 'YYYY-MM-DDTHH:MM',
    month: 'YYYY-MM',
    week: 'YYYY-Www',
    color: '#rrggbb',
  };

  /** Whether a field with a fixed format took the value it was given. */
  function accepted(el, value) {
    if (!FORMATS[el.type]) return true;
    if (el.type === 'color') return el.value.toLowerCase() === value.trim().toLowerCase();
    if (el.type === 'range') return value.trim() !== '' && Number(el.value) === Number(value);
    return value === '' || el.value !== '';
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
    parts.push(...ariaStates(el));
    if (isDisabled(el) || el.getAttribute('aria-disabled') === 'true') parts.push('(disabled)');
    else if (el.readOnly && isTextField(el)) parts.push('(read-only)');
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

  function activate(el, x, y) {
    if (typeof el.click === 'function') el.click();
    else mouse(el, 'click', x, y); // SVG elements, such as icons, have no click()
  }

  /**
   * Submit a form as pressing Enter in it does: by its first submit button,
   * which some pages rely on. Returns why nothing was sent, or ''.
   */
  function submitForm(form) {
    const button = [...form.elements].find((e) => e.type === 'submit' && ['BUTTON', 'INPUT'].includes(e.tagName));
    if (button && isDisabled(button)) return ' (not submitted: the submit button is disabled)';
    let problem = '';
    if (!form.noValidate && !button?.formNoValidate) {
      const bad = [...form.elements].find((e) => e.willValidate && !e.validity.valid);
      if (bad) problem = ` (not submitted: ${describe(bad)} is missing or invalid)`;
    }
    if (button) button.click();
    else form.requestSubmit();
    return problem;
  }

  const MODIFIERS = {
    control: 'ctrlKey', ctrl: 'ctrlKey', shift: 'shiftKey', alt: 'altKey', option: 'altKey',
    meta: 'metaKey', cmd: 'metaKey', command: 'metaKey',
  };
  const PUNCTUATION = {
    '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', ';': 'Semicolon',
    "'": 'Quote', '`': 'Backquote', ',': 'Comma', '.': 'Period', '/': 'Slash', '+': 'Equal', '?': 'Slash',
  };

  /** Turn "Control+Shift+k" into the properties of a key event. */
  function parseKey(text) {
    // The key itself may be "+", as in "Control++".
    const [, prefix, name] = /^((?:[^+]+\+)*)(\+|[^+]+)$/.exec(text) ?? [];
    if (!name) throw new AgentError(`Can't make sense of the key "${text}".`, 'BAD_KEY');
    const init = {};
    for (const m of prefix.split('+').filter(Boolean)) {
      const flag = Object.hasOwn(MODIFIERS, m.toLowerCase()) && MODIFIERS[m.toLowerCase()];
      if (!flag) throw new AgentError(`"${m}" isn't a modifier key. Use Control, Shift, Alt or Meta.`, 'BAD_KEY');
      init[flag] = true;
    }
    let key = name === 'Space' ? ' ' : name;
    if (init.shiftKey && key.length === 1) key = key.toUpperCase();
    let code = key;
    if (key === ' ') code = 'Space';
    else if (/^[a-z]$/i.test(key)) code = `Key${key.toUpperCase()}`;
    else if (/^[0-9]$/.test(key)) code = `Digit${key}`;
    else if (key.length === 1) code = PUNCTUATION[key] ?? '';
    return { ...init, key, code };
  }

  /** The panel that scrolls in place of the page, as in many web apps. Null if the page itself scrolls. */
  function mainPanel() {
    const root = document.documentElement;
    const locked = [root, document.body].some((e) => e && ['hidden', 'clip'].includes(getComputedStyle(e).overflowY));
    if (!locked && root.scrollHeight > innerHeight + 1) return null;
    let best = null;
    let bestArea = 0;
    for (const el of deepElements()) {
      if (el === root || el === document.body || el.tagName === 'TEXTAREA' || el.scrollHeight <= el.clientHeight + 1) continue;
      const area = el.clientWidth * el.clientHeight;
      if (area > bestArea && ['auto', 'scroll'].includes(getComputedStyle(el).overflowY) && isVisible(el) && inViewport(el)) {
        best = el;
        bestArea = area;
      }
    }
    return best;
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
      for (const el of deepQuery('input[type=password]')) passwords.add(el);
      const sections = [header()];

      if (mode === 'interactive' || mode === 'both') {
        const q = query?.toLowerCase();
        const lines = [];
        for (const el of deepQuery(INTERACTIVE)) {
          const part = visiblePart(el);
          if (!part) continue;
          if (viewportOnly && !inViewport(part)) continue;
          const line = describe(el);
          if (q && !line.toLowerCase().includes(q)) continue;
          lines.push(line);
        }
        sections.push(`\nInteractive elements (${lines.length}):\n${lines.join('\n') || '(none)'}`);
      }

      if (mode === 'text' || mode === 'both') {
        const text = pageText().replace(/\n{3,}/g, '\n\n').trim();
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
        const part = visiblePart(el) ?? el;
        part.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        ({ x, y } = center(part));
      } else {
        el = deepElementFromPoint(x, y);
        if (!el) throw new AgentError(`Nothing at (${x}, ${y}); it may be off screen.`, 'NO_ELEMENT');
      }
      // Name the button or link that was hit rather than, say, the icon in it.
      const named = el.closest(INTERACTIVE) ?? el;
      if (isDisabled(el)) throw new AgentError(`${describe(named)} is disabled.`, 'DISABLED');

      const desc = describe(named);
      mouse(el, 'pointerdown', x, y);
      mouse(el, 'mousedown', x, y);
      if (typeof el.focus === 'function') el.focus({ preventScroll: true });
      mouse(el, 'pointerup', x, y);
      mouse(el, 'mouseup', x, y);
      activate(el, x, y); // fires "click" and the element's default action
      return desc;
    },

    type({ ref, text, clear = true, submit = false }) {
      const el = elFor(ref);
      refuseIfSensitive(el);
      if (isDisabled(el)) throw new AgentError(`${describe(el)} is disabled.`, 'DISABLED');
      if (isTextField(el) && el.readOnly) throw new AgentError(`${describe(el)} is read-only.`, 'READ_ONLY');
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.focus();

      if (isTextField(el)) {
        const before = el.value;
        const value = clear ? text : before + text;
        setNativeValue(el, value);
        if (!accepted(el, value)) {
          setNativeValue(el, before);
          throw new AgentError(`${describe(el)} doesn't accept ${JSON.stringify(clean(value))}. It needs ${FORMATS[el.type]}.`, 'INVALID_VALUE');
        }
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
        throw new AgentError(`${describe(el)} isn't a text field. Use click or select_option for other controls.`, 'NOT_EDITABLE');
      }

      let problem = '';
      if (submit) {
        if (el.form) problem = submitForm(el.form);
        else ops.pressKey({ key: 'Enter' });
      }
      return describe(el) + problem;
    },

    selectOption({ ref, option }) {
      const el = elFor(ref);
      if (el.tagName !== 'SELECT') throw new AgentError(`${describe(el)} isn't a dropdown.`, 'NOT_SELECT');
      refuseIfSensitive(el);
      if (isDisabled(el)) throw new AgentError(`${describe(el)} is disabled.`, 'DISABLED');
      const want = option.trim().toLowerCase();
      const usable = (o) => !o.disabled && !(o.parentElement?.tagName === 'OPTGROUP' && o.parentElement.disabled);
      const find = (options) =>
        options.find((o) => o.value === option) ||
        options.find((o) => o.text.trim().toLowerCase() === want) ||
        (want && options.find((o) => o.text.toLowerCase().includes(want)));
      const all = [...el.options];
      const match = find(all.filter(usable));
      if (!match) {
        if (find(all)) throw new AgentError(`The option matching "${option}" is disabled.`, 'DISABLED');
        throw new AgentError(`No option matching "${option}". Options: ${all.map((o) => o.text).join(', ')}`, 'NO_OPTION');
      }
      el.selectedIndex = match.index; // not by value, which several options may share
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return `${describe(el)} → ${match.text}`;
    },

    pressKey({ key: text }) {
      const target = deepActiveElement() || document.body;
      const init = { ...parseKey(text), bubbles: true, cancelable: true, composed: true };
      const { key } = init;
      const shortcut = init.ctrlKey || init.altKey || init.metaKey;
      const proceed = target.dispatchEvent(new KeyboardEvent('keydown', init));
      if (key.length === 1 && !shortcut) target.dispatchEvent(new KeyboardEvent('keypress', init));
      const released = target.dispatchEvent(new KeyboardEvent('keyup', init));

      // Synthetic key events don't trigger browser default actions, so
      // emulate the most useful ones.
      let problem = '';
      if (proceed && !shortcut && !isDisabled(target)) {
        const isInput = target.tagName === 'INPUT';
        const isButton = ['BUTTON', 'SUMMARY'].includes(target.tagName) || (isInput && BUTTON_TYPES.includes(target.type));
        if (key === 'Enter') {
          if (isButton || target.tagName === 'A') target.click();
          else if (isInput && target.form) problem = submitForm(target.form);
        } else if (key === ' ') {
          if (released && (isButton || (isInput && ['checkbox', 'radio'].includes(target.type)))) target.click();
        } else if (key === 'Tab') {
          const focusable = deepQuery(INTERACTIVE).filter((e) => visiblePart(e) && e.checkVisibility() && !isDisabled(e));
          const i = focusable.indexOf(target);
          const next = init.shiftKey ? (i > 0 ? i - 1 : focusable.length - 1) : (i + 1) % focusable.length;
          focusable[next]?.focus();
        }
      }
      const now = deepActiveElement();
      return `${text} → ${now && now !== document.body ? describe(now) : 'page'}${problem}`;
    },

    scroll({ direction, amount, ref }) {
      const panel = ref ? null : mainPanel();
      const scroller = panel ?? window;
      const box = panel ?? document.documentElement;
      if (ref) {
        const el = elFor(ref);
        (visiblePart(el) ?? el).scrollIntoView({ block: 'center', behavior: 'instant' });
      } else {
        const step = amount ?? Math.round((panel ? panel.clientHeight : innerHeight) * 0.8);
        if (direction === 'up') scroller.scrollBy({ top: -step, behavior: 'instant' });
        else if (direction === 'down' || !direction) scroller.scrollBy({ top: step, behavior: 'instant' });
        else if (direction === 'top') scroller.scrollTo({ top: 0, behavior: 'instant' });
        else if (direction === 'bottom') scroller.scrollTo({ top: box.scrollHeight, behavior: 'instant' });
      }
      const top = panel ? panel.scrollTop : scrollY;
      const height = panel ? panel.clientHeight : innerHeight;
      return {
        ...(panel ? { scrolled: "the page's main panel" } : {}),
        scrollY: Math.round(top),
        scrollHeight: box.scrollHeight,
        viewportHeight: height,
        atBottom: Math.ceil(top + height) >= box.scrollHeight,
      };
    },

    hasText({ text }) {
      return pageText().toLowerCase().includes(text.toLowerCase());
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
