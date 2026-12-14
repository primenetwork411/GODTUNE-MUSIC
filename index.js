require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder
} = require("discord.js");

const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState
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
      o.setName("song")
        .setDescription("Song name or URL")
        .setRequired(true)
    ),

  new SlashCommandBuilder().setName("pause").setDescription("Pause music"),
  new SlashCommandBuilder().setName("resume").setDescription("Resume music"),
  new SlashCommandBuilder().setName("skip").setDescription("Skip song"),
  new SlashCommandBuilder().setName("stop").setDescription("Stop music"),
  new SlashCommandBuilder().setName("queue").setDescription("Show music queue"),
  new SlashCommandBuilder().setName("leave").setDescription("Leave voice channel"),
  new SlashCommandBuilder().setName("shuffle").setDescription("Shuffle queue"),
  new SlashCommandBuilder()
    .setName("volume")
    .setDescription("Set volume")
    .addIntegerOption(o =>
      o.setName("level")
        .setDescription("Volume 1-100")
        .setMinValue(1)
        .setMaxValue(100)
        .setRequired(true)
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

function getQueue(guildId) {
  return queues.get(guildId);
}

async function playNext(guildId) {
  const q = getQueue(guildId);
  if (!q || q.songs.length === 0) {
    if (q) {
      q.connection.destroy();
      queues.delete(guildId);
    }
    return;
  }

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
    console.error(error);
    q.textChannel.send("❌ Could not play this song.");
    q.songs.shift();
    playNext(guildId);
  }
}

client.on("ready", async () => {
  console.log(`Logged in as ${client.user.tag}`);

  try {
    await registerCommands();
  } catch (error) {
    console.error("Command registration failed:", error);
  }
});

client.on("interactionCreate", async interaction => {
  if (interaction.isButton()) {
    const q = getQueue(interaction.guildId);

    if (!q) return interaction.reply({
      content: "No music is playing.",
      ephemeral: true
    });

    if (interaction.customId === "pause") q.player.pause();
    if (interaction.customId === "resume") q.player.unpause();
    if (interaction.customId === "skip") q.player.stop();

    return interaction.reply({
      content: "🎧 Playback control updated.",
      ephemeral: true
    });
  }

  if (!interaction.isChatInputCommand()) return;

  const guildId = interaction.guildId;
  const command = interaction.commandName;

  if (command === "play") {
    await interaction.deferReply();

    const voiceChannel = interaction.member.voice.channel;
    if (!voiceChannel) {
      return interaction.editReply("Join a voice channel first!");
    }

    const query = interaction.options.getString("song");

    try {
      const results = await play.search(query, { limit: 1 });

      if (!results.length) {
        return interaction.editReply("Song not found.");
      }

      let q = getQueue(guildId);

      if (!q) {
        const connection = joinVoiceChannel({
          channelId: voiceChannel.id,
          guildId,
          adapterCreator: interaction.guild.voiceAdapterCreator
        });

        await entersState(connection, VoiceConnectionStatus.Ready, 20000);

        const player = createAudioPlayer();

        connection.subscribe(player);

        q = {
          connection,
          player,
          songs: [],
          volume: 50,
          textChannel: interaction.channel,
          disconnectTimer: null
        };

        queues.set(guildId, q);

        player.on(AudioPlayerStatus.Idle, () => {
          q.songs.shift();
          playNext(guildId);
        });

        player.on("error", error => {
          console.error(error);
          q.songs.shift();
          playNext(guildId);
        });
      }

      const song = results[0];

      q.songs.push({
        title: song.title,
        url: song.url
      });

      if (q.songs.length === 1) playNext(guildId);

      return interaction.editReply(`✅ Added to queue: **${song.title}**`);

    } catch (error) {
      console.error(error);
      return interaction.editReply("❌ Something went wrong.");
    }
  }

  const q = getQueue(guildId);

  if (!q) {
    return interaction.reply({
      content: "Nothing is playing!",
      ephemeral: true
    });
  }

  if (command === "pause") {
    q.player.pause();
    return interaction.reply("⏸️ Music paused.");
  }

  if (command === "resume") {
    q.player.unpause();
    return interaction.reply("▶️ Music resumed.");
  }

  if (command === "skip") {
    q.player.stop();
    return interaction.reply("⏭️ Skipped.");
  }

  if (command === "stop" || command === "leave") {
    q.player.stop();
    q.connection.destroy();
    queues.delete(guildId);
    return interaction.reply("⏹️ Music stopped.");
  }

  if (command === "queue") {
    const list = q.songs.map((s, i) => `${i + 1}. ${s.title}`).join("\n");
    return interaction.reply(list || "Queue is empty.");
  }

  if (command === "shuffle") {
    const current = q.songs.shift();
    q.songs.sort(() => Math.random() - 0.5);
    q.songs.unshift(current);
    return interaction.reply("🔀 Queue shuffled!");
  }

  if (command === "volume") {
    q.volume = interaction.options.getInteger("level");

    if (q.resource?.volume) {
      q.resource.volume.setVolume(q.volume / 100);
    }

    return interaction.reply(`🔊 Volume set to ${q.volume}%`);
  }
});

client.on("voiceStateUpdate", (oldState, newState) => {
  const q = getQueue(oldState.guild.id);
  if (!q) return;

  const botChannel = oldState.guild.members.me?.voice.channel;
  if (!botChannel) return;

  const humans = botChannel.members.filter(member => !member.user.bot);

  if (humans.size === 0) {
    if (q.disconnectTimer) clearTimeout(q.disconnectTimer);

    q.disconnectTimer = setTimeout(() => {
      const current = getQueue(oldState.guild.id);
      if (!current) return;

      const channel = oldState.guild.members.me?.voice.channel;
      const members = channel?.members.filter(member => !member.user.bot);

      if (!members || members.size === 0) {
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
