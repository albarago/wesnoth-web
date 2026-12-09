// Optional, first-party compatibility counts. Every navigation starts with reporting off.
(() => {
  const script = document.currentScript;
  const overlay = document.getElementById('loading-overlay');
  const game = window.Module;
  if (!script || !game || !overlay || navigator.webdriver || window.wesnothPrepareAcceptance) return;
  const build = script.dataset.build;
  const ua = navigator.userAgent;
  const system = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'ios'
    : /Android/.test(ua) ? 'android' : /CrOS/.test(ua) ? 'chromeos' : /Windows NT/.test(ua) ? 'windows'
    : /Macintosh/.test(ua) ? 'macos' : /Linux/.test(ua) ? 'linux' : 'other';
  let browser = 'other', major = 'unknown';
  for (const [family, pattern] of [['edge', /(?:Edg|EdgiOS|EdgA)\/(\d+)/], ['firefox', /(?:Firefox|FxiOS)\/(\d+)/],
    ['other', /(?:OPR|SamsungBrowser)\/(\d+)/], ['chrome', /(?:Chrome|CriOS)\/(\d+)/], ['safari', /Version\/(\d+)[^\n]*Safari\//]]) {
    const match = pattern.exec(ua);
    if (match) { browser = family; major = match[1]; break; }
  }
  const button = document.createElement('button');
  button.type = 'button'; button.textContent = 'Compatibility report';
  const footer = document.getElementById('loading-credits')?.parentElement;
  if (!footer) return;
  button.style.cssText = 'color:#f0dcae;background:#173137;border:1px solid #a48b56;padding:.4em .75em;cursor:pointer;font:inherit';
  footer.append(button);
  const dialog = document.createElement('dialog');
  dialog.style.cssText = 'max-width:min(28rem,85vw);max-height:80dvh;overflow:auto;color:#f1e7d0;background:#191e25;border:1px solid #a48b56;padding:1.25rem;font:1rem/1.45 system-ui';
  dialog.setAttribute('aria-labelledby', 'compat-title');
  dialog.innerHTML = '<form method="dialog"><strong id="compat-title">Share a compatibility report?</strong><p>For this game launch, Wesnoth can count your browser family and major version, operating system, game build, and whether the menu opened, the game quit, or an error occurred.</p><p>Only daily totals are stored. Reports have no player or device ID and include no game content or error text.</p><label hidden><input type="checkbox"> I confirm this Mac has Apple silicon.</label><p><button value="share">Share counts this launch</button> <button value="cancel" autofocus>Cancel</button></p></form>';
  document.body.append(dialog);
  const chipInput = dialog.querySelector('input'); chipInput.parentElement.hidden = system !== 'macos';
  let enabled = false, chip = 'unknown', ready = false, aborted = false;
  const seen = new Set(), sent = new Set();
  function report(event) {
    seen.add(event);
    if (!enabled || sent.has(event) || window.wesnothPrepareAcceptance) return;
    sent.add(event);
    fetch('/maintenance/compatibility', { method: 'POST', mode:'same-origin', credentials:'same-origin', referrerPolicy:'no-referrer',
      keepalive:true, headers:{'X-Wesnoth-Build':build, 'X-Wesnoth-Browser':browser, 'X-Wesnoth-Major':major,
        'X-Wesnoth-System':system, 'X-Wesnoth-Chip':chip, 'X-Wesnoth-Event':event} }).catch(() => {});
  }
  button.addEventListener('click', () => {
    if (enabled) { enabled = false; button.disabled = true; button.textContent = 'Reporting stopped'; return; }
    dialog.returnValue = 'cancel'; dialog.showModal();
  });
  dialog.addEventListener('close', () => {
    if (dialog.returnValue !== 'share') return;
    chip = system === 'macos' && chipInput.checked ? 'apple-silicon-self-reported' : 'unknown';
    enabled = true; button.textContent = 'Stop sharing counts';
    report('opt_in'); for (const event of seen) report(event);
  });
  const abort = game.onAbort;
  game.onAbort = function (...args) {
    aborted = true; report('runtime_abort');
    return abort?.apply(this, args);
  };
  function wasmTrap(error) {
    if (!aborted && globalThis.WebAssembly?.RuntimeError && error instanceof WebAssembly.RuntimeError) report('wasm_trap');
  }
  window.addEventListener('error', event => wasmTrap(event.error));
  window.addEventListener('unhandledrejection', event => wasmTrap(event.reason));
  function stage(name) {
    switch (name) {
      case 'ready': ready = true; report('menu_ready'); break;
      case 'stopped': report('clean_quit'); break;
      case 'save-error': report('save_failure'); break;
      case 'error':
        if (!aborted) report(typeof globalThis.WebAssembly?.Suspending !== 'function' || typeof globalThis.WebAssembly?.promising !== 'function'
          ? 'unsupported_jspi' : ready ? 'runtime_failure' : 'startup_failure');
    }
  }
  new MutationObserver(records => {
    for (const mutation of records) stage(mutation.oldValue);
    stage(overlay.dataset.stage);
  }).observe(overlay, { attributes:true, attributeFilter:['data-stage'], attributeOldValue:true });
  stage(overlay.dataset.stage);
  button.click();
})();
