'use strict';

require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const ffmpegPath = require('ffmpeg-static');
const {
  Client,
  GatewayIntentBits,
  ActivityType,
  Events,
  SlashCommandBuilder,
  EmbedBuilder,
  MessageFlags,
} = require('discord.js');
const {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} = require('@discordjs/voice');

const {
  TOKEN,
  GUILD_ID = '',
  YONETICI_ROLE_ID = '',
  JAMENDO_CLIENT_ID = '',
  MUSIC_ALLOWED_HOSTS = '',
  MUSIC_DIR = 'music',
  PORT = '3000',
  BRAND_NAME = 'Beyazatlı Family',
} = process.env;

if (!TOKEN) throw new Error('TOKEN environment değişkeni eksik.');
if (!ffmpegPath) throw new Error('FFmpeg bulunamadı. ffmpeg-static paketini kontrol edin.');

const MUSIC_PATH = path.resolve(process.cwd(), MUSIC_DIR);
fs.mkdirSync(MUSIC_PATH, { recursive: true });
const ALLOWED_HOSTS = MUSIC_ALLOWED_HOSTS.split(',')
  .map((host) => host.trim().toLowerCase().replace(/^\.|\.$/g, ''))
  .filter(Boolean);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.opus', '.flac', '.m4a', '.aac', '.aiff']);
const MAX_QUEUE = 100;
const IDLE_DISCONNECT_MS = 90_000;

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  presence: {
    status: 'online',
    activities: [{ name: 'Custom Status', state: 'Beyazatlı Family', type: ActivityType.Custom }],
  },
});
const sessions = new Map();
const colors = { brand: 0x5865f2, success: 0x2ecc71, info: 0x3498db, warning: 0xf1c40f, error: 0xe74c3c };

const makeEmbed = (title, description, color = colors.brand) => new EmbedBuilder()
  .setColor(color)
  .setAuthor({ name: `${BRAND_NAME} • Müzik`, iconURL: client.user?.displayAvatarURL() ?? undefined })
  .setTitle(title)
  .setDescription(String(description).slice(0, 4000))
  .setFooter({ text: 'Müzik kontrol paneli' })
  .setTimestamp();

const sendChannel = async (channelId, embed) => {
  const channel = client.channels.cache.get(channelId);
  if (channel?.isTextBased()) await channel.send({ embeds: [embed] }).catch((err) => console.error('Kanal mesajı gönderilemedi:', err.message));
};

const slash = (name, description) => new SlashCommandBuilder()
  .setName(name)
  .setDescription(description)
  .setContexts(0);

const commands = [
  slash('oynat', 'Şarkı adı, yerel dosya veya izinli ses bağlantısını çal')
    .addStringOption((o) => o.setName('kaynak').setDescription('Şarkı adı, music dosya adı veya izinli HTTPS URL').setRequired(true).setMaxLength(1000)),
  slash('duraklat', 'Çalan müziği duraklat'),
  slash('devam-et', 'Duraklatılmış müziği devam ettir'),
  slash('atla', 'Sıradaki parçaya geç'),
  slash('durdur', 'Müziği durdur ve kuyruğu temizle'),
  slash('kuyruk', 'Mevcut parçayı ve müzik kuyruğunu göster'),
  slash('simdi-calan', 'Şu anda çalan parçayı göster'),
  slash('ses-seviyesi', 'Ses seviyesini ayarla')
    .addIntegerOption((o) => o.setName('seviye').setDescription('0 ile 100 arasında').setRequired(true).setMinValue(0).setMaxValue(100)),
  slash('tekrar', 'Tekrar modunu ayarla')
    .addStringOption((o) => o.setName('mod').setDescription('Tek parça, tüm kuyruk veya kapalı').setRequired(true)
      .addChoices(
        { name: 'Kapalı', value: 'off' },
        { name: 'Parçayı tekrarla', value: 'track' },
        { name: 'Kuyruğu tekrarla', value: 'queue' },
      )),
  slash('karistir', 'Bekleyen parçaları karıştır'),
  slash('sese-gir', 'Botu bulunduğun ses kanalına çağır'),
  slash('sesten-cik', 'Yalnızca yönetici rolüyle botu ses kanalından çıkar'),
  slash('youtube-ara', 'YouTube arama bağlantısı oluştur; ses akışı yapmaz')
    .addStringOption((o) => o.setName('sorgu').setDescription('YouTube’da aranacak ifade').setRequired(true).setMaxLength(100)),
  slash('muzik-yardim', 'Müzik komutlarını ve kaynak kurulumunu göster'),
];

async function resolveTrack(input, requesterId) {
  const value = input.trim();
  if (/^https?:\/\//i.test(value)) {
    let url;
    try { url = new URL(value); } catch { throw new Error('Bağlantı biçimi geçerli değil.'); }
    if (url.protocol !== 'https:') throw new Error('Dış ses kaynaklarında yalnızca HTTPS bağlantıları kabul edilir.');
    if (url.username || url.password) throw new Error('Kullanıcı adı/parola içeren URL kabul edilmiyor.');
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    const allowed = ALLOWED_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
    if (!allowed) {
      throw new Error(ALLOWED_HOSTS.length
        ? `Bu alan adı izin listesinde değil. MUSIC_ALLOWED_HOSTS ayarına eklenmesi gerekir.`
        : 'Dış bağlantı oynatma kapalı. Önce MUSIC_ALLOWED_HOSTS environment değişkenine izinli kaynak alan adını ekleyin.');
    }
    return {
      title: url.pathname.split('/').filter(Boolean).at(-1) || host,
      input: url.toString(),
      kind: 'url',
      sourceLabel: host,
      requesterId,
    };
  }

  if (!value) throw new Error('Bir şarkı adı, dosya adı veya URL yazmalısın.');
  if (!value.includes('/') && !value.includes('\\') && value !== '.' && value !== '..') {
    const requested = value.toLowerCase();
    const file = fs.readdirSync(MUSIC_PATH).find((name) => name.toLowerCase() === requested);
    if (file) {
      const extension = path.extname(file).toLowerCase();
      if (!AUDIO_EXTENSIONS.has(extension)) throw new Error('Bu dosya biçimi desteklenmiyor.');
      const fullPath = path.resolve(MUSIC_PATH, file);
      if (!fullPath.startsWith(`${MUSIC_PATH}${path.sep}`)) throw new Error('Geçersiz dosya yolu.');
      return {
        title: path.basename(file, extension),
        input: fullPath,
        kind: 'file',
        sourceLabel: `music/${file}`,
        requesterId,
      };
    }
  }

  if (!JAMENDO_CLIENT_ID) {
    throw new Error('Şarkı adına göre arama için hosting Environment alanına JAMENDO_CLIENT_ID eklenmeli.');
  }

  const endpoint = new URL('https://api.jamendo.com/v3.0/tracks/');
  endpoint.search = new URLSearchParams({
    client_id: JAMENDO_CLIENT_ID,
    format: 'json',
    namesearch: value,
    type: 'single albumtrack',
    limit: '10',
    audioformat: 'mp32',
    include: 'licenses',
  }).toString();

  let response;
  try {
    response = await fetch(endpoint, { signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new Error(`Jamendo aramasına bağlanılamadı: ${error.message}`);
  }
  if (!response.ok) throw new Error(`Jamendo API yanıt vermedi (HTTP ${response.status}).`);
  const data = await response.json();
  if (data.headers?.status !== 'success') {
    throw new Error(data.headers?.error_message || 'Jamendo araması başarısız oldu; Client ID ayarını kontrol et.');
  }

  const match = data.results?.find((item) => item.audio && item.shareurl && (item.license_ccurl || item.licenses?.ccurl || item.licenses?.url));
  if (!match) throw new Error(`Jamendo kataloğunda “${value}” için çalınabilir bir parça bulunamadı.`);
  let streamUrl;
  try { streamUrl = new URL(match.audio); } catch { throw new Error('Jamendo geçerli bir ses akışı adresi döndürmedi.'); }
  if (streamUrl.protocol !== 'https:') throw new Error('Jamendo güvenli olmayan bir ses bağlantısı döndürdü; parça oynatılamadı.');
  const licenseUrl = match.license_ccurl || match.licenses?.ccurl || match.licenses?.url || '';

  return {
    title: match.name || value,
    input: streamUrl.toString(),
    kind: 'jamendo',
    sourceLabel: 'Jamendo',
    artistName: match.artist_name || 'Sanatçı bilgisi yok',
    pageUrl: match.shareurl,
    licenseUrl,
    requesterId,
  };
}

function trackAttribution(track) {
  if (track.kind !== 'jamendo') return '';
  return [
    `Sanatçı: ${track.artistName}`,
    `[Jamendo parça sayfası](${track.pageUrl})`,
    track.licenseUrl ? `[Lisans bilgisi](${track.licenseUrl})` : null,
    'Katalog: Jamendo',
  ].filter(Boolean).join('\n');
}

function clearIdleTimer(session) {
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = null;
}

function destroySession(guildId) {
  const session = sessions.get(guildId);
  if (!session) return;
  session.manualStop = true;
  clearIdleTimer(session);
  session.queue.length = 0;
  const ffmpeg = session.ffmpeg;
  session.ffmpeg = null;
  if (ffmpeg && ffmpeg.exitCode === null) ffmpeg.kill('SIGKILL');
  session.player.stop(true);
  session.connection.destroy();
  sessions.delete(guildId);
}

function getVoiceChannel(interaction) {
  const channel = interaction.member?.voice?.channel;
  if (!channel) throw new Error('Önce bir ses kanalına katılmalısın.');
  return channel;
}

function getSessionForVoice(interaction) {
  const voiceChannel = getVoiceChannel(interaction);
  const session = sessions.get(interaction.guildId);
  if (!session) throw new Error('Şu anda aktif bir müzik kuyruğu yok. `/oynat` ile parça ekleyebilirsin.');
  if (session.voiceChannelId !== voiceChannel.id) throw new Error('Bu komutu müzik botuyla aynı ses kanalındayken kullanmalısın.');
  clearIdleTimer(session);
  session.textChannelId = interaction.channelId;
  return session;
}

async function createOrGetSession(interaction) {
  const voiceChannel = getVoiceChannel(interaction);
  let session = sessions.get(interaction.guildId);
  if (session) {
    if (session.voiceChannelId !== voiceChannel.id) throw new Error('Bot başka bir ses kanalında müzik çalıyor.');
    clearIdleTimer(session);
    session.textChannelId = interaction.channelId;
    await session.ready;
    return session;
  }

  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId: interaction.guildId,
    adapterCreator: interaction.guild.voiceAdapterCreator,
    selfDeaf: true,
    selfMute: true,
  });
  session = {
    guildId: interaction.guildId,
    voiceChannelId: voiceChannel.id,
    textChannelId: interaction.channelId,
    player,
    connection,
    queue: [],
    current: null,
    resource: null,
    ffmpeg: null,
    volume: 60,
    loop: 'off',
    skipCurrent: false,
    manualStop: false,
    starting: false,
    idleTimer: null,
    ready: null,
  };
  sessions.set(interaction.guildId, session);
  connection.subscribe(player);
  session.ready = entersState(connection, VoiceConnectionStatus.Ready, 20_000)
    .catch((err) => {
      destroySession(interaction.guildId);
      throw new Error(`Ses kanalına bağlanılamadı: ${err.message}`);
    });

  player.on(AudioPlayerStatus.Idle, () => {
    if (session.manualStop) {
      session.manualStop = false;
      return;
    }
    const ended = session.current;
    session.current = null;
    session.resource = null;
    const ffmpeg = session.ffmpeg;
    session.ffmpeg = null;
    if (ffmpeg && ffmpeg.exitCode === null) ffmpeg.kill('SIGKILL');

    const wasSkipped = session.skipCurrent;
    session.skipCurrent = false;
    if (ended && !wasSkipped) {
      if (session.loop === 'track') session.queue.unshift(ended);
      else if (session.loop === 'queue') session.queue.push(ended);
    }

    if (session.queue.length) {
      void startNext(session);
    } else if (ended) {
      void sendChannel(session.textChannelId, makeEmbed('✅ Kuyruk tamamlandı', 'Sırada başka parça kalmadı. Bot 90 saniye içinde ses kanalından ayrılacak.', colors.info));
      session.idleTimer = setTimeout(() => destroySession(session.guildId), IDLE_DISCONNECT_MS);
      session.idleTimer.unref?.();
    }
  });

  player.on('error', (error) => {
    if (session.manualStop) return;
    console.error('Oynatıcı hatası:', error.message);
    const failed = session.current;
    session.skipCurrent = true;
    void sendChannel(session.textChannelId, makeEmbed('⚠️ Parça oynatılamadı', `${failed?.title ?? 'Bilinmeyen parça'} açılamadı; kuyruktaki sonraki parçaya geçiliyor.`, colors.warning));
    const ffmpeg = session.ffmpeg;
    session.ffmpeg = null;
    if (ffmpeg && ffmpeg.exitCode === null) ffmpeg.kill('SIGKILL');
    session.player.stop(true);
    setTimeout(() => {
      if (failed && session.current === failed) {
        session.current = null;
        session.skipCurrent = false;
        if (session.queue.length) void startNext(session);
      }
    }, 100).unref?.();
  });

  await session.ready;
  return session;
}

async function startNext(session) {
  if (session.starting || session.current) return;
  clearIdleTimer(session);
  const track = session.queue.shift();
  if (!track) return;

  session.starting = true;
  session.current = track;
  session.skipCurrent = false;
  try {
    await session.ready;
    if (!sessions.has(session.guildId)) return;
    const ffmpeg = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', track.input,
      '-vn', '-sn', '-dn',
      '-ac', '2', '-ar', '48000', '-f', 's16le', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    session.ffmpeg = ffmpeg;
    let errorText = '';
    ffmpeg.stderr.on('data', (chunk) => { errorText = `${errorText}${chunk}`.slice(-1200); });
    ffmpeg.once('error', (error) => {
      console.error('FFmpeg başlatılamadı:', error.message);
      if (session.current === track) session.player.stop(true);
    });
    ffmpeg.once('close', (code) => {
      if (code && code !== 0 && session.current === track && !session.manualStop) {
        console.error(`FFmpeg çıkış kodu ${code}:`, errorText.trim());
      }
    });

    const resource = createAudioResource(ffmpeg.stdout, { inputType: StreamType.Raw, inlineVolume: true });
    resource.volume.setVolume(session.volume / 100);
    session.resource = resource;
    session.player.play(resource);
    const playingDetails = [`**${track.title}**`, trackAttribution(track), `Kaynak: ${track.sourceLabel}`, `İsteyen: <@${track.requesterId}>`].filter(Boolean).join('\n');
    await sendChannel(session.textChannelId, makeEmbed('🎵 Şimdi çalıyor', playingDetails, colors.success));
  } catch (error) {
    console.error('Parça başlatılamadı:', error.message);
    session.current = null;
    session.resource = null;
    const ffmpeg = session.ffmpeg;
    session.ffmpeg = null;
    if (ffmpeg && ffmpeg.exitCode === null) ffmpeg.kill('SIGKILL');
    await sendChannel(session.textChannelId, makeEmbed('⚠️ Parça açılamadı', `**${track.title}** oynatılamadı. Kaynağın doğrudan ses akışı olduğundan ve botun erişebildiğinden emin ol.`, colors.warning));
  } finally {
    session.starting = false;
    if (!session.current && session.queue.length) setImmediate(() => void startNext(session));
  }
}

function scheduleIdleDisconnect(session) {
  clearIdleTimer(session);
  session.idleTimer = setTimeout(() => destroySession(session.guildId), IDLE_DISCONNECT_MS);
  session.idleTimer.unref?.();
}

function shuffleQueue(queue) {
  for (let i = queue.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [queue[i], queue[j]] = [queue[j], queue[i]];
  }
}

const commandNames = {
  oynat: '🎵 Parça sıraya eklendi',
  duraklat: '⏸️ Müzik duraklatıldı',
  'devam-et': '▶️ Müzik devam ediyor',
  atla: '⏭️ Parça atlandı',
  durdur: '⏹️ Oynatma durduruldu',
  kuyruk: '📜 Müzik kuyruğu',
  'simdi-calan': '🎶 Şu an çalıyor',
  'ses-seviyesi': '🔊 Ses seviyesi ayarlandı',
  tekrar: '🔁 Tekrar ayarı güncellendi',
  karistir: '🔀 Kuyruk karıştırıldı',
  'sese-gir': '🔊 Ses kanalına katıldım',
  'sesten-cik': '👋 Sesten çıkıldı',
  'youtube-ara': '🔎 YouTube arama bağlantısı',
  'muzik-yardim': '🎧 Müzik botu komutları',
};

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.inGuild()) return;
  await interaction.deferReply();
  try {
    const name = interaction.commandName;
    if (name === 'sese-gir' || name === 'sesten-cik') {
      if (!YONETICI_ROLE_ID) throw new Error('Yönetici rolü ayarlanmamış. Hosting Environment alanına YONETICI_ROLE_ID eklenmeli.');
      const memberRoles = interaction.member?.roles;
      const hasManagerRole = Array.isArray(memberRoles)
        ? memberRoles.includes(YONETICI_ROLE_ID)
        : memberRoles?.cache?.has(YONETICI_ROLE_ID);
      if (!hasManagerRole) throw new Error('Bu komutu yalnızca YONETICI_ROLE_ID rolüne sahip kişiler kullanabilir.');
      if (name === 'sese-gir') {
        const session = await createOrGetSession(interaction);
        return await interaction.editReply({ embeds: [makeEmbed(commandNames[name], `Bot <#${session.voiceChannelId}> kanalına katıldı. Müzik başlatmak için /oynat kullanabilirsin.`, colors.success)] });
      }
      if (!sessions.has(interaction.guildId)) throw new Error('Bot şu anda bu sunucuda ses kanalında değil.');
      destroySession(interaction.guildId);
      return await interaction.editReply({ embeds: [makeEmbed(commandNames[name], 'Bot ses kanalından çıkarıldı; oynatma durduruldu ve kuyruk temizlendi.', colors.info)] });
    }

    if (name === 'oynat') {
      const track = await resolveTrack(interaction.options.getString('kaynak'), interaction.user.id);
      const session = await createOrGetSession(interaction);
      if (session.queue.length >= MAX_QUEUE) throw new Error(`Kuyruk en fazla ${MAX_QUEUE} bekleyen parçayı alabilir.`);
      session.queue.push(track);
      if (!session.current && !session.starting) void startNext(session);
      const place = session.current ? session.queue.length : 1;
      const queuedDetails = [`**${track.title}** kuyruğa eklendi.`, trackAttribution(track), `Kaynak: ${track.sourceLabel}`, `İsteyen: ${interaction.user}`, `Sıra: **${place}**`].filter(Boolean).join('\n');
      return await interaction.editReply({ embeds: [makeEmbed(commandNames.oynat, queuedDetails, colors.success)] });
    }

    if (name === 'youtube-ara') {
      const query = interaction.options.getString('sorgu');
      const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
      return await interaction.editReply({ embeds: [makeEmbed(commandNames[name], `[YouTube’da “${query}” aramasını aç](${url})\n\nBu komut yalnızca YouTube arama bağlantısı oluşturur; ses çekmez veya ses kanalında oynatmaz.`, colors.info)] });
    }

    if (name === 'muzik-yardim') {
      return await interaction.editReply({ embeds: [makeEmbed(commandNames[name], [
        '`/oynat kaynak:<şarkı adı|dosya adı|izinli HTTPS URL>` — şarkı adını Jamendo’da arar; yerel dosya/URL de çalar',
        '`/duraklat` ve `/devam-et` — duraklat/devam ettir',
        '`/sese-gir` — yönetici rolüyle botu bulunduğun ses kanalına çağır',
        '`/atla` — sıradaki parçaya geç',
        '`/durdur` — çalanı durdur ve kuyruğu boşalt',
        '`/kuyruk` ve `/simdi-calan` — sıra/çalan parçayı gör',
        '`/ses-seviyesi seviye:0-100` — ses düzeyini ayarla',
        '`/tekrar mod:kapalı|parça|kuyruk` ve `/karistir` — sıra kontrolleri',
        '`/sesten-cik` — yönetici rolüyle botu ses kanalından çıkar',
        '`/youtube-ara sorgu:` — YouTube arama bağlantısı oluşturur, ses akışı yapmaz',
        '',
        'Şarkı adıyla arama için `JAMENDO_CLIENT_ID` Environment değişkeni gerekir. Jamendo sonuçlarında sanatçı ve kaynak bağlantısı gösterilir; katalog, tüm popüler şarkıları kapsamayabilir.',
        'Yerel parçalar `music/` klasöründe bulunmalı. Diğer dış bağlantılar yalnızca `MUSIC_ALLOWED_HOSTS` içinde izin verilen, doğrudan ve kullanım hakkınız olan ses akışlarından kabul edilir.',
      ].join('\n'), colors.info)] });
    }

    const session = getSessionForVoice(interaction);
    if (name === 'duraklat') {
      if (!session.current || !session.player.pause()) throw new Error('Şu anda duraklatılabilecek bir parça yok.');
      return await interaction.editReply({ embeds: [makeEmbed(commandNames.duraklat, `**${session.current.title}** duraklatıldı.`, colors.info)] });
    }
    if (name === 'devam-et') {
      if (!session.player.unpause()) throw new Error('Oynatıcı duraklatılmış durumda değil.');
      return await interaction.editReply({ embeds: [makeEmbed(commandNames['devam-et'], session.current ? `**${session.current.title}** devam ediyor.` : 'Oynatma devam ediyor.', colors.success)] });
    }
    if (name === 'atla') {
      if (!session.current) throw new Error('Atlanacak parça yok.');
      const skipped = session.current;
      const oldProcess = session.ffmpeg;
      session.ffmpeg = null;
      session.skipCurrent = true;
      session.player.stop(true);
      if (oldProcess && oldProcess.exitCode === null) oldProcess.kill('SIGKILL');
      return await interaction.editReply({ embeds: [makeEmbed(commandNames.atla, `**${skipped.title}** atlandı.`, colors.info)] });
    }
    if (name === 'durdur') {
      const oldProcess = session.ffmpeg;
      session.ffmpeg = null;
      session.manualStop = true;
      session.current = null;
      session.resource = null;
      session.queue.length = 0;
      session.skipCurrent = false;
      if (oldProcess && oldProcess.exitCode === null) oldProcess.kill('SIGKILL');
      session.player.stop(true);
      setImmediate(() => { session.manualStop = false; });
      return await interaction.editReply({ embeds: [makeEmbed(commandNames.durdur, 'Çalan parça durduruldu ve bekleyen kuyruk temizlendi. Bot ses kanalında kalacak.', colors.warning)] });
    }
    if (name === 'kuyruk') {
      const tracks = [...(session.current ? [session.current] : []), ...session.queue];
      if (!tracks.length) throw new Error('Kuyruk boş.');
      const lines = tracks.slice(0, 20).map((track, index) => {
        const artist = track.artistName ? ` — ${track.artistName}` : '';
        const link = track.pageUrl ? ` · [Jamendo parça sayfası](${track.pageUrl})` : '';
        return `${index === 0 && session.current ? '▶️' : `**${index + 1}.**`} **${track.title}**${artist} · ${track.sourceLabel}${link}`;
      });
      const more = tracks.length > 20 ? `\n… ve **${tracks.length - 20}** parça daha.` : '';
      return await interaction.editReply({ embeds: [makeEmbed(commandNames.kuyruk, `${lines.join('\n')}${more}\n\nBekleyen: **${session.queue.length}** · Tekrar: **${session.loop}**`, colors.info)] });
    }
    if (name === 'simdi-calan') {
      if (!session.current) throw new Error('Şu anda parça çalmıyor.');
      const details = [`**${session.current.title}**`, trackAttribution(session.current), `Kaynak: ${session.current.sourceLabel}`, `İsteyen: <@${session.current.requesterId}>`, `Tekrar: **${session.loop}**`].filter(Boolean).join('\n');
      return await interaction.editReply({ embeds: [makeEmbed(commandNames['simdi-calan'], details, colors.success)] });
    }
    if (name === 'ses-seviyesi') {
      const volume = interaction.options.getInteger('seviye');
      session.volume = volume;
      session.resource?.volume?.setVolume(volume / 100);
      return await interaction.editReply({ embeds: [makeEmbed(commandNames['ses-seviyesi'], `Yeni ses seviyesi: **${volume}%**`, colors.success)] });
    }
    if (name === 'tekrar') {
      session.loop = interaction.options.getString('mod');
      return await interaction.editReply({ embeds: [makeEmbed(commandNames.tekrar, `Tekrar modu: **${session.loop}**`, colors.success)] });
    }
    if (name === 'karistir') {
      if (session.queue.length < 2) throw new Error('Karıştırmak için kuyrukta en az iki bekleyen parça olmalı.');
      shuffleQueue(session.queue);
      return await interaction.editReply({ embeds: [makeEmbed(commandNames.karistir, `**${session.queue.length}** bekleyen parça yeniden sıralandı.`, colors.success)] });
    }
    throw new Error('Bu komut tanınmıyor. `/muzik-yardim` komutuna bak.');
  } catch (error) {
    console.error(`/${interaction.commandName} hatası:`, error.message);
    const embed = makeEmbed('❌ İşlem tamamlanamadı', error.message, colors.error);
    await interaction.editReply({ embeds: [embed] }).catch(() => {});
  }
});

const healthServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Beyazatlı Family Music Bot is healthy.');
  }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Music bot is running.');
});
healthServer.listen(Number(PORT) || 3000, '0.0.0.0');

client.once(Events.ClientReady, async () => {
  try {
    const legacyNames = new Set(['play', 'pause', 'resume', 'skip', 'stop', 'queue', 'nowplaying', 'volume', 'loop', 'shuffle', 'youtube-search', 'music-help', 'leave']);
    const scopes = [undefined, ...client.guilds.cache.keys()];
    for (const guildId of scopes) {
      try {
        const registered = await client.application.commands.fetch(guildId ? { guildId } : undefined);
        const oldCommands = registered.filter((command) => legacyNames.has(command.name));
        for (const oldCommand of oldCommands) await client.application.commands.delete(oldCommand.id, guildId);
      } catch (error) {
        console.warn(`Eski İngilizce komutlar ${guildId ? `${guildId} sunucusunda` : 'globalde'} temizlenemedi:`, error.message);
      }
    }
    const payload = commands.map((command) => command.toJSON());
    if (GUILD_ID) await client.application.commands.set(payload, GUILD_ID);
    else await client.application.commands.set(payload);
    console.log(`${client.user.tag} hazır. ${GUILD_ID ? `Komutlar ${GUILD_ID} sunucusuna` : 'Global komutlar'} kaydedildi.`);
  } catch (error) {
    console.error('Slash komutları kaydedilemedi:', error.message);
  }
});

client.on('error', (error) => console.error('Discord istemci hatası:', error));
process.on('unhandledRejection', (error) => console.error('İşlenmeyen promise hatası:', error));
process.on('SIGINT', () => {
  for (const guildId of sessions.keys()) destroySession(guildId);
  client.destroy();
  healthServer.close(() => process.exit(0));
});
process.on('SIGTERM', () => {
  for (const guildId of sessions.keys()) destroySession(guildId);
  client.destroy();
  healthServer.close(() => process.exit(0));
});

client.login(TOKEN);
