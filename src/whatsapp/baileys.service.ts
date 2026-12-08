import makeWASocket, {
  DisconnectReason,
  WAMessageStubType,
  fetchLatestBaileysVersion,
  type WASocket,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { processUserMessage } from "./whatsapp.service";
import { useRedisAuthState } from "../redis/redis-auth.service";
import { pauseChat, resumeChat } from "../redis/session.service";
import { sendNtfyAlert } from "../notifications/ntfy.service";

let socket: WASocket | null = null;
let lastDecryptAlertAt = 0;
let consecutiveDisconnects = 0;
const RECONNECT_LOOP_ALERT_THRESHOLD = 5;

if (!process.env.NTFY_HEALTH_TOPIC) {
  console.warn("[WARN] NTFY_HEALTH_TOPIC is not set; bot health alerts are disabled.");
}

function sendBotHealthAlert(title: string, message: string) {
  sendNtfyAlert({
    topic: process.env.NTFY_HEALTH_TOPIC || "",
    title,
    message,
  }).catch((err) => console.error("💥 Failed to send health alert:", err));
}

export function getBaileysSocket(): WASocket {
  if (!socket) {
    throw new Error(
      "Baileys socket has not been initialized. Please ensure initBaileys() has completed before accessing the socket.",
    );
  }
  return socket;
}

export async function initBaileys() {
  const { state, saveCreds } = await useRedisAuthState("labcym_bot");
  const { version, isLatest } = await fetchLatestBaileysVersion();
  console.log(
    `Using Baileys version ${version.join(".")}, isLatest: ${isLatest}`,
  );

  socket = makeWASocket({
    version,
    logger: pino({ level: process.env.BAILEYS_LOG_LEVEL || "warn" }),
    printQRInTerminal: false,
    auth: state,
    generateHighQualityLinkPreview: true,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    shouldIgnoreJid: (jid) =>
      jid.endsWith("@broadcast") ||
      jid.endsWith("@newsletter") ||
      jid.endsWith("@g.us"),
  });

  if (!socket) {
    throw new Error(
      "Baileys socket has not been initialized. Please ensure initBaileys() has completed before accessing the socket.",
    );
  }

  const sock = socket;

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("\n📱 Scan this QR code with WhatsApp on your phone:\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "close") {
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      console.log(
        `Connection closed (status=${statusCode}, reason=${lastDisconnect?.error?.message ?? "none"})`,
      );
      // Drop the dead socket's listeners so they can't double-process messages after reconnect
      sock.ev.removeAllListeners("messages.upsert");
      sock.ev.removeAllListeners("connection.update");
      sock.ev.removeAllListeners("creds.update");

      consecutiveDisconnects++;
      // Unrecoverable codes (replaced session, bad session) reconnect forever without this
      if (consecutiveDisconnects === RECONNECT_LOOP_ALERT_THRESHOLD) {
        sendBotHealthAlert(
          "Labcym Bot: no logra reconectar",
          `El bot se ha desconectado ${consecutiveDisconnects} veces seguidas (último status=${statusCode}). Revisa los logs.`,
        );
      }

      if (shouldReconnect) {
        console.log("Reconnecting in 3s...");
        setTimeout(
          () =>
            initBaileys().catch((err) => {
              console.error("💥 Reconnect failed, exiting so systemd restarts us:", err);
              process.exit(1);
            }),
          3000,
        );
      } else {
        console.log(
          "Logged out from WhatsApp. Delete the baileys_auth:* keys in Redis and restart to re-scan.",
        );
        sendBotHealthAlert(
          "Labcym Bot: desconectado de WhatsApp",
          "El bot fue cerrado de sesión. Borra las llaves baileys_auth en Redis, reinicia y escanea el QR.",
        );
      }
    } else if (connection === "open") {
      consecutiveDisconnects = 0;
      console.log("✅ Successfully connected to WhatsApp via Baileys!");
    }
  });

  sock.ev.on("messages.upsert", async (m) => {
    console.log(`[DEBUG] messages.upsert type=${m.type} count=${m.messages.length}`);
    if (m.type !== "notify") return;

    const isDev = process.env.NODE_ENV !== "production";

    for (const msg of m.messages) {
      // Undecryptable messages arrive with no content; log them instead of dropping silently
      if (!msg.message) {
        console.warn(`[WARN] Empty message from ${msg.key.remoteJid} (stubType=${msg.messageStubType}, params=${msg.messageStubParameters?.join(",")})`);

        // Max one alert per hour so a burst of failures doesn't spam the phone
        const isDecryptFailure = msg.messageStubType === WAMessageStubType.CIPHERTEXT;
        if (isDecryptFailure && Date.now() - lastDecryptAlertAt > 3600_000) {
          lastDecryptAlertAt = Date.now();
          sendBotHealthAlert(
            "Labcym Bot: mensajes sin descifrar",
            `El bot no pudo descifrar un mensaje (${msg.messageStubParameters?.join(",") || "sin detalle"}). Puede que no esté respondiendo; revisa los logs o actualiza Baileys.`,
          );
        }
        continue;
      }

      const remoteJid = msg.key.remoteJid;
      if (!remoteJid) continue;

      // Ignore group messages (keep it 1-to-1)
      if (remoteJid.endsWith("@g.us")) {
        continue;
      }

      const botNumber = sock.user?.id
        ? sock.user.id.split(":")[0].replace(/\D/g, "")
        : null;
      const botLid = sock.user?.lid
        ? sock.user.lid.split(":")[0].replace(/\D/g, "")
        : null;

      // Extract phone / user identifier
      // When messaging from @lid or multi-device, remoteJid contains an internal LID (e.g. 224158789181491@lid).
      // 1. Check if msg.key has remoteJidAlt / participantAlt / participant
      // 2. Query Baileys internal signalRepository LID-to-PN mapping store
      // 3. Fallback to botNumber for self-chats or stripped remoteJid
      let rawPhone = remoteJid.replace("@s.whatsapp.net", "").replace("@lid", "").replace(/\D/g, "");

      const isLidSelfChat = Boolean(botLid && remoteJid.includes(botLid));
      const isPhoneSelfChat = Boolean(
        botNumber && (remoteJid.includes(botNumber) || rawPhone === botNumber),
      );
      const isSelfChat = isPhoneSelfChat || isLidSelfChat;

      if (isSelfChat && botNumber) {
        rawPhone = botNumber;
      } else if (remoteJid.endsWith("@lid")) {
        const altJid = msg.key.remoteJidAlt || msg.key.participantAlt || msg.key.participant;
        if (altJid && altJid.includes("@s.whatsapp.net")) {
          rawPhone = altJid.split("@")[0].split(":")[0].replace(/\D/g, "");
        } else {
          try {
            const mappedPn = await sock.signalRepository?.lidMapping?.getPNForLID(remoteJid);
            if (mappedPn) {
              rawPhone = mappedPn.split("@")[0].split(":")[0].replace(/\D/g, "");
            }
          } catch (e) {
            // Ignore LID mapping lookup errors
          }
        }
      }

      const recipientPhone = rawPhone;

      // Whitelist check: If ALLOWED_NUMBERS is set, only allow messages matching listed numbers
      const allowedNumbersEnv = process.env.ALLOWED_NUMBERS;
      if (allowedNumbersEnv) {
        const allowedList = allowedNumbersEnv
          .split(",")
          .map((n) => n.replace(/\D/g, ""))
          .filter(Boolean);

        const isAllowed = allowedList.some((allowed) =>
          recipientPhone.includes(allowed) || (botNumber && botNumber.includes(allowed))
        );

        if (!isAllowed) {
          console.log(`[DEBUG] Ignored message from ${remoteJid} (not in ALLOWED_NUMBERS whitelist)`);
          continue;
        }
      }

      // Extract message text / interactive selection / catalog product details
      const messageContent = msg.message;
      let userText =
        messageContent.conversation ||
        messageContent.extendedTextMessage?.text ||
        messageContent.buttonsResponseMessage?.selectedButtonId ||
        messageContent.templateButtonReplyMessage?.selectedId ||
        messageContent.listResponseMessage?.singleSelectReply?.selectedRowId ||
        "";

      if (!userText && messageContent.imageMessage?.caption) {
        userText = messageContent.imageMessage.caption;
      }

      // Check for Catalog Product inquiries
      const productInfo =
        messageContent.productMessage?.product ||
        messageContent.orderMessage ||
        (messageContent.extendedTextMessage?.contextInfo?.quotedMessage as any)?.productMessage?.product;

      const productTitle =
        productInfo?.title ||
        productInfo?.orderTitle ||
        (productInfo?.productId ? `Producto ID ${productInfo.productId}` : undefined);

      if (productTitle && !userText) {
        userText = `Consulta sobre producto: ${productTitle}`;
      }

      console.log(`[DEBUG] Msg from ${remoteJid}, fromMe=${msg.key.fromMe}, isDev=${isDev}, isSelfChat=${isSelfChat}, productTitle="${productTitle || ''}", text="${userText}"`);

      // If the message is sent by human staff from WhatsApp to an external client (not self-chat)
      if (msg.key.fromMe && !isSelfChat) {
        // If staff types #bot or #menu, reactivate the bot for this user
        if (userText.trim().toLowerCase() === "#bot" || userText.trim().toLowerCase() === "#menu") {
          await resumeChat(recipientPhone);
          console.log(`[STAFF] Bot reactivated for ${recipientPhone} via staff command`);
        } else {
          // Whenever human staff replies to a customer, keep the bot paused for 1 hour
          await pauseChat(recipientPhone, 3600);
          console.log(`[STAFF] Human agent replied to ${recipientPhone}. Extended pause by 1 hour.`);
        }
        continue;
      }

      // In production, ignore all messages sent by self (fromMe).
      // In dev mode, allow self-chat messages so you can test from your own phone.
      if (msg.key.fromMe && (!isDev || !isSelfChat)) {
        console.log(`[DEBUG] Ignored because fromMe is true and not recognized as dev self-chat`);
        continue;
      }

      // Prevent the bot from reacting to its own automated replies in self-chat
      if (
        msg.key.fromMe &&
        (userText.includes("LABCYM") ||
          userText.includes("Horarios de atención") ||
          userText.includes("Requisitos para Exámenes") ||
          userText.includes("Consulta sobre:") ||
          userText.includes("Entrega y Consulta"))
      ) {
        continue;
      }

      console.log(`📩 Processing message from ${remoteJid}: "${userText}"`);

      try {
        await processUserMessage({
          recipientPhone,
          remoteJid,
          userInput: userText || "",
          productTitle,
          ntfyTopic: process.env.NTFY_TOPIC || "",
        });
      } catch (error) {
        console.error(
          `💥 Error processing message for ${recipientPhone}:`,
          error,
        );
      }
    }
  });

  return socket;
}
