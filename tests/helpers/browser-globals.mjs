// =============================================================================
// Minimal browser globals for Node (docs/CHANGE_PLAN.md — PR1)
//
// config.js, api.js, client.js and dashboard.js are browser modules: they read
// localStorage, sessionStorage, window and document at load time. This helper
// installs just enough of those to let Node import them, with no dependency.
//
// It is a test double, not a DOM: elements are inert stubs that record writes,
// and document.addEventListener only records listeners. It proves a module
// still loads and wires itself up; it does not render anything.
// =============================================================================

function createStorage() {
  const map = new Map();
  return {
    getItem(key) { return map.has(String(key)) ? map.get(String(key)) : null; },
    setItem(key, value) { map.set(String(key), String(value)); },
    removeItem(key) { map.delete(String(key)); },
    clear() { map.clear(); },
    key(index) { return [...map.keys()][index] ?? null; },
    get length() { return map.size; }
  };
}

export function createStubElement(tag = 'div') {
  const element = {
    tagName: String(tag).toUpperCase(),
    id: '',
    className: '',
    textContent: '',
    innerHTML: '',
    innerText: '',
    value: '',
    href: '',
    src: '',
    title: '',
    placeholder: '',
    disabled: false,
    checked: false,
    hidden: false,
    offsetTop: 0,
    offsetLeft: 0,
    offsetHeight: 0,
    offsetWidth: 0,
    scrollHeight: 0,
    style: {},
    dataset: {},
    children: [],
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() { return false; },
      replace() {}
    },
    appendChild(child) { element.children.push(child); return child; },
    removeChild() {},
    replaceChildren() {},
    remove() {},
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
    hasAttribute() { return false; },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    querySelector() { return createStubElement(); },
    querySelectorAll() { return []; },
    closest() { return createStubElement(); },
    insertAdjacentHTML() {},
    focus() {},
    blur() {},
    click() {},
    scrollIntoView() {},
    reset() {},
    submit() {},
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }; }
  };
  return element;
}

export function installBrowserGlobals(options = {}) {
  const localStorage = createStorage();
  const sessionStorage = createStorage();
  const listeners = [];
  const elements = new Map();
  const search = options.search ?? '';

  const document = {
    readyState: 'loading',
    title: '',
    cookie: '',
    body: createStubElement('body'),
    head: createStubElement('head'),
    documentElement: createStubElement('html'),
    getElementById(id) {
      const key = String(id);
      if (!elements.has(key)) {
        const element = createStubElement();
        element.id = key;
        elements.set(key, element);
      }
      return elements.get(key);
    },
    querySelector() { return createStubElement(); },
    querySelectorAll() { return []; },
    createElement(tag) { return createStubElement(tag); },
    createElementNS(_ns, tag) { return createStubElement(tag); },
    createTextNode(text) { return { textContent: String(text) }; },
    addEventListener(type, handler) { listeners.push({ type, handler, target: 'document' }); },
    removeEventListener() {},
    dispatchEvent() { return true; }
  };

  const window = {
    location: {
      search,
      hash: '',
      href: 'https://example.test/index.html',
      origin: 'https://example.test',
      pathname: '/index.html',
      assign() {},
      replace() {},
      reload() {}
    },
    innerWidth: 390,
    innerHeight: 844,
    devicePixelRatio: 1,
    localStorage,
    sessionStorage,
    document,
    navigator: { userAgent: 'node-test', language: 'ar-EG', languages: ['ar-EG'] },
    scrollTo() {},
    scrollBy() {},
    matchMedia() {
      return { matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} };
    },
    addEventListener(type, handler) { listeners.push({ type, handler, target: 'window' }); },
    removeEventListener() {},
    getComputedStyle() { return { getPropertyValue() { return ''; } }; },
    requestAnimationFrame(callback) { return setTimeout(callback, 0); },
    cancelAnimationFrame(id) { clearTimeout(id); },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  };

  const install = (name, value) => {
    try {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    } catch {
      // Some Node versions expose read-only globals; ignore and keep going.
    }
  };

  install('window', window);
  install('document', document);
  install('localStorage', localStorage);
  install('sessionStorage', sessionStorage);
  install('navigator', window.navigator);
  install('location', window.location);
  install('HTMLElement', class HTMLElement {});
  install('CustomEvent', class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } });
  install('matchMedia', window.matchMedia);
  install('requestAnimationFrame', window.requestAnimationFrame);
  install('cancelAnimationFrame', window.cancelAnimationFrame);
  install('alert', () => {});
  install('confirm', () => true);
  install('prompt', () => null);

  return { window, document, localStorage, sessionStorage, listeners, elements };
}

export function resetBrowserGlobals() {
  globalThis.localStorage?.clear?.();
  globalThis.sessionStorage?.clear?.();
}
