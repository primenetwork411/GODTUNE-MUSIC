require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle
} = require("discord.js");

const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
  NoSubscriberBehavior,
  generateDependencyReport
} = require("@discordjs/voice");

const play = require("play-dl");

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates
  ]
});

const queues = new Map();

const commands = [
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Play a song")
    .addStringOption(o =>
      o.setName("song").setDescription("Song name or link").setRequired(true)
    ),

  new SlashCommandBuilder().setName("playback").setDescription("Music controls"),
  new SlashCommandBuilder().setName("pause").setDescription("Pause music"),
  new SlashCommandBuilder().setName("resume").setDescription("Resume music"),
  new SlashCommandBuilder().setName("skip").setDescription("Skip song"),
  new SlashCommandBuilder().setName("stop").setDescription("Stop music"),
  new SlashCommandBuilder().setName("queue").setDescription("Show queue"),
  new SlashCommandBuilder().setName("nowplaying").setDescription("Current song"),
  new SlashCommandBuilder().setName("shuffle").setDescription("Shuffle queue"),
  new SlashCommandBuilder()
    .setName("loop")
    .setDescription("Set loop mode")
    .addStringOption(o =>
      o.setName("mode")
        .setDescription("Loop mode")
        .setRequired(true)
        .addChoices(
          { name: "Off", value: "off" },
          { name: "Song", value: "song" },
          { name: "Queue", value: "queue" }
        )
    ),
  new SlashCommandBuilder()
    .setName("volume")
    .setDescription("Set volume")
    .addIntegerOption(o =>
      o.setName("level").setDescription("1-100")
        .setMinValue(1).setMaxValue(100).setRequired(true)
    )
].map(c => c.toJSON());

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);

  await rest.put(
    Routes.applicationCommands(process.env.CLIENT_ID),
    { body: commands }
  );

  console.log("Slash commands registered!");
}

function getQueue(id) {
  return queues.get(id);
}

async function createConnection(interaction) {
  const channel = interaction.member.voice.channel;

  if (!channel) throw new Error("Join a voice channel first!");

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: interaction.guildId,
    adapterCreator: interaction.guild.voiceAdapterCreator,
    selfDeaf: true
  });

  connection.on("error", error => {
    console.error("VOICE CONNECTION ERROR:", error);
  });

  await entersState(connection, VoiceConnectionStatus.Ready, 30000);

  return connection;
}

async function searchSong(query) {
  if (play.is_expired()) await play.refreshToken();

  if (play.yt_validate(query) === "video") {
    const info = await play.video_basic_info(query);
    return [{
      title: info.video_details.title,
      url: info.video_details.url
    }];
  }

  if (play.sp_validate(query) !== false) {
    const info = await play.spotify(query);
    const tracks = await info.all_tracks();

    if (!tracks.length) return [];

    const result = await play.search(
      `${tracks[0].name} ${tracks[0].artists[0].name}`,
      { limit: 1 }
    );

    return result.map(s => ({ title: s.title, url: s.url }));
  }

  const results = await play.search(query, { limit: 1 });

  return results.map(s => ({
    title: s.title,
    url: s.url
  }));
}

async function playNext(guildId) {
  const q = getQueue(guildId);
  if (!q || q.songs.length === 0) return;

  const song = q.songs[0];

  try {
    const stream = await play.stream(song.url);

    const resource = createAudioResource(stream.stream, {
      inputType: stream.type,
      inlineVolume: true
    });

    resource.volume.setVolume(q.volume / 100);
    q.resource = resource;

    q.player.play(resource);

    q.textChannel.send(`🎵 Now Playing: **${song.title}**`);

  } catch (error) {
    console.error("STREAM ERROR:", error);

    q.textChannel.send("❌ Song stream failed. Trying next song.");

    q.songs.shift();
    playNext(guildId);
  }
}

function controls() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("pause").setLabel("Pause").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("resume").setLabel("Resume").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId("skip").setLabel("Skip").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId("stop").setLabel("Stop").setStyle(ButtonStyle.Danger)
  );
}

client.once("ready", async () => {
  console.log(`Logged in as ${client.user.tag}`);
  console.log(generateDependencyReport());

  try {
    await registerCommands();
  } catch (error) {
    console.error("REGISTER ERROR:", error);
  }
});

client.on("interactionCreate", async interaction => {
  try {
    if (interaction.isButton()) {
      const q = getQueue(interaction.guildId);

      if (!q) {
        return interaction.reply({ content: "Nothing playing.", ephemeral: true });
      }

      if (interaction.customId === "pause") q.player.pause();
      if (interaction.customId === "resume") q.player.unpause();
      if (interaction.customId === "skip") q.player.stop();

      if (interaction.customId === "stop") {
        q.songs = [];
        q.player.stop();
        q.connection.destroy();
        queues.delete(interaction.guildId);
      }

      return interaction.reply({ content: "🎧 Control updated!", ephemeral: true });
    }

    if (!interaction.isChatInputCommand()) return;

    const id = interaction.guildId;
    const cmd = interaction.commandName;

    if (cmd === "play") {
      await interaction.deferReply();

      const voiceChannel = interaction.member.voice.channel;

      if (!voiceChannel) {
        return interaction.editReply("Join a voice channel first!");
      }

      let q = getQueue(id);

      if (!q) {
        const connection = await createConnection(interaction);

        const player = createAudioPlayer({
          behaviors: { noSubscriber: NoSubscriberBehavior.Pause }
        });

        connection.subscribe(player);

        q = {
          connection,
          player,
          songs: [],
          volume: 50,
          loop: "off",
          textChannel: interaction.channel,
          resource: null
        };

        queues.set(id, q);

        player.on(AudioPlayerStatus.Idle, () => {
          if (q.loop === "song" && q.songs.length) {
            playNext(id);
          } else {
            const finished = q.songs.shift();

            if (q.loop === "queue" && finished) q.songs.push(finished);

            playNext(id);
          }
        });

        player.on("error", error => {
          console.error("PLAYER ERROR:", error);
          q.songs.shift();
          playNext(id);
        });
      }

      const results = await searchSong(interaction.options.getString("song"));

      if (!results.length) {
        return interaction.editReply("Song not found.");
      }

      q.songs.push(...results);

      if (q.songs.length === results.length) playNext(id);

      return interaction.editReply(`✅ Added **${results[0].title}** to queue.`);
    }

    const q = getQueue(id);

    if (!q) {
      return interaction.reply({ content: "Nothing is playing!", ephemeral: true });
    }

    if (cmd === "pause") {
      q.player.pause();
      return interaction.reply("⏸️ Paused.");
    }

    if (cmd === "resume") {
      q.player.unpause();
      return interaction.reply("▶️ Resumed.");
    }

    if (cmd === "skip") {
      q.player.stop();
      return interaction.reply("⏭️ Skipped.");
    }

    if (cmd === "stop") {
      q.songs = [];
      q.player.stop();
      q.connection.destroy();
      queues.delete(id);
      return interaction.reply("⏹️ Stopped.");
    }

    if (cmd === "queue") {
      return interaction.reply(
        q.songs.map((s, i) => `${i + 1}. ${s.title}`).join("\n") || "Empty queue."
      );
    }

    if (cmd === "nowplaying") {
      return interaction.reply(
        q.songs.length ? `🎵 ${q.songs[0].title}` : "Nothing playing."
      );
    }

    if (cmd === "playback") {
      return interaction.reply({
        content: "🎧 GODTUNE MUSIC CONTROLS",
        components: [controls()]
      });
    }

    if (cmd === "shuffle") {
      const current = q.songs.shift();
      q.songs.sort(() => Math.random() - 0.5);
      if (current) q.songs.unshift(current);
      return interaction.reply("🔀 Queue shuffled!");
    }

    if (cmd === "loop") {
      q.loop = interaction.options.getString("mode");
      return interaction.reply(`🔁 Loop mode: ${q.loop}`);
    }

    if (cmd === "volume") {
      q.volume = interaction.options.getInteger("level");

      if (q.resource?.volume) {
        q.resource.volume.setVolume(q.volume / 100);
      }

      return interaction.reply(`🔊 Volume: ${q.volume}%`);
    }

  } catch (error) {
    console.error("COMMAND ERROR:", error);

    const message = `❌ Error: ${error.message}`;

    if (interaction.deferred || interaction.replied) {
      await interaction.followUp({ content: message, ephemeral: true }).catch(() => {});
    } else {
      await interaction.reply({ content: message, ephemeral: true }).catch(() => {});
    }
  }
});

client.on("voiceStateUpdate", (oldState, newState) => {
  const q = getQueue(oldState.guild.id);
  if (!q) return;

  const channel = oldState.guild.members.me?.voice.channel;
  if (!channel) return;

  const humans = channel.members.filter(m => !m.user.bot);

  if (humans.size === 0) {
    if (q.disconnectTimer) clearTimeout(q.disconnectTimer);

    q.disconnectTimer = setTimeout(() => {
      const current = getQueue(oldState.guild.id);
      const currentChannel = oldState.guild.members.me?.voice.channel;

      if (current && currentChannel &&
          currentChannel.members.filter(m => !m.user.bot).size === 0) {
        current.player.stop();
        current.connection.destroy();
        queues.delete(oldState.guild.id);
      }
    }, 10000);
  } else if (q.disconnectTimer) {
    clearTimeout(q.disconnectTimer);
    q.disconnectTimer = null;
  }
});

client.login(process.env.DISCORD_TOKEN);
