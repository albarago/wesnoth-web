async function getRelease(path) {
  const response = await fetch(path, {cache: 'no-store'});
  if (!response.ok) return undefined;
  return response.json();
}

getRelease('/maintenance/status').then(release => {
  if (typeof release?.gameVersion === 'string' && /^\d+\.\d+\.\d+$/.test(release.gameVersion)) {
    document.querySelector('#stable-version').textContent = release.gameVersion;
  }
}).catch(() => {});

getRelease('/development/release.json').then(release => {
  if (typeof release?.gameVersion === 'string' && /^1\.19\.\d+$/.test(release.gameVersion)) {
    document.querySelector('#development-version').textContent = release.gameVersion;
    const card = document.querySelector('#development');
    card.dataset.state = 'ready';
    card.querySelector('a').hidden = false;
  }
}).catch(() => {});
