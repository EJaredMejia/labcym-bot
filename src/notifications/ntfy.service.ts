import { createFetch } from "@better-fetch/fetch";

const ntfyFetch = createFetch({
  baseURL: "https://ntfy.sh",
  headers: {
    "Content-Type": "application/json",
  },
  throw: false,
});

export interface SendNtfyAlertParams {
  topic: string;
  clientPhone?: string;
  title?: string;
  message?: string;
}

export async function sendNtfyAlert(params: SendNtfyAlertParams): Promise<void> {
  const { topic, clientPhone, title, message } = params;
  if (!topic) return;

  const alertTitle = title ?? "Labcym: Solicitud de Atención al cliente";
  const alertBody =
    message ??
    `El cliente +${clientPhone} está solicitando atención personalizada. Toca para abrir WhatsApp.`;

  const headers: Record<string, string> = {
    Title: alertTitle,
    Priority: "urgent",
    Tags: "rotating_light,whatsapp",
  };

  // Only customer alerts get a tap-to-open chat link
  if (clientPhone) {
    const chatUrl = `https://wa.me/${clientPhone}`;
    headers.Click = chatUrl;
    headers.Actions = `view, Abrir Chat WhatsApp, ${chatUrl}`;
  }

  const { error } = await ntfyFetch(`/${topic}`, {
    method: "POST",
    headers,
    body: alertBody,
  });

  if (error) {
    console.error(`💥 ntfy alert to "${topic}" failed:`, error);
  }
}

