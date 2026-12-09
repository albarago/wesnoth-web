async function getRelease(path) {
  const response = await fetch(path, {cache: 'no-store', signal: AbortSignal.timeout(8000)});
  if (response.status === 404) return undefined;
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  return response.json();
}

getRelease('/maintenance/status').then(release => {
  if (typeof release?.gameVersion === 'string' && /^\d+\.\d+\.\d+$/.test(release.gameVersion)) {
    document.querySelector('#stable-version').textContent = release.gameVersion;
  }
}).catch(() => {});

const card = document.querySelector('#development');
const play = card.querySelector('a');
const retry = document.querySelector('#retry-development');
const status = document.querySelector('#development-status');
let checking = false;

async function checkDevelopment() {
  if (checking) return;
  checking = true;
  retry.disabled = true;
  try {
    const release = await getRelease('/development/release.json');
    if (release && !/^1\.19\.\d+$/.test(release.gameVersion)) throw Error('Unexpected release');
    if (release) document.querySelector('#development-version').textContent = release.gameVersion;
    card.dataset.state = release ? 'ready' : 'pending';
    play.hidden = !release;
    retry.hidden = Boolean(release);
    if (!release) status.textContent = 'Development build is being prepared.';
  } catch {
    if (play.hidden) {
      status.textContent = 'Could not check the development version.';
      retry.hidden = false;
    }
  } finally {
    checking = false;
    retry.disabled = false;
  }
}
retry.addEventListener('click', checkDevelopment);
window.addEventListener('online', checkDevelopment);
window.addEventListener('pageshow', checkDevelopment);
checkDevelopment();
