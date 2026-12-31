'use strict';

require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const ffmpegPath = require('ffmpeg-static');
const {
  Client, GatewayIntentBits, ActivityType, Events, SlashCommandBuilder, EmbedBuilder, MessageFlags,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder,
} = require('discord.js');
const {
  AudioPlayerStatus, NoSubscriberBehavior, StreamType, VoiceConnectionStatus,
  createAudioPlayer, createAudioResource, entersState, joinVoiceChannel,
} = require('@discordjs/voice');

const {
  TOKEN, GUILD_ID = '', JAMENDO_CLIENT_ID = '', AUDIUS_BEARER_TOKEN = '',
  MUSIC_ALLOWED_HOSTS = '', MUSIC_DIR = 'music', PORT = '3000', BRAND_NAME = 'Beyazatlı Family',
} = process.env;

if (!TOKEN) throw new Error('TOKEN environment değişkeni eksik.');
if (!ffmpegPath) throw new Error('FFmpeg bulunamadı. ffmpeg-static paketini kontrol edin.');

const MUSIC_PATH = path.resolve(process.cwd(), MUSIC_DIR);
fs.mkdirSync(MUSIC_PATH, { recursive: true });
const ALLOWED_HOSTS = MUSIC_ALLOWED_HOSTS.split(',').map((h) => h.trim().toLowerCase().replace(/^\.|\.$/g, '')).filter(Boolean);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.opus', '.flac', '.m4a', '.aac', '.aiff']);
const MAX_QUEUE = 100;
const APP = 'BeyazatliMusicBot';
const RADIO_HOSTS = ['de1.api.radio-browser.info', 'de2.api.radio-browser.info'];

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  presence: { status: 'online', activities: [{ name: 'Custom Status', state: BRAND_NAME, type: ActivityType.Custom }] },
});
const sessions = new Map();
const colors = { brand: 0x5865f2, success: 0x2ecc71, info: 0x3498db, warning: 0xf1c40f, error: 0xe74c3c };
const loopNames = { off: 'Kapalı', track: 'Parça', queue: 'Kuyruk' };

const embed = (title, description, color = colors.brand) => new EmbedBuilder()
  .setColor(color)
  .setAuthor({ name: `${BRAND_NAME} • Müzik`, iconURL: client.user?.displayAvatarURL() })
  .setTitle(title)
  .setDescription(String(description).slice(0, 4000))
  .setTimestamp();

const clock = (s) => (s ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : 'Canlı');

/* ---------- Kaynaklar ---------- */
async function getJson(url, ms = 10_000, headers = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { 'user-agent': `${APP}/1.0`, ...headers } });
  if (!res.ok) throw new Error(`Kaynak yanıt vermedi (HTTP ${res.status}).`);
  return res.json();
}

const audiusGet = (route, params, ms) => getJson(
  `https://api.audius.co/v1/${route}?${new URLSearchParams({ ...params, app_name: APP })}`,
  ms,
  AUDIUS_BEARER_TOKEN ? { authorization: `Bearer ${AUDIUS_BEARER_TOKEN}` } : {},
);

const audiusTrack = (t) => ({
  key: `a:${t.id}`,
  title: t.title,
  artist: t.user?.name ?? 'Bilinmiyor',
  duration: t.duration,
  input: `https://api.audius.co/v1/tracks/${t.id}/stream?app_name=${APP}`,
  source: 'Audius',
  pipe: true,
  pageUrl: t.permalink ? `https://audius.co${t.permalink}` : null,
  image: t.artwork?.['480x480'] ?? null,
});

async function searchAudius(query, ms) {
  const data = await audiusGet('tracks/search', { query }, ms);
  return (data.data ?? []).filter((t) => t.is_streamable !== false).slice(0, 10).map(audiusTrack);
}

async function jamendo(params, ms) {
  if (!JAMENDO_CLIENT_ID) return [];
  const data = await getJson(`https://api.jamendo.com/v3.0/tracks/?${new URLSearchParams({
    client_id: JAMENDO_CLIENT_ID, format: 'json', limit: '10', audioformat: 'mp32', include: 'licenses', ...params,
  })}`, ms);
  if (data.headers?.status !== 'success') throw new Error(data.headers?.error_message || 'Jamendo araması başarısız.');
  return data.results.filter((t) => t.audio?.startsWith('https://')).map((t) => ({
    key: `j:${t.id}`,
    title: t.name,
    artist: t.artist_name,
    duration: Number(t.duration),
    input: t.audio,
    source: 'Jamendo',
    pipe: true,
    pageUrl: t.shareurl,
    licenseUrl: t.license_ccurl,
    image: t.image || null,
  }));
}

// İki katalogda aynı anda arar; biri çökerse diğeri çalışmaya devam eder
async function searchAll(query, ms) {
  const results = await Promise.allSettled([searchAudius(query, ms), jamendo({ search: query }, ms)]);
  return results.flatMap((r) => (r.status === 'fulfilled' ? r.value.slice(0, 8) : []));
}

async function searchRadio(query, ms = 8000, tag = '') {
  const params = new URLSearchParams({ name: query, hidebroken: 'true', order: 'clickcount', reverse: 'true', limit: '15' });
  if (!query) params.set('countrycode', 'TR');
  if (tag) params.set('tag', tag);
  for (const host of RADIO_HOSTS) {
    try {
      return await getJson(`https://${host}/json/stations/search?${params}`, ms / RADIO_HOSTS.length);
    } catch (error) {
      console.warn(`Radyo sunucusu ${host}:`, error.message);
    }
  }
  return [];
}

const radioTrack = (s) => ({
  title: s.name.trim().slice(0, 200),
  artist: s.country || 'Radyo',
  input: s.url_resolved,
  source: 'Canlı radyo',
  live: true,
  pipe: !s.hls,
  pageUrl: s.homepage?.startsWith('http') ? s.homepage : null,
});

async function resolveTrack(value) {
  const input = value.trim();
  if (!input) throw new Error('Bir şarkı adı yazmalısın.');

  // Otomatik tamamlamadan seçilen parça
  const picked = /^([aj]):([\w-]+)$/.exec(input);
  if (picked) {
    const track = picked[1] === 'a'
      ? audiusTrack((await audiusGet(`tracks/${picked[2]}`, {})).data)
      : (await jamendo({ id: picked[2] }))[0];
    if (!track) throw new Error('Seçilen parça bulunamadı.');
    return track;
  }

  if (/^https?:\/\//i.test(input)) {
    const url = new URL(input);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Yalnızca düz HTTPS bağlantıları kabul edilir.');
    if (!ALLOWED_HOSTS.some((d) => host === d || host.endsWith(`.${d}`))) throw new Error('Bu alan adı MUSIC_ALLOWED_HOSTS listesinde değil.');
    return { title: url.pathname.split('/').filter(Boolean).at(-1) || host, artist: host, input: url.toString(), source: host };
  }

  const file = fs.readdirSync(MUSIC_PATH).find((n) => n.toLowerCase() === input.toLowerCase() && AUDIO_EXTENSIONS.has(path.extname(n).toLowerCase()));
  if (file) return { title: path.parse(file).name, artist: 'Yerel dosya', input: path.join(MUSIC_PATH, file), source: 'Yerel', local: true };

  const [first] = await searchAll(input);
  if (!first) throw new Error(`“${input}” için parça bulunamadı. Listeden seçmeyi veya /radyo komutunu dene.`);
  return first;
}

/* ---------- Oynatma ---------- */
function panel(session) {
  const button = (id, emoji, label, style = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId(`muzik:${id}`).setEmoji(emoji).setLabel(label).setStyle(style);
  const paused = session.player.state.status === AudioPlayerStatus.Paused;
  const rows = [
    new ActionRowBuilder().addComponents(
      button('prev', '⏮️', 'Önceki').setDisabled(!session.history.length),
      button('pause', paused ? '▶️' : '⏸️', paused ? 'Devam' : 'Duraklat', paused ? ButtonStyle.Success : ButtonStyle.Primary),
      button('skip', '⏭️', 'Sonraki'),
      button('stop', '⏹️', 'Durdur', ButtonStyle.Danger),
    ),
    new ActionRowBuilder().addComponents(
      button('voldown', '🔉', 'Kıs').setDisabled(session.volume <= 0),
      button('volup', '🔊', 'Aç').setDisabled(session.volume >= 100),
      button('loop', '🔁', loopNames[session.loop], session.loop === 'off' ? ButtonStyle.Secondary : ButtonStyle.Success),
      button('shuffle', '🔀', 'Karıştır').setDisabled(session.queue.length < 2),
      button('queue', '📜', 'Kuyruk'),
    ),
  ];
  if (session.queue.length) {
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
      .setCustomId('muzik:jump')
      .setPlaceholder('🎵 Sıradan bir şarkı seç')
      .addOptions(session.queue.slice(0, 25).map((t, n) => ({
        label: `${n + 1}. ${t.title}`.slice(0, 100),
        description: String(t.artist || t.source).slice(0, 100),
        value: `${n}`,
      })))));
  }
  return rows;
}

function progress(session) {
  const t = session.current;
  if (t.live) return '🔴 **CANLI YAYIN**';
  if (!t.duration) return '';
  const now = Math.min((session.resource?.playbackDuration ?? 0) / 1000, t.duration);
  const pos = Math.min(14, Math.floor((now / t.duration) * 15));
  return `\`${clock(Math.floor(now) || 0).replace('Canlı', '0:00')}\` ${'▬'.repeat(pos)}🔘${'▬'.repeat(14 - pos)} \`${clock(t.duration)}\``;
}

const validUrl = (u) => (/^https?:\/\//i.test(u ?? '') && URL.canParse(u) && !/\s/.test(u) ? u : null);

function nowPlaying(session) {
  const t = session.current;
  const paused = session.player.state.status === AudioPlayerStatus.Paused;
  const next = session.queue[0];
  const card = embed(String(t.title).slice(0, 256), [`👤 **${t.artist}**`, progress(session)].filter(Boolean).join('\n\n'), paused ? colors.warning : colors.brand)
    .setAuthor({ name: paused ? '⏸️ Duraklatıldı' : '🎶 Şimdi çalıyor', iconURL: client.user?.displayAvatarURL() })
    .addFields(
      { name: '🎧 İsteyen', value: `<@${t.requesterId}>`, inline: true },
      { name: '🔊 Ses', value: `%${session.volume}`, inline: true },
      { name: '📜 Sırada', value: `${session.queue.length} şarkı`, inline: true },
    )
    .setFooter({ text: `${BRAND_NAME} • ${t.source}${next ? ` • Sonraki: ${next.title}`.slice(0, 150) : ''}` });
  if (validUrl(t.pageUrl)) card.setURL(t.pageUrl);
  if (validUrl(t.licenseUrl)) card.addFields({ name: '📄 Lisans', value: `[Bilgi](${t.licenseUrl})`, inline: true });
  if (validUrl(t.image)) card.setThumbnail(t.image);
  return card;
}

const view = (session) => ({ embeds: [nowPlaying(session)], components: panel(session) });
function refresh(session) {
  if (session.current) session.message?.edit(view(session)).catch(() => {});
}
// İlerleme çubuğunu güncelle
setInterval(() => {
  for (const session of sessions.values()) {
    if (session.player.state.status === AudioPlayerStatus.Playing && !session.current?.live) refresh(session);
  }
}, 15_000);

function queueCard(session) {
  const lines = session.queue.slice(0, 15).map((t, n) => `**${n + 1}.** ${t.title} — ${t.artist} (${t.live ? 'Canlı' : clock(t.duration)})`);
  const more = session.queue.length > 15 ? `\n… ve ${session.queue.length - 15} şarkı daha.` : '';
  return embed('📜 Kuyruk', `▶️ **${session.current.title}**\n\n${lines.join('\n') || 'Sırada şarkı yok.'}${more}`, colors.info);
}

const channelOf = (session) => client.channels.cache.get(session.textChannelId);
const say = (session, payload) => channelOf(session)?.send(payload).catch((e) => console.error('Mesaj gönderilemedi:', e.message));

function killFfmpeg(session) {
  const proc = session.ffmpeg;
  session.ffmpeg = null;
  if (proc && proc.exitCode === null) proc.kill('SIGKILL');
}
function removePanel(session) {
  session.message?.edit({ components: [] }).catch(() => {});
  session.message = null;
}

function destroySession(guildId) {
  const session = sessions.get(guildId);
  if (!session) return;
  sessions.delete(guildId);
  removePanel(session);
  session.queue.length = 0;
  session.current = null;
  killFfmpeg(session);
  session.player.stop(true);
  if (session.connection.state.status !== VoiceConnectionStatus.Destroyed) session.connection.destroy();
}

async function startNext(session) {
  if (session.current || !sessions.has(session.guildId)) return;
  const track = session.queue.shift();
  if (!track) return;
  session.current = track;
  try {
    await session.ready;
    if (session.current !== track) return;
    let body = null;
    if (track.pipe) {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 15_000);
      try {
        const res = await fetch(track.input, { signal: abort.signal, headers: { 'user-agent': `${APP}/1.0` } });
        if (!res.ok) console.error(`Akış HTTP ${res.status}: ${track.title}`);
        else body = Readable.fromWeb(res.body);
      } catch (e) {
        console.error('Akış indirilemedi, FFmpeg ile denenecek:', e.message, e.cause?.message ?? '');
      } finally {
        clearTimeout(timer);
      }
      if (session.current !== track) return void body?.destroy();
    }
    const remote = track.local || body ? [] : [
      '-protocol_whitelist', 'http,https,tcp,tls,crypto',
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
    ];
    const proc = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', ...remote, '-i', body ? 'pipe:0' : track.input,
      '-vn', '-sn', '-dn', '-ac', '2', '-ar', '48000', '-f', 's16le', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    proc.stdin.on('error', () => {}); // parça atlanınca oluşan EPIPE önemsiz
    if (body) {
      body.on('error', (e) => { console.error('Akış koptu:', e.message); proc.stdin.end(); });
      proc.on('close', () => body.destroy());
      body.pipe(proc.stdin);
    } else {
      proc.stdin.end();
    }
    session.ffmpeg = proc;
    proc.stderr.on('data', (chunk) => console.error('FFmpeg:', String(chunk).trim().slice(-500)));
    // Ses kaynağı açılamazsa sessiz kalma, kanala bildir (SIGKILL = botun kendi durdurması)
    proc.on('close', (code, signal) => {
      if (!code && (!signal || signal === 'SIGKILL')) return;
      console.error(`FFmpeg kapandı: kod=${code} sinyal=${signal}`);
      if (session.current === track) session.skip = true;
      say(session, { embeds: [embed('⚠️ Ses kaynağı hatası', `**${track.title}** çalınamadı (${signal ?? `kod ${code}`}). Ayrıntı logda.`, colors.warning)] });
    });
    proc.on('error', (e) => console.error('FFmpeg başlatılamadı:', e.message));

    session.resource = createAudioResource(proc.stdout, { inputType: StreamType.Raw, inlineVolume: true });
    session.resource.volume.setVolume(session.volume / 100);
    session.player.play(session.resource);
    removePanel(session);
    session.message = await say(session, view(session));
  } catch (error) {
    console.error('Parça başlatılamadı:', error.message);
    session.current = null;
    killFfmpeg(session);
    await say(session, { embeds: [embed('⚠️ Parça açılamadı', `**${track.title}** oynatılamadı.\nSebep: \`${String(error.message).slice(0, 300)}\``, colors.warning)] });
    void startNext(session);
  }
}

function onTrackEnd(session) {
  const ended = session.current;
  if (!ended) return; // /durdur ile zaten temizlendi
  session.current = null;
  session.resource = null;
  killFfmpeg(session);
  if (!session.back) session.history = [...session.history, ended].slice(-20);
  if (!session.skip) {
    if (session.loop === 'track') session.queue.unshift(ended);
    else if (session.loop === 'queue') session.queue.push(ended);
  }
  session.skip = false;
  session.back = false;
  if (session.queue.length) return void startNext(session);
  removePanel(session);
  say(session, { embeds: [embed('✅ Kuyruk tamamlandı', 'Seste bekliyorum, /oynat ile devam edebilirsin.', colors.info)] });
}

function voiceChannelOf(interaction) {
  const channel = interaction.member?.voice?.channel;
  if (!channel) throw new Error('Önce bir ses kanalına katılmalısın.');
  return channel;
}

function activeSession(interaction) {
  const session = sessions.get(interaction.guildId);
  if (!session) throw new Error('Aktif müzik yok. `/oynat` ile başlayabilirsin.');
  if (session.voiceChannelId !== voiceChannelOf(interaction).id) throw new Error('Botla aynı ses kanalında olmalısın.');
  return session;
}

async function getSession(interaction) {
  const voice = voiceChannelOf(interaction);
  let session = sessions.get(interaction.guildId);
  if (session) {
    if (session.voiceChannelId !== voice.id) throw new Error('Bot başka bir ses kanalında.');
    session.textChannelId = interaction.channelId;
    await session.ready;
    return session;
  }
  if (!voice.joinable) throw new Error('O kanala bağlanma iznim yok.');
  const connection = joinVoiceChannel({
    channelId: voice.id, guildId: interaction.guildId, adapterCreator: interaction.guild.voiceAdapterCreator,
    selfDeaf: true, selfMute: false,
  });
  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
  session = {
    guildId: interaction.guildId, voiceChannelId: voice.id, textChannelId: interaction.channelId,
    connection, player, queue: [], current: null, resource: null, ffmpeg: null, message: null,
    volume: 60, loop: 'off', skip: false, back: false, history: [],
  };
  sessions.set(interaction.guildId, session);
  connection.subscribe(player);
  player.on(AudioPlayerStatus.Idle, () => onTrackEnd(session));
  player.on('error', (e) => { console.error('Oynatıcı hatası:', e.message); session.skip = true; });
  connection.on('error', (e) => console.error('Ses bağlantısı:', e.message));
  // Kanaldan atılırsa oturumu temizle, kanal taşınmasında bekle
  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5000),
      ]);
    } catch {
      destroySession(session.guildId);
    }
  });
  session.ready = entersState(connection, VoiceConnectionStatus.Ready, 20_000).catch((e) => {
    destroySession(session.guildId);
    throw new Error(`Ses kanalına bağlanılamadı: ${e.message}`);
  });
  await session.ready;
  return session;
}

// Komutlar ve butonlar aynı işlemleri kullanır
function control(session, action, value) {
  const paused = session.player.state.status === AudioPlayerStatus.Paused;
  if (action === 'pause' || action === 'resume') {
    const resume = action === 'resume' || paused;
    if (!(resume ? session.player.unpause() : session.player.pause())) throw new Error('Bu işlem şu an yapılamıyor.');
    return resume ? '▶️ Müzik devam ediyor.' : '⏸️ Müzik duraklatıldı.';
  }
  if (action === 'voldown' || action === 'volup') {
    session.volume = Math.max(0, Math.min(100, session.volume + (action === 'volup' ? 10 : -10)));
    session.resource?.volume?.setVolume(session.volume / 100);
    return `🔊 Ses: %${session.volume}`;
  }
  if (action === 'prev') {
    const previous = session.history.pop();
    if (!previous) throw new Error('Önceki şarkı yok.');
    session.queue.unshift(previous, ...(session.current ? [session.current] : []));
    if (session.current) {
      session.skip = true;
      session.back = true;
      session.player.stop(true);
    } else void startNext(session);
    return '⏮️ Önceki şarkıya dönüldü.';
  }
  if (action === 'jump') {
    const [chosen] = session.queue.splice(Number(value), 1);
    if (!chosen) throw new Error('Bu şarkı artık kuyrukta değil.');
    session.queue.unshift(chosen);
    session.skip = true;
    session.player.stop(true);
    return `🎵 **${chosen.title}** açılıyor.`;
  }
  if (action === 'skip') {
    if (!session.current) throw new Error('Atlanacak parça yok.');
    const { title } = session.current;
    session.skip = true;
    session.player.stop(true);
    return `⏭️ **${title}** atlandı.`;
  }
  if (action === 'stop') {
    session.queue.length = 0;
    session.current = null;
    session.skip = false;
    killFfmpeg(session);
    session.player.stop(true);
    removePanel(session);
    return '⏹️ Müzik durduruldu, kuyruk temizlendi.';
  }
  if (action === 'loop') {
    session.loop = { off: 'track', track: 'queue', queue: 'off' }[session.loop];
    return `🔁 Tekrar: **${loopNames[session.loop]}**`;
  }
  if (action === 'shuffle') {
    const q = session.queue;
    if (q.length < 2) throw new Error('Kuyrukta en az iki parça olmalı.');
    for (let i = q.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [q[i], q[j]] = [q[j], q[i]];
    }
    return '🔀 Kuyruk karıştırıldı.';
  }
  throw new Error('Bilinmeyen işlem.');
}

async function enqueue(interaction, track) {
  const session = await getSession(interaction);
  if (session.queue.length >= MAX_QUEUE) throw new Error(`Kuyruk en fazla ${MAX_QUEUE} parça alır.`);
  session.queue.push({ ...track, requesterId: interaction.user.id });
  const place = session.queue.length + (session.current ? 1 : 0);
  if (session.current?.live) {
    session.queue.unshift(session.queue.pop());
    session.skip = true;
    session.player.stop(true);
  }
  void startNext(session);
  refresh(session);
  return embed('✅ Sıraya eklendi', `**${track.title}** — ${track.artist}\nKaynak: ${track.source} · Sıra: **${place}**`, colors.success)
    .setThumbnail(track.image ?? null);
}

/* ---------- Komutlar ---------- */
const slash = (name, description) => new SlashCommandBuilder().setName(name).setDescription(description).setContexts(0);
const search = (o) => o.setName('sarki').setDescription('Yazmaya başla, listeden seç').setRequired(true).setMaxLength(100).setAutocomplete(true);

const commands = [
  slash('oynat', 'Şarkı adıyla ara ve çal').addStringOption(search),
  slash('radyo', 'Canlı radyo ara ve dinle')
    .addStringOption((o) => o.setName('istasyon').setDescription('Radyo adı').setRequired(true).setMaxLength(100).setAutocomplete(true)),
  slash('turkce', 'Kesintisiz Türkçe müzik çal')
    .addStringOption((o) => o.setName('tur').setDescription('Müzik türü').setRequired(true)
      .addChoices(...['Pop', 'Slow', 'Arabesk', 'Türkü', 'Rap', 'Rock'].map((n) => ({ name: n, value: n === 'Türkü' ? 'turku' : n.toLowerCase() })))),
  slash('duraklat', 'Müziği duraklat'),
  slash('devam-et', 'Müziği devam ettir'),
  slash('atla', 'Sıradaki parçaya geç'),
  slash('durdur', 'Müziği durdur ve kuyruğu temizle'),
  slash('kuyruk', 'Kuyruğu göster'),
  slash('simdi-calan', 'Kontrol panelini göster'),
  slash('ses-seviyesi', 'Ses seviyesini ayarla')
    .addIntegerOption((o) => o.setName('seviye').setDescription('0-100').setRequired(true).setMinValue(0).setMaxValue(100)),
  slash('tekrar', 'Tekrar modunu ayarla')
    .addStringOption((o) => o.setName('mod').setDescription('Mod').setRequired(true)
      .addChoices({ name: 'Kapalı', value: 'off' }, { name: 'Parça', value: 'track' }, { name: 'Kuyruk', value: 'queue' })),
  slash('karistir', 'Kuyruğu karıştır'),
  slash('sese-gir', 'Botu ses kanalına çağır'),
  slash('sesten-cik', 'Botu ses kanalından çıkar'),
  slash('muzik-yardim', 'Komutları göster'),
];

async function autocomplete(interaction) {
  const query = interaction.options.getFocused().trim();
  let choices = [];
  if (interaction.commandName === 'radyo') {
    choices = (await searchRadio(query, 2400)).map((s) => ({ name: `📻 ${s.name.trim()} (${s.countrycode})`, value: s.stationuuid }));
  } else if (query.length >= 2) {
    choices = (await searchAll(query, 2300)).map((t) => ({ name: `${t.title} — ${t.artist} [${clock(t.duration)}] · ${t.source}`, value: t.key }));
  }
  await interaction.respond(choices.slice(0, 25).map((c) => ({ name: c.name.slice(0, 100), value: c.value })));
}

async function handle(interaction) {
  const name = interaction.commandName;
  if (name === 'muzik-yardim') {
    return embed('🎧 Komutlar', commands.map((c) => `\`/${c.name}\` — ${c.description}`).join('\n'), colors.info);
  }
  if (name === 'sese-gir') {
    const session = await getSession(interaction);
    return embed('🔊 Katıldım', `<#${session.voiceChannelId}> kanalındayım.`, colors.success);
  }
  if (name === 'sesten-cik') {
    if (!sessions.has(interaction.guildId)) throw new Error('Bot seste değil.');
    destroySession(interaction.guildId);
    return embed('👋 Sesten çıkıldı', 'Kuyruk temizlendi.', colors.info);
  }
  if (name === 'oynat') {
    voiceChannelOf(interaction);
    return enqueue(interaction, await resolveTrack(interaction.options.getString('sarki')));
  }
  if (name === 'radyo') {
    voiceChannelOf(interaction);
    const value = interaction.options.getString('istasyon').trim();
    const isId = /^[0-9a-f-]{36}$/i.test(value);
    const station = isId
      ? (await getJson(`https://${RADIO_HOSTS[0]}/json/stations/byuuid/${value}`))[0]
      : (await searchRadio(value))[0];
    if (!station?.url_resolved) throw new Error('Radyo bulunamadı.');
    return enqueue(interaction, radioTrack(station));
  }

  if (name === 'turkce') {
    voiceChannelOf(interaction);
    const tag = interaction.options.getString('tur');
    let stations = await searchRadio('', 8000, tag);
    if (!stations.length) stations = await searchRadio(tag);
    const usable = stations.filter((s) => s.url_resolved && !s.hls && s.countrycode === 'TR').slice(0, 5);
    if (!usable.length) throw new Error('Bu türde radyo bulunamadı, /radyo ile ara.');
    return enqueue(interaction, radioTrack(usable[Math.floor(Math.random() * usable.length)]));
  }

  const session = activeSession(interaction);
  session.textChannelId = interaction.channelId;
  const actions = { duraklat: 'pause', 'devam-et': 'resume', atla: 'skip', durdur: 'stop', karistir: 'shuffle' };
  if (actions[name]) return embed('🎛️ Müzik', control(session, actions[name]), colors.info);
  if (name === 'ses-seviyesi') {
    session.volume = interaction.options.getInteger('seviye');
    session.resource?.volume?.setVolume(session.volume / 100);
    return embed('🔊 Ses seviyesi', `**%${session.volume}**`, colors.success);
  }
  if (name === 'tekrar') {
    session.loop = interaction.options.getString('mod');
    return embed('🔁 Tekrar', `**${loopNames[session.loop]}**`, colors.success);
  }
  if (!session.current) throw new Error('Şu anda parça çalmıyor.');
  if (name === 'simdi-calan') return view(session);
  return queueCard(session);
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.inGuild()) return;
  if (interaction.isAutocomplete()) {
    return void autocomplete(interaction).catch((e) => console.warn('Arama önerisi:', e.message));
  }
  const isButton = (interaction.isButton() || interaction.isStringSelectMenu()) && interaction.customId.startsWith('muzik:');
  if (!isButton && !interaction.isChatInputCommand()) return;
  try {
    if (isButton) {
      const session = activeSession(interaction);
      const action = interaction.customId.split(':')[1];
      if (action === 'queue') {
        if (!session.current) throw new Error('Şu anda şarkı çalmıyor.');
        return void await interaction.reply({ embeds: [queueCard(session)], flags: MessageFlags.Ephemeral });
      }
      const text = control(session, action, interaction.values?.[0]);
      if (action === 'stop') return void await interaction.reply({ embeds: [embed('🎛️ Müzik', `${text}\n${interaction.user}`, colors.warning)] });
      // Şarkı değişiyorsa yeni panel zaten gönderilecek
      if (['skip', 'prev', 'jump'].includes(action)) return void await interaction.deferUpdate();
      if (!session.current) return void await interaction.reply({ content: text, flags: MessageFlags.Ephemeral });
      return void await interaction.update(view(session));
    }
    await interaction.deferReply();
    const out = await handle(interaction);
    await interaction.editReply(out.components ? out : { embeds: [out] });
  } catch (error) {
    console.error('Etkileşim hatası:', error.message);
    const payload = { embeds: [embed('❌ İşlem tamamlanamadı', error.message, colors.error)] };
    if (interaction.deferred) await interaction.editReply(payload).catch(() => {});
    else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
});

const server = http.createServer((_, res) => res.end('Music bot is running.')).listen(Number(PORT) || 3000, '0.0.0.0');

client.once(Events.ClientReady, async () => {
  try {
    const payload = commands.map((c) => c.toJSON());
    await client.application.commands.set(payload, GUILD_ID || undefined);
    console.log(`${client.user.tag} hazır.`);
  } catch (error) {
    console.error('Slash komutları kaydedilemedi:', error.message);
  }
});

client.on('error', (e) => console.error('Discord istemci hatası:', e));
process.on('unhandledRejection', (e) => console.error('İşlenmeyen hata:', e));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    for (const id of [...sessions.keys()]) destroySession(id);
    client.destroy();
    server.close(() => process.exit(0));
  });
}

console.log(require('@discordjs/voice').generateDependencyReport());
client.login(TOKEN);
