import { GoogleGenAI } from '@google/genai';
import { google } from 'googleapis';
import sharp from 'sharp';
import { Readable } from 'stream';

const {
  DISCORD_BOT_TOKEN,
  DISCORD_CHANNEL_INBOX,
  DISCORD_CHANNEL_PREVIEW,
  DISCORD_CHANNEL_LOG,
  GEMINI_API_KEY,
  GOOGLE_DRIVE_FOLDER_ID,
  GOOGLE_SERVICE_ACCOUNT_JSON,
  IG_USER_ID,
  META_LONG_LIVED_TOKEN,
} = process.env;

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

// Inisialisasi Google Drive
const auth = new google.auth.GoogleAuth({
  credentials: JSON.parse(GOOGLE_SERVICE_ACCOUNT_JSON),
  scopes: ['https://www.googleapis.com/auth/drive'],
});
const drive = google.drive({ version: 'v3', auth });

const DISCORD_API = 'https://discord.com/api/v10';
const discordHeaders = {
  Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
  'Content-Type': 'application/json',
};

// Helper: Kirim pesan teks ke Discord
async function sendDiscord(channelId, content) {
  await fetch(`${DISCORD_API}/channels/${channelId}/messages`, {
    method: 'POST',
    headers: discordHeaders,
    body: JSON.stringify({ content }),
  });
}

// Helper: Tambah reaksi emoji ke pesan (penanda sudah diproses)
async function addReaction(channelId, messageId, emoji) {
  await fetch(
    `${DISCORD_API}/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
    { method: 'PUT', headers: discordHeaders }
  );
}

// Helper: Upload buffer JPG ke Google Drive & jadikan publik
async function uploadToDrive(jpgBuffer, fileName) {
  const res = await drive.files.create({
    requestBody: {
      name: fileName,
      parents: [GOOGLE_DRIVE_FOLDER_ID],
    },
    media: {
      mimeType: 'image/jpeg',
      body: Readable.from(jpgBuffer),
    },
    fields: 'id',
  });

  const fileId = res.data.id;
  await drive.permissions.create({
    fileId,
    requestBody: { role: 'reader', type: 'anyone' },
  });

  return fileId;
}

// 1. PROSES #inbox-katalog -> Gemini -> Convert JPG -> Google Drive -> #preview-feed
async function processInbox() {
  const res = await fetch(`${DISCORD_API}/channels/${DISCORD_CHANNEL_INBOX}/messages?limit=10`, {
    headers: discordHeaders,
  });
  const messages = await res.json();
  if (!Array.isArray(messages)) return;

  for (const msg of messages.reverse()) {
    // Skip jika sudah punya reaksi 🤖 (sudah diproses) atau tidak ada foto
    const alreadyDone = msg.reactions?.some((r) => r.emoji.name === '🤖' && r.me);
    if (alreadyDone || !msg.attachments?.length) continue;

    const imgUrl = msg.attachments[0].url;
    const rawText = msg.content || 'Produk thrift';

    try {
      // Unduh gambar mentah dari Discord
      const imgRes = await fetch(imgUrl);
      const imgBuffer = Buffer.from(await imgRes.arrayBuffer());

      // Convert & rapikan ukuran ke JPG (standar IG 1080x1350 / kualitas tinggi)
      const jpgBuffer = await sharp(imgBuffer)
        .jpeg({ quality: 90 })
        .toBuffer();

      // Upload ke Google Drive
      const fileName = `thrift_${msg.id}.jpg`;
      const fileId = await uploadToDrive(jpgBuffer, fileName);

      // Buat caption dengan Gemini
      const prompt = `Buatkan caption Instagram jualan toko thrift yang menarik, rapi, dan singkat berdasarkan info barang berikut:\n"${rawText}"\nSertakan detail ukuran/minus jika ada, ajakan DM/order, dan 5-8 hashtag relevan. Jangan gunakan kata pembuka, langsung tulis caption-nya saja.`;
      const geminiRes = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          {
            inlineData: {
              mimeType: 'image/jpeg',
              data: jpgBuffer.toString('base64'),
            },
          },
          prompt,
        ],
      });

      const caption = geminiRes.text?.trim() || rawText;
      const previewMsg = [
        `**PREVIEW FEED**`,
        `FILE_ID: \`${fileId}\``,
        `---`,
        caption,
        `---`,
        `Klik reaksi ✅ pada pesan ini untuk ACC & upload ke Instagram.`,
      ].join('\n');

      await sendDiscord(DISCORD_CHANNEL_PREVIEW, previewMsg);
      await addReaction(DISCORD_CHANNEL_INBOX, msg.id, '🤖');
    } catch (err) {
      await sendDiscord(DISCORD_CHANNEL_LOG, `❌ Gagal memproses inbox (${msg.id}): ${err.message}`);
    }
  }
}

// 2. PROSES #preview-feed yang sudah di-ACC ✅ -> Instagram Graph API
async function processApproved() {
  const res = await fetch(`${DISCORD_API}/channels/${DISCORD_CHANNEL_PREVIEW}/messages?limit=10`, {
    headers: discordHeaders,
  });
  const messages = await res.json();
  if (!Array.isArray(messages)) return;

  for (const msg of messages.reverse()) {
    const isApproved = msg.reactions?.some((r) => r.emoji.name === '✅');
    const isPublished = msg.reactions?.some((r) => r.emoji.name === '🚀' && r.me);
    if (!isApproved || isPublished) continue;

    const idMatch = msg.content.match(/FILE_ID:\s*`([^`]+)`/);
    const captionMatch = msg.content.match(/---\n([\s\S]*?)\n---/);
    if (!idMatch || !captionMatch) continue;

    const fileId = idMatch[1];
    const caption = captionMatch[1].trim();
    const directImageUrl = `https://drive.google.com/uc?export=view&id=${fileId}`;

    try {
      // Tahap A: Create IG Media Container
      const createRes = await fetch(`https://graph.facebook.com/v21.0/${IG_USER_ID}/media`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          image_url: directImageUrl,
          caption,
          access_token: META_LONG_LIVED_TOKEN,
        }),
      });
      const createData = await createRes.json();
      if (!createData.id) throw new Error(JSON.stringify(createData));

      // Tahap B: Publish IG Media
      const pubRes = await fetch(`https://graph.facebook.com/v21.0/${IG_USER_ID}/media_publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          creation_id: createData.id,
          access_token: META_LONG_LIVED_TOKEN,
        }),
      });
      const pubData = await pubRes.json();
      if (!pubData.id) throw new Error(JSON.stringify(pubData));

      await addReaction(DISCORD_CHANNEL_PREVIEW, msg.id, '🚀');
      await sendDiscord(DISCORD_CHANNEL_LOG, `✅ Berhasil upload ke Instagram! (Media ID: \`${pubData.id}\`, Drive ID: \`${fileId}\`)`);
    } catch (err) {
      await sendDiscord(DISCORD_CHANNEL_LOG, `❌ Gagal upload ke IG (${fileId}): ${err.message}`);
    }
  }
}

async function main() {
  await processInbox();
  await processApproved();
}

main();
