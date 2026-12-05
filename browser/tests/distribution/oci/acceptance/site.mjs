import {readFileSync} from 'node:fs';

export const origin = 'https://wesnoth.monterrosa-audio.com';
// Live checks still verify every HTML byte, including the gateway's maintenance banner.
export function servedShell(bytes, status = {}) {
  const script = readFileSync(new URL('../maintenance-notice.js',import.meta.url),'utf8');
  if (status.assetBase) {
    const expected = `/assets-${status.release.slice(-12)}/`;
    if (status.assetBase !== expected || !/^\/assets-[a-f0-9]{12}\/$/.test(expected)) throw Error('Unexpected asset prefix');
    bytes = Buffer.from(bytes.toString().replace('<head>',`<head><base href="${expected}">`));
  }
  const end = bytes.lastIndexOf('</body>');
  const at = end < 0 ? bytes.length : end;
  return Buffer.concat([bytes.subarray(0,at),Buffer.from(`<script>${script}</script>`),bytes.subarray(at)]);
}
