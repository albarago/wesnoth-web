(() => {
  if (document.getElementById('wesnoth-maintenance-notice')) return;
  // During a side-by-side browser rollout the previous gateway can still own live
  // multiplayer connections. Its replacement can publish the notice as a static file.
  const noticeFile = document.currentScript?.dataset.noticeFile;
  const banner = document.createElement('aside');
  banner.id = 'wesnoth-maintenance-notice';
  banner.hidden = true;
  banner.setAttribute('aria-label', 'Scheduled game update');
  banner.style.cssText = 'position:fixed;z-index:2147483647;top:max(.5rem,env(safe-area-inset-top));left:50%;transform:translateX(-50%);width:max-content;max-width:92%;box-sizing:border-box;padding:.5rem .85rem;background:#191d24;color:#f5e6c5;border:1px solid #b59a5d;box-shadow:0 2px 8px #0009;font:1rem/1.35 system-ui;pointer-events:none';
  const instruction = document.createElement('span');
  instruction.setAttribute('role', 'status');
  const time = document.createElement('strong');
  time.setAttribute('role', 'timer');
  banner.append(instruction, time);
  function place() {
    (document.fullscreenElement || document.body).append(banner);
  }
  place();
  document.addEventListener('fullscreenchange', place);
  let deadline = 0;
  let tick;
  let poll;
  let fetching = false;
  const overlay = document.getElementById('loading-overlay');
  const loadingStatus = document.querySelector('#loading-panel .loading-status');
  const facts = document.createElement('dl');
  const row = (label, value) => {
    const term = document.createElement('dt');
    const detail = document.createElement('dd');
    term.textContent = label;
    detail.textContent = value;
    facts.append(term, detail);
    return detail;
  };
  const presence = row('Online now', 'Checking…');
  presence.title = 'Each connected game tab counts once, including yours once connected. Includes menus, single-player and multiplayer.';
  const version = row('Game version', 'Checking…');
  const updated = row('Client updated', 'Checking…');
  facts.id = 'loading-server-info';
  if (loadingStatus) {
    const style = document.createElement('style');
    style.textContent = `
      #loading-server-info {
        display:grid; grid-template-columns:auto 1fr; gap:3px 10px; align-items:baseline;
        margin:10px 0 0; padding:8px 0 0; border-top:1px solid #79684d;
        font:13px/1.35 system-ui,sans-serif; font-variant-numeric:tabular-nums;
      }
      #loading-server-info dt { color:#d6bc87; }
      #loading-server-info dd { margin:0; text-align:end; overflow-wrap:anywhere; color:#f7eddc; }
      #loading-overlay.session-end #loading-server-info,
      #loading-overlay[data-stage="error"] #loading-server-info { display:none; }
      @media (max-height:430px) {
        #loading-server-info { margin-top:5px; padding-top:5px; gap:1px 8px; font-size:12px; }
      }
    `;
    document.head.append(style);
    loadingStatus.after(facts);
  }
  // A new release can go live while an older tab is still downloading its pinned assets.
  const shellBuild = document.querySelector('base[href]')?.getAttribute('href')?.match(/^\/assets-([a-f0-9]{12})\/$/)?.[1];
  function showServerInfo(status) {
    if (!loadingStatus || !overlay || overlay.dataset.stage === 'ready' || overlay.classList.contains('session-end')) return;
    const tabs = status?.connectedTabs;
    presence.textContent = Number.isSafeInteger(tabs) && tabs >= 0
      ? `${tabs} connected game ${tabs === 1 ? 'tab' : 'tabs'}` : 'Unavailable';
    if (shellBuild && !status?.release?.endsWith(`-${shellBuild}`)) {
      if (version.textContent === 'Checking…') version.textContent = 'Unavailable';
      if (updated.textContent === 'Checking…') updated.textContent = 'Unavailable';
      return;
    }
    if (status?.gameVersion) version.textContent = status.gameVersion;
    else if (version.textContent === 'Checking…') version.textContent = 'Unavailable';
    const date = typeof status?.clientUpdatedAt === 'string' ? new Date(status.clientUpdatedAt) : null;
    if (date && Number.isFinite(date.getTime())) {
      const time = document.createElement('time');
      time.dateTime = date.toISOString();
      time.textContent = date.toLocaleString(undefined, {
        year:'numeric', month:'short', day:'numeric', hour:'numeric', minute:'2-digit', timeZoneName:'short'
      });
      updated.replaceChildren(time);
    } else if (updated.textContent === 'Checking…') {
      updated.textContent = 'Unavailable';
    }
  }
  function draw() {
    const seconds = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
    const message = seconds ? 'An update is scheduled. Please save your game and quit when ready. Time remaining ' :
      'The update is waiting. Please save your game and quit when ready.';
    if (instruction.textContent !== message) instruction.textContent = message;
    time.textContent = seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '';
    banner.hidden = false;
  }
  async function refresh() {
    if (fetching) return;
    fetching = true;
    clearTimeout(poll);
    try {
      const response = await fetch('/maintenance/status', {cache: 'no-store', signal: AbortSignal.timeout(5000)});
      if (!response.ok) {
        showServerInfo(null);
        return;
      }
      let status = await response.json();
      showServerInfo(status);
      if (noticeFile && !Number.isFinite(status.noticeRemainingMs)) {
        const file = await fetch(noticeFile, {cache: 'no-store', signal: AbortSignal.timeout(5000)});
        if (file.ok) {
          const {deadline} = await file.json();
          const serverTime = Date.parse(file.headers.get('Date'));
          if (Number.isSafeInteger(deadline) && Number.isFinite(serverTime)) {
            status = {noticeRemainingMs: Math.max(0, deadline - serverTime)};
          }
        }
      }
      clearInterval(tick);
      if (Number.isFinite(status.noticeRemainingMs) && status.noticeRemainingMs >= 0) {
        deadline = performance.now() + status.noticeRemainingMs;
        draw();
        tick = setInterval(draw, 1000);
      } else {
        banner.hidden = true;
      }
    } catch { showServerInfo(null); /* Keep the last known maintenance deadline. */ }
    finally {
      fetching = false;
      poll = setTimeout(refresh, 10000);
    }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  window.addEventListener('pageshow', refresh);
  refresh();
})();
