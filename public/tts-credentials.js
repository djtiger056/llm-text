(function (global) {
  'use strict';

  var CONSOLE_KEYS = 'llm-tts-endpoint-keys-v2';

  function defaultUrl(provider) {
    return provider === 'breeze' ? 'https://api.breeze.blue' : 'https://dashscope.aliyuncs.com';
  }

  function normalizeEndpoint(provider, value) {
    try {
      var url = new URL(String(value || '').trim() || defaultUrl(provider));
      var protocols = provider === 'breeze' ? ['http:', 'https:'] : ['http:', 'https:', 'ws:', 'wss:'];
      if (!protocols.includes(url.protocol) || url.username || url.password) return '';
      var path = url.pathname.replace(/\/+$/, '');
      if (provider === 'breeze') {
        if (/^(?:dashscope(?:-intl)?\.aliyuncs\.com|.+\.maas\.aliyuncs\.com)$/i.test(url.hostname)) return '';
        path = path.replace(/\/v1(?:\/(?:text-to-speech(?:\/.*)?|voices))?$/i, '');
      }
      return url.origin + path + (provider === 'breeze' ? '' : url.search);
    } catch (e) { return ''; }
  }

  function scope(provider, value) {
    var url = normalizeEndpoint(provider, value);
    return url ? JSON.stringify([provider, url]) : '';
  }

  function read(key) {
    try { return JSON.parse(localStorage.getItem(key)) || {}; }
    catch (e) { return {}; }
  }

  function consoleKey(config, provider) {
    var id = scope(provider, config.apiUrl);
    if (!id) return '';
    var key = read(CONSOLE_KEYS)[id];
    if (typeof key === 'string') return key;
    if (typeof config.apiKey === 'string') return config.apiKey.trim();
    // Legacy provider-only entries can be ambiguous for relays. The current official
    // configuration can still use its provider bucket until it is saved in v2.
    if (normalizeEndpoint(provider, config.apiUrl) === defaultUrl(provider)) {
      var legacy = read('llm-tts-keys-v1')[provider];
      if (typeof legacy === 'string') return legacy.trim();
    }
    return '';
  }

  function saveConsoleKey(id, key) {
    if (!id) return;
    var keys = read(CONSOLE_KEYS);
    if (keys[id] === key) return;
    delete keys[id];
    keys[id] = key;
    try { localStorage.setItem(CONSOLE_KEYS, JSON.stringify(Object.fromEntries(Object.entries(keys).slice(-30)))); }
    catch (e) { /* Private browsing still allows using the current field value. */ }
  }

  function scopedConsoleKey(id) {
    var key = id && read(CONSOLE_KEYS)[id];
    return typeof key === 'string' ? key : '';
  }

  global.TtsCredentials = { defaultUrl, normalizeEndpoint, scope, consoleKey, saveConsoleKey, scopedConsoleKey };
})(window);
