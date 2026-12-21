'use strict';
// Ymir Discord panel bot.
//
// Runs inside the Ymir AMP shard (started by ymir-run.sh) and keeps one
// "BBS screen" panel message up to date in a Discord channel: server state,
// players, game version, preset and speed. Buttons let players restart the
// server or install a new Steam build. Power actions go through AMP's own API
// (the same Restart / Update the panel uses), with a service-account token,
// so AMP stays in charge of stopping the game cleanly and backing up the save.
//
// Settings come from environment variables set by the shard's Discord tab:
//   YMIR_DISCORD_TOKEN      bot token (required)
//   YMIR_DISCORD_CHANNEL    channel ID or name for the panel (required)
//   YMIR_DISCORD_ROLE       role name or ID allowed to press buttons (empty = everyone)
//   YMIR_DISCORD_COOLDOWN   minutes between button actions (default 10)
//   YMIR_DISCORD_TITLE      name shown on the panel (default: save name)
//   YMIR_DISCORD_JOININFO   join hint shown on the panel (optional)
//   YMIR_AMP_URL            AMP panel address, e.g. https://amp.example.com
//   YMIR_AMP_TOKEN          AMP access token of a service account
//   YMIR_AMP_SHARD          shard ID (optional; found automatically if the
//                           token can only see one Ymir shard)
//   YMIR_GAME_PORT          game port (for counting connected players)
//   YMIR_SAVE               save name, YMIR_DATA path of ymirdata
//   YMIR_STEAM_DIR          folder holding steamapps/ (default: current dir)

const fs = require('fs');
const path = require('path');

const env = (k, d = '') => {
  const v = (process.env[k] ?? '').trim();
  // An unfilled AMP placeholder counts as empty.
  return v && !/^\{\{.*\}\}$/.test(v) ? v : d;
};

const CFG = {
  token: env('YMIR_DISCORD_TOKEN'),
  channel: env('YMIR_DISCORD_CHANNEL'),
  role: env('YMIR_DISCORD_ROLE'),
  cooldownMin: Math.max(0, Number(env('YMIR_DISCORD_COOLDOWN', '10')) || 0),
  title: env('YMIR_DISCORD_TITLE') || env('YMIR_SAVE', 'Ymir'),
  joinInfo: env('YMIR_DISCORD_JOININFO'),
  ampUrl: env('YMIR_AMP_URL').replace(/\/+$/, ''),
  ampToken: env('YMIR_AMP_TOKEN'),
  shardId: env('YMIR_AMP_SHARD'),
  gamePort: Number(env('YMIR_GAME_PORT', '14804')) || 14804,
  save: env('YMIR_SAVE', 'amp'),
  data: env('YMIR_DATA', 'ymirdata'),
  steamDir: env('YMIR_STEAM_DIR', '.'),
  refreshSec: Math.max(30, Number(env('YMIR_DISCORD_REFRESH', '60')) || 60),
  maxPlayers: env('YMIR_MAX_PLAYERS'),
};
const STATE_DIR = path.join(CFG.data, 'discord');
const PANEL_FILE = path.join(STATE_DIR, 'panel.json');
const ACTION_FILE = path.join(STATE_DIR, 'last-action.json');

const log = (...a) => console.log(new Date().toISOString(), '[discord]', ...a);

// ---------------------------------------------------------------- helpers
function readJson(f, d = null) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } }
function writeJson(f, v) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + '.tmp', JSON.stringify(v, null, 1));
  fs.renameSync(f + '.tmp', f);
}
function tail(file, bytes = 262144) {
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch { return ''; }
}
function head(file, bytes = 16384) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    fs.closeSync(fd);
    return buf.subarray(0, n).toString('utf8');
  } catch { return ''; }
}
function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

// --------------------------------------------------------- game details
function logDir() { return path.join(CFG.data, 'cache', 'logs', `game_${CFG.save}`); }
function gameInfo() {
  const dir = logDir();
  const net = head(path.join(dir, 'logs_net.txt'));
  const events = head(path.join(dir, 'logs_events.txt'), 65536);
  const sys = tail(path.join(dir, 'logs_system.txt'));
  const version = (net.match(/STARTING v([\d.]+)/) || [])[1] || '';
  const preset = (events.match(/game balance preset: (\w+)/) || [])[1] || '';
  const speeds = [...(sys + '\n' + events).matchAll(/game speed:? x?(\d+(?:\.\d+)?)/gi)];
  const speed = speeds.length ? speeds[speeds.length - 1][1] : '';
  const listening = /\[starting networking server .*listenning on/.test(head(path.join(dir, 'logs_net.txt'), 65536));
  return { version, preset, speed, listening };
}
function installedBuild() {
  const acf = path.join(CFG.steamDir, 'steamapps', 'appmanifest_749070.acf');
  let t = '';
  try { t = fs.readFileSync(acf, 'utf8'); } catch { return {}; }
  return {
    build: (t.match(/"buildid"\s*"(\d+)"/) || [])[1] || '',
    branch: (t.match(/"BetaKey"\s*"([^"]*)"/) || [])[1] || 'public',
  };
}
let steamCache = { at: 0, build: '' };
async function steamBuild(branch, force = false) {
  if (!force && Date.now() - steamCache.at < 15 * 60e3 && steamCache.branch === branch) return steamCache.build;
  try {
    const r = await fetch('https://api.steamcmd.net/v1/info/749070', { signal: AbortSignal.timeout(20000) });
    const j = await r.json();
    const b = j?.data?.['749070']?.depots?.branches?.[branch]?.buildid || '';
    steamCache = { at: Date.now(), build: String(b), branch };
  } catch (e) { log('steam check failed:', e.message); steamCache.at = Date.now() - 10 * 60e3; }
  return steamCache.build;
}
// Players = established TCP connections to the game port (Ymir keeps one per
// connected player). Read from /proc so no extra tools are needed.
function connectedPlayers() {
  const portHex = CFG.gamePort.toString(16).toUpperCase().padStart(4, '0');
  let n = 0, seen = false;
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let t;
    try { t = fs.readFileSync(f, 'utf8'); } catch { continue; }
    seen = true;
    for (const line of t.split('\n').slice(1)) {
      const p = line.trim().split(/\s+/);
      if (p.length > 3 && p[1].endsWith(':' + portHex) && p[3] === '01') n++;
    }
  }
  return seen ? n : null;
}

// ----------------------------------------------------------------- AMP
const AMP_STATUS = { 0: 'STOPPED', 5: 'PRE-START', 10: 'STARTING', 15: 'STARTING', 20: 'LOADING', 25: 'ONLINE', 30: 'STOPPING' };
async function amp(method, p, { query, body } = {}) {
  if (!CFG.ampUrl || !CFG.ampToken) throw new Error('AMP address or token not set on the Discord tab');
  const url = new URL(CFG.ampUrl + p);
  if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${CFG.ampToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`AMP ${method} ${p} -> HTTP ${r.status}`);
  const t = await r.text();
  try { return t ? JSON.parse(t) : null; } catch { return t; }
}
async function shardId() {
  if (CFG.shardId) return CFG.shardId;
  const list = await amp('GET', '/api/shards');
  const items = Array.isArray(list) ? list : (list?.items || list?.shards || []);
  const ymir = items.filter((s) => s.templateSlug === 'ymir' && !s.deleted);
  if (ymir.length !== 1) throw new Error(`token sees ${ymir.length} Ymir shards; set the shard ID on the Discord tab`);
  CFG.shardId = ymir[0].id;
  log('using shard', CFG.shardId);
  return CFG.shardId;
}
async function ampState() {
  try { return await amp('GET', `/api/shards/${await shardId()}/state`); } catch (e) { log('AMP state:', e.message); return null; }
}

// ---------------------------------------------------------- the panel
const E = '\u001b[';
const C = { reset: `${E}0m`, gray: `${E}0;30m`, red: `${E}0;31m`, green: `${E}0;32m`, yellow: `${E}0;33m`,
  blue: `${E}0;34m`, pink: `${E}0;35m`, cyan: `${E}0;36m`, white: `${E}0;37m`, bold: `${E}1;37m`, bred: `${E}1;31m` };
const W = 36; // inner width of the box, fits phone screens
const pad = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s + ' '.repeat(n - s.length));
const center = (s, n) => (s.length >= n ? pad(s, n) : pad(' '.repeat(Math.floor((n - s.length) / 2)) + s, n));
function row(label, value, color) {
  const dots = '.'.repeat(Math.max(1, 10 - label.length));
  const text = ` ${label} ${dots} `;
  const v = pad(value, W - text.length);
  return `${C.red}║${C.gray}${text}${color}${v}${C.red}║`;
}
function renderPanel(s) {
  const top = `${C.red}╔${'═'.repeat(W)}╗`;
  const mid = `${C.red}╠${'═'.repeat(W)}╣`;
  const bot = `${C.red}╚${'═'.repeat(W)}╝`;
  const title = `▓▒░ ${s.title.toUpperCase().split('').join(' ')} ░▒▓`;
  const lines = [
    top,
    `${C.red}║${C.bred}${center(title, W)}${C.red}║`,
    `${C.red}║${C.gray}${center('Y M I R  ·  N E W   D A W N', W)}${C.red}║`,
    mid,
    row('STATUS', `${s.statusIcon} ${s.status}`, s.statusColor),
    row('PLAYERS', s.players, C.white),
    row('VERSION', s.version, C.white),
    row('PRESET', s.preset, C.white),
    row('SPEED', s.speed, C.white),
    row('UPTIME', s.uptime, C.white),
  ];
  if (s.update) lines.push(row('UPDATE', s.update, C.yellow));
  lines.push(bot);
  if (s.note) lines.push(`${C.gray} > ${C.cyan}${s.note}${C.reset}`);
  lines.push(`${C.gray} > ${C.white}last refresh ${s.refreshed}${C.gray} _${C.reset}`);
  return '```ansi\n' + lines.join('\n') + C.reset + '\n```';
}

async function collectStatus(override) {
  const st = await ampState();
  const g = gameInfo();
  const inst = installedBuild();
  const remote = inst.branch ? await steamBuild(inst.branch) : '';
  let status = st ? (AMP_STATUS[st.status] || `BUSY (${st.status})`) : (g.listening ? 'ONLINE' : 'LOADING');
  if (status === 'LOADING' && !g.listening) status = 'LOADING WORLD';
  if (override) status = override;
  const color = /ONLINE/.test(status) ? C.green : /OFFLINE|STOPPED/.test(status) ? C.red : C.yellow;
  const icon = /ONLINE/.test(status) ? '■' : /OFFLINE|STOPPED/.test(status) ? '□' : '▒';
  const procPlayers = connectedPlayers();
  const players = procPlayers ?? st?.metrics?.activeConnections;
  const max = CFG.maxPlayers ? ` / ${CFG.maxPlayers}` : '';
  const started = st?.startedAt ? Date.parse(st.startedAt) : NaN;
  const last = readJson(ACTION_FILE);
  const presetName = { realtime: 'Real-time', persistent: 'Persistent', solo: 'Solo', custom: 'Custom' }[g.preset] || g.preset || '?';
  return {
    title: CFG.title,
    status, statusColor: color, statusIcon: icon,
    players: override ? '-' : (players == null ? '?' : `${players}${max}`),
    version: [g.version ? `v${g.version}` : '', inst.branch && inst.branch !== 'public' ? `(${inst.branch})` : ''].filter(Boolean).join(' ') || '?',
    preset: presetName,
    speed: g.speed ? `x${g.speed}` : 'x1',
    uptime: !override && Number.isFinite(started) ? ago(Date.now() - started) : '-',
    update: remote && inst.build && Number(remote) > Number(inst.build) ? `new build ${remote} on Steam` : '',
    note: last ? `${last.action} by ${last.by} ${ago(Date.now() - last.at)} ago` : (CFG.joinInfo || ''),
    refreshed: new Date().toISOString().slice(11, 16) + ' UTC',
    online: status === 'ONLINE',
    remote, installed: inst.build,
    playerCount: players,
  };
}

// --------------------------------------------------------------- Discord
let D; // discord.js, loaded in main() so the render code can be tested without it
let client;
let panelMsg = null;

function buttons(disabled = false) {
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = D;
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ymir:restart').setLabel('Restart').setEmoji('🔁').setStyle(ButtonStyle.Danger).setDisabled(disabled),
    new ButtonBuilder().setCustomId('ymir:update').setLabel('Update').setEmoji('⬆️').setStyle(ButtonStyle.Primary).setDisabled(disabled),
    new ButtonBuilder().setCustomId('ymir:refresh').setLabel('Refresh').setEmoji('🔄').setStyle(ButtonStyle.Secondary),
  )];
}
function panelPayload(s) {
  const { EmbedBuilder } = D;
  const embed = new EmbedBuilder()
    .setColor(s.online ? 0xaa0000 : 0x555555)
    .setDescription(renderPanel(s))
    .setFooter({ text: CFG.joinInfo ? `${CFG.joinInfo}` : 'Ymir server panel' });
  const avatar = client.user?.displayAvatarURL({ size: 256 });
  if (avatar) embed.setThumbnail(avatar);
  return { content: '', embeds: [embed], components: buttons(!s.online) };
}

async function findChannel() {
  const want = CFG.channel.replace(/^#/, '');
  if (/^\d{15,}$/.test(want)) return client.channels.fetch(want);
  for (const g of client.guilds.cache.values()) {
    const chans = await g.channels.fetch();
    const c = chans.find((ch) => ch && ch.name === want && ch.isTextBased());
    if (c) return c;
  }
  throw new Error(`channel "${CFG.channel}" not found (use the channel ID if the name is ambiguous)`);
}
async function ensurePanel(payload) {
  if (!panelMsg) {
    const ch = await findChannel();
    const saved = readJson(PANEL_FILE);
    if (saved?.channelId === ch.id) panelMsg = await ch.messages.fetch(saved.messageId).catch(() => null);
    if (!panelMsg) {
      panelMsg = await ch.send(payload);
      writeJson(PANEL_FILE, { channelId: ch.id, messageId: panelMsg.id });
      log('posted a new panel message', panelMsg.id);
      return;
    }
  }
  try { await panelMsg.edit(payload); } catch (e) {
    if (e.code === 10008) { panelMsg = null; fs.rmSync(PANEL_FILE, { force: true }); return ensurePanel(payload); }
    throw e;
  }
}
let refreshing = false;
async function refresh(override) {
  if (refreshing && !override) return;
  refreshing = true;
  try {
    const s = await collectStatus(override);
    await ensurePanel(panelPayload(s));
    const { ActivityType } = D;
    client.user.setPresence({
      activities: [{ type: ActivityType.Watching, name: s.online ? `${s.playerCount ?? '?'} online · ${CFG.title}` : s.status }],
      status: s.online ? 'online' : 'idle',
    });
  } catch (e) { log('refresh failed:', e.message); } finally { refreshing = false; }
}

function allowed(member) {
  if (!CFG.role) return true;
  if (!member?.roles?.cache) return false;
  return member.roles.cache.some((r) => r.id === CFG.role || r.name.toLowerCase() === CFG.role.toLowerCase());
}
function cooldownLeft() {
  const last = readJson(ACTION_FILE);
  if (!last || !CFG.cooldownMin) return 0;
  return Math.max(0, last.at + CFG.cooldownMin * 60e3 - Date.now());
}
function confirmRow(kind) {
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = D;
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`ymir:confirm-${kind}`).setLabel(kind === 'restart' ? 'Yes, restart' : 'Yes, update').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('ymir:cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  )];
}
// Checks shared by the button and its confirmation. Returns a reason to
// refuse, or '' when the action may go ahead.
async function blocker(kind) {
  const st = await ampState();
  if (!st) return 'I can\'t reach AMP right now, so I won\'t touch the server.';
  if (st.status !== 25 || st.isBusy || st.activeTaskId) {
    return `The server is ${AMP_STATUS[st.status] || 'busy'} right now (for example still loading or building the world). Stopping it now could lose the world, so try again once it shows ONLINE.`;
  }
  const left = cooldownLeft();
  if (left) return `Someone pressed a button recently. Please wait ${ago(left)} before the next ${kind}.`;
  if (kind === 'update') {
    const inst = installedBuild();
    const remote = await steamBuild(inst.branch, true);
    if (!remote) return 'I couldn\'t reach Steam to check for a new build. Try again in a few minutes.';
    if (!(Number(remote) > Number(inst.build))) return `The server is already on the newest build on Steam (${inst.build}, branch ${inst.branch}). Nothing to update.`;
  }
  return '';
}

async function onInteraction(i) {
  if (!i.isButton() || !i.customId.startsWith('ymir:')) return;
  const id = i.customId.slice(5);
  const who = i.member?.displayName || i.user.globalName || i.user.username;
  try {
    if (id === 'refresh') { await i.deferUpdate(); await refresh(); return; }
    if (id === 'cancel') { await i.update({ content: 'Cancelled. Nothing was changed.', components: [] }); return; }
    if (!allowed(i.member)) {
      await i.reply({ content: `Only members with the **${CFG.role}** role can use the server buttons.`, ephemeral: true });
      return;
    }
    if (id === 'restart' || id === 'update') {
      const why = await blocker(id);
      if (why) { await i.reply({ content: why, ephemeral: true }); return; }
      const text = id === 'restart'
        ? '**Restart the Ymir server?** Everyone online gets disconnected for about a minute. The world is saved first.'
        : `**Install the new Ymir build (${steamCache.build}) and restart?** Everyone gets disconnected for a few minutes. The world is saved and backed up first.`;
      await i.reply({ content: text, components: confirmRow(id), ephemeral: true });
      return;
    }
    if (id === 'confirm-restart' || id === 'confirm-update') {
      const kind = id.slice(8);
      const why = await blocker(kind);
      if (why) { await i.update({ content: why, components: [] }); return; }
      await i.update({ content: kind === 'restart' ? 'Restarting the server now…' : 'Updating the server now…', components: [] });
      writeJson(ACTION_FILE, { action: kind === 'restart' ? 'restart' : 'update', by: who, at: Date.now() });
      log(`${kind} requested by ${who} (${i.user.id})`);
      await refresh(kind === 'restart' ? 'RESTARTING' : 'UPDATING');
      const sid = await shardId();
      if (kind === 'restart') await amp('POST', `/api/shards/${sid}/restart`);
      else await amp('POST', `/api/shards/${sid}/update`, { query: { thenStart: 'true' } });
    }
  } catch (e) {
    log('button failed:', e.message);
    const msg = { content: `Something went wrong: ${e.message}`, ephemeral: true };
    if (i.replied || i.deferred) await i.followUp(msg).catch(() => {}); else await i.reply(msg).catch(() => {});
  }
}

async function shutdown(sig) {
  log('got', sig, '- marking the panel');
  const last = readJson(ACTION_FILE);
  const recent = last && Date.now() - last.at < 10 * 60e3;
  const label = recent ? (last.action === 'update' ? 'UPDATING' : 'RESTARTING')
    : fs.existsSync(path.join(CFG.data, 'update-pending')) ? 'UPDATING' : 'OFFLINE';
  const timer = setTimeout(() => process.exit(0), 5000);
  try { await refresh(label); } catch {}
  clearTimeout(timer);
  client?.destroy();
  process.exit(0);
}

async function main() {
  if (!CFG.token || !CFG.channel) { log('Discord bot is not configured (token and channel are needed); exiting.'); return; }
  D = require('discord.js');
  client = new D.Client({ intents: [D.GatewayIntentBits.Guilds] });
  client.once(D.Events.ClientReady, async () => {
    log(`logged in as ${client.user.tag}`);
    await refresh();
    setInterval(() => refresh(), CFG.refreshSec * 1000);
  });
  client.on(D.Events.InteractionCreate, onInteraction);
  client.on('error', (e) => log('client error:', e.message));
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => shutdown(s));
  await client.login(CFG.token);
}

if (require.main === module) main().catch((e) => { log('fatal:', e.message); process.exit(1); });
module.exports = { renderPanel, collectStatus, connectedPlayers, gameInfo, CFG };
