// Ouvir (Deepgram) e falar (Cartesia). Áudio de telefone: mu-law 8 kHz, mono.
import WebSocket from "ws";

const DG_MODEL = process.env.DEEPGRAM_MODEL || "nova-3";
// "multi" = reconhece vários idiomas (português, inglês, espanhol...) na mesma ligação.
const DG_LANG = process.env.DEEPGRAM_LANGUAGE || "multi";
const CARTESIA_VERSION = process.env.CARTESIA_VERSION || "2026-03-01";
const CARTESIA_MODEL = process.env.CARTESIA_MODEL || "sonic-3";

/**
 * Abre a transcrição ao vivo da Deepgram.
 * Chama onParcial(texto) enquanto o cliente fala e onFrase(texto) quando ele termina de falar.
 */
export function abrirDeepgram({ onParcial, onFrase, onErro }) {
  const params = new URLSearchParams({
    model: DG_MODEL,
    language: DG_LANG,
    encoding: "mulaw",
    sample_rate: "8000",
    channels: "1",
    interim_results: "true",
    smart_format: "true",
    endpointing: process.env.DEEPGRAM_ENDPOINTING_MS || "400",
    utterance_end_ms: "1200",
    vad_events: "true",
  });
  const ws = new WebSocket(`${process.env.DEEPGRAM_URL || "wss://api.deepgram.com"}/v1/listen?${params}`, {
    headers: { Authorization: `Token ${process.env.DEEPGRAM_API_KEY}` },
  });

  let partes = []; // trechos finais (is_final) da frase atual
  const fechaFrase = () => {
    const texto = partes.join(" ").trim();
    partes = [];
    if (texto) onFrase(texto);
  };

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === "Results") {
      const texto = msg.channel?.alternatives?.[0]?.transcript?.trim() || "";
      if (texto) onParcial?.(texto);
      if (msg.is_final && texto) partes.push(texto);
      if (msg.speech_final) fechaFrase();
    } else if (msg.type === "UtteranceEnd") {
      fechaFrase(); // fallback quando speech_final não chega (ex.: ruído de fundo)
    }
  });
  ws.on("error", (e) => onErro?.(e));

  const keepAlive = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "KeepAlive" }));
  }, 5000);
  const pendentes = [];
  ws.on("open", () => pendentes.splice(0).forEach((b) => ws.send(b)));

  return {
    enviar(audio) {
      if (ws.readyState === WebSocket.OPEN) ws.send(audio);
      else if (ws.readyState === WebSocket.CONNECTING && pendentes.length < 250) pendentes.push(audio);
    },
    fechar() {
      clearInterval(keepAlive);
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "CloseStream" }));
      setTimeout(() => ws.terminate(), 1000);
    },
  };
}

/**
 * Gera a fala na Cartesia e entrega o áudio (mu-law 8 kHz) em pedaços, conforme chega.
 */
export async function* sintetizar(texto, { vozId, signal }) {
  const resp = await fetch(`${process.env.CARTESIA_URL || "https://api.cartesia.ai"}/tts/bytes`, {
    method: "POST",
    signal,
    headers: {
      "Cartesia-Version": CARTESIA_VERSION,
      "X-API-Key": process.env.CARTESIA_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model_id: CARTESIA_MODEL,
      transcript: texto,
      voice: { mode: "id", id: vozId || process.env.CARTESIA_VOICE_ID },
      output_format: { container: "raw", encoding: "pcm_mulaw", sample_rate: 8000 },
      language: "pt",
    }),
  });
  if (!resp.ok) throw new Error(`Cartesia ${resp.status}: ${await resp.text()}`);
  for await (const chunk of resp.body) yield Buffer.from(chunk);
}
