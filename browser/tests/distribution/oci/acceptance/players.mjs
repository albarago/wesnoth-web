// 20 real logins and private application round trips, or up to 18 observers of the 2 UI test players.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {connect as tlsConnect} from 'node:tls';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {gzipSync, gunzipSync} from 'node:zlib';
import {setTimeout as sleep} from 'node:timers/promises';
import {createWebSocketStream, WebSocket} from '../../../../relay/node_modules/ws/wrapper.mjs';
import {fileURLToPath} from 'node:url';
import {origin} from './site.mjs';
const project = fileURLToPath(new URL('../../../../../', import.meta.url));
const relay = origin.replace('https:', 'wss:') + '/relay/127.0.0.1/15000';

const [netrc, countArg='20', mode] = process.argv.slice(2);
const development = process.argv.includes('--development');
const gameVersion = development ? '1.19.30' : '1.18.8';
const peerCheck = mode === '--peer-check';
const paired = mode === '--pairs' || peerCheck;
const game = paired ? null : mode;
const count = Number(countArg);
assert.ok(Number.isInteger(count) && count >= 2 && count <= (game ? 18 : 20));
if (paired) assert.equal(count % 2, 0);
if (game) assert.match(game,/^OciQa[A-Za-z0-9]{1,10}$/);
const headers = {};
assert.equal(netrc, '-', 'Use - for the public game server');
const fixture = peerCheck && process.env.WESNOTH_PEER_FIXTURE_PORT;
const secondPort = peerCheck && Number(process.env.WESNOTH_SECOND_HTTPS_PORT);
if (peerCheck) {
  assert.equal(count, 4);
  assert.ok(fixture || (Number.isInteger(secondPort) && secondPort > 0 && secondPort <= 65535), 'Supply a second independent HTTPS route');
}
const batch = randomBytes(3).toString('hex');
const started = Date.now();
const seats = [];
const completedPairs = [];
const deadline = setTimeout(() => { for (const seat of seats) seat.socket.terminate(); }, game ? 300000 : 120000);

async function connect(index) {
  const name = `Q${batch}${index}`;
  const options = {origin, headers, handshakeTimeout: 15000, maxPayload: 64 * 1024 * 1024};
  if (peerCheck && index === 3) {
    if (fixture) options.localAddress = '127.0.0.2';
    else options.createConnection = () => tlsConnect({host:'127.0.0.1', port:secondPort, servername:new URL(origin).hostname});
  }
  const endpoint = fixture ? `ws://127.0.0.1:${Number(fixture)}/relay/127.0.0.1/15000` : development ? origin.replace('https:', 'wss:') + '/development-relay/127.0.0.1/15019' : relay;
  const socket = new WebSocket(endpoint, options);
  const seat = {name,socket,lobby:false,privateRounds:0,sameIpMessages:[],match:false,turn:false,rxBytes:0};
  seats.push(seat);
  await once(socket,'open');
  const stream = createWebSocketStream(socket);
  const chunks = stream[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  async function read(size) {
    while (buffer.length < size) {
      const {value,done} = await chunks.next();
      if (done) throw Error(`${name} disconnected`);
      seat.rxBytes += value.length;
      buffer = Buffer.concat([buffer,value]);
    }
    const bytes = buffer.subarray(0,size);
    buffer = buffer.subarray(size);
    return bytes;
  }
  seat.until = async predicate => {
    while (true) {
      const size = (await read(4)).readUInt32BE(0);
      assert.ok(size > 0 && size <= 64 * 1024 * 1024, 'bad WML size');
      const doc = gunzipSync(await read(size), {maxOutputLength: 128 * 1024 * 1024}).toString();
      if (peerCheck && doc.includes(' has the same IP as: ')) seat.sameIpMessages.push(doc);
      if (doc.includes('[error]')) {
        const message = doc.match(/\[error\][\s\S]{0,1024}?message="([^"]{1,400})"/)?.[1] || 'unspecified';
        throw Error(`${name} received a server error: ${message}`);
      }
      if (predicate(doc)) return doc;
    }
  };
  seat.send = doc => {
    const gz = gzipSync(doc);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(gz.length);
    socket.send(Buffer.concat([len,gz]));
  };
  socket.send(Buffer.alloc(4));
  await read(4);
  await seat.until(doc => doc.includes('[version]'));
  seat.send(`[version]\nclient_source="OCI acceptance"\nversion="${gameVersion}"\n[/version]\n`);
  await seat.until(doc => doc.includes('[mustlogin]'));
  seat.send(`[login]\nusername="${name}"\n[/login]\n`);
  await seat.until(doc => doc.includes('[join_lobby]'));
  seat.roster = await seat.until(doc => doc.includes('[gamelist]'));
  seat.lobby = true;
  return seat;
}

function stagedRoomId(doc, room) {
  for (const m of doc.matchAll(/\[game\]([\s\S]*?)\[\/game\]/g)) {
    if (m[1].split('\n').some(line=>line.trim() === `name="${room}"`)) {
      assert.ok(m[1].includes('[slot_data]') && !m[1].includes('[turn_data]'), 'Test room must still be in staging');
      return m[1].match(/^\s*id="(\d+)"/m)?.[1];
    }
  }
}
async function findStagedRoom(seat, room) {
  return stagedRoomId(seat.roster,room) || stagedRoomId(await seat.until(doc=>Boolean(stagedRoomId(doc,room))),room);
}
async function playPair(host, guest, index, map) {
  const room = `OciQa${batch}${index}`, password = randomBytes(12).toString('hex');
  host.send(`[create_game]\nname="${room}"\npassword="${password}"\n[/create_game]\n`);
  const sides = [host,guest].map((p,i)=>`[side]\ncontroller="human"\ncurrent_player="${p.name}"\nplayer_id="${p.name}"\nside="${i+1}"\n[/side]`).join('\n');
  // A normal two-side staging document for a known map. Only the server's synchronization and relay are being simulated.
  host.send(`[multiplayer]\nmp_era="era_default"\nmp_scenario="multiplayer_The_Freelands"\nobserver="no"\nprivate_replay="yes"\nscenario="${room}"\n[/multiplayer]\n[scenario]\nid="multiplayer_The_Freelands"\nmap_data="${map}"\nturns="30"\n${sides}\n[/scenario]\n`);
  const id = await findStagedRoom(guest,room);
  guest.send(`[join]\nid="${id}"\nobserve="no"\npassword="${password}"\n[/join]\n`);
  await Promise.all([guest.until(doc=>doc.includes('[scenario]') && doc.includes(`scenario="${room}"`)),
    host.until(doc=>doc.includes('side="2"') && doc.includes(`name="${guest.name}"`))]);
  host.send('[start_game]\n[/start_game]\n');
  await guest.until(doc=>doc.includes('[start_game]'));
  if (peerCheck) {
    const warning = `${guest.name} has the same IP as: ${host.name}`;
    assert.equal(guest.sameIpMessages.some(doc => doc.includes(warning)), index === 0, `Pair ${index} same-IP announcement`);
  }
  for (let round=0;round<3;round++) {
    for (const [who,other,from] of [[host,guest,1],[guest,host,2]]) {
      who.send(`[turn]\n[command]\nfrom_side="${from}"\n[end_turn]\nnext_player_number="${from+1}"\n[/end_turn]\n[/command]\n[/turn]\n`);
      await other.until(doc=>doc.includes('[turn]') && doc.includes('[end_turn]') && doc.includes(`from_side="${from}"`));
      if (development) {
        const nextSide = from === 1 ? 2 : 1;
        other.send(`[turn]\n[command]\nfrom_side="${nextSide}"\n[init_side]\n[/init_side]\n[/command]\n[/turn]\n`);
        await who.until(doc => doc.includes('[init_side]') && doc.includes(`from_side="${nextSide}"`));
      }
    }
    await sleep(750);
  }
  completedPairs.push({room,rounds:3,acceptedEndTurns:6});
}

try {
  const players = await Promise.all(Array.from({length:count}, (_,i)=>connect(i)));
  console.error(`${players.length} independent users in lobby`);
  // Private token circulates around the ring and must reach each recipient through stock wesnothd.
  for (let round = 0; round < 3; round++) {
    const marker = `batch${batch}r${round}`;
    for (let i=0; i<count; i++) {
      const to = players[(i+1)%count];
      players[i].send(`[whisper]\nmessage="${marker}"\nreceiver="${to.name}"\n[/whisper]\n`);
    }
    await Promise.all(players.map(async (p,i) => {
      const sender = players[(i+count-1)%count].name;
      await p.until(doc => doc.includes('[whisper]') && doc.includes(`sender="${sender}"`) && doc.includes(`message="${marker}"`));
      p.privateRounds++;
    }));
    if (round < 2) await sleep(3000);
  }
  if (paired) {
    const map = readFileSync(path.join(project,'data/multiplayer/maps/2p_The_Freelands.map'),'utf8').trim();
    assert.ok(!map.includes('"'));
    await Promise.all(Array.from({length:count/2},(_,i)=>playPair(players[i*2],players[i*2+1],i,map)));
  }
  if (game) {
    await Promise.all(players.map(async p => {
      const id = await findStagedRoom(p,game);
      p.send(`[join]\nid="${id}"\nobserve="yes"\n[/join]\n`);
      await p.until(doc => doc.includes('[scenario]') || doc.includes('[snapshot]'));
      p.match = true;
      if (players.every(seat=>seat.match)) console.error(`${count} observers received the level; start the match and advance a turn with the UI players now`);
      await p.until(doc => doc.includes('[start_game]'));
      await p.until(doc => doc.includes('[turn]') && doc.includes('[end_turn]'));
      p.turn = true;
    }));
  }
  assert.ok(players.every(p=>p.socket.readyState === WebSocket.OPEN));
} catch (err) {
  console.error(err.message); process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  for (const p of seats) { p.socket.on('error', ()=>{}); p.socket.terminate(); }
  console.log(JSON.stringify({host:origin, requested:count, concurrentLobbyLogins:seats.filter(p=>p.lobby).length,
    completedThreeWhispers:seats.filter(p=>p.privateRounds===3).length, requestedMatch:game||null,
    ...(peerCheck && completedPairs.length === 2 ? {samePublicAddressWarning:true, differentPublicAddressWarning:false} : {}),
    activePairResults:completedPairs, observersReceivedLevel:seats.filter(p=>p.match).length, observersReceivedEndTurn:seats.filter(p=>p.turn).length,
    receivedApplicationWireBytes:seats.reduce((sum,p)=>sum+p.rxBytes,0), elapsedSeconds:(Date.now()-started)/1000,
    success:!process.exitCode},null,2));
}
