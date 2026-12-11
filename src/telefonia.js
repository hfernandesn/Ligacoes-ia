// Telnyx Call Control: atender, discar, transferir, desligar e receber eventos (webhooks).
import Telnyx from "telnyx";
import { EventEmitter } from "node:events";
import { db } from "./db.js";

// Lê as chaves na hora de usar (elas podem ser configuradas pelo painel sem reiniciar).
let _tx = null;
let _assinatura = "";
export function telnyx() {
  const { TELNYX_API_KEY, TELNYX_PUBLIC_KEY } = process.env;
  if (!TELNYX_API_KEY) return null;
  const assinatura = TELNYX_API_KEY + "|" + (TELNYX_PUBLIC_KEY || "");
  if (!_tx || assinatura !== _assinatura) {
    _tx = new Telnyx({ apiKey: TELNYX_API_KEY, publicKey: TELNYX_PUBLIC_KEY || null });
    _assinatura = assinatura;
  }
  return _tx;
}

// Avisos internos: "amd:<callControlId>" (resultado da detecção de caixa postal) e "fim:<callControlId>".
export const eventos = new EventEmitter();
eventos.setMaxListeners(1000);

const wsUrl = () => process.env.PUBLIC_URL.replace(/^http/, "ws") + "/telnyx/media";

// Áudio bidirecional: a Telnyx manda a voz do cliente e toca o áudio que devolvemos (PCMU = mu-law 8 kHz).
const STREAM = () => ({
  stream_url: wsUrl(),
  stream_track: "inbound_track",
  stream_bidirectional_mode: "rtp",
  stream_bidirectional_codec: "PCMU",
});

export async function discar({ empresa, numero, chamada }) {
  const tx = telnyx();
  if (!tx) throw new Error("Telnyx não configurada: cole a API Key da Telnyx em Configurações");
  const connectionId = process.env.TELNYX_CONNECTION_ID;
  if (!connectionId) throw new Error("Falta o ID do Call Control App da Telnyx em Configurações");
  const r = await tx.calls.dial({
    connection_id: connectionId,
    to: numero,
    from: empresa.telefone,
    webhook_url: `${process.env.PUBLIC_URL}/telnyx/webhook`,
    answering_machine_detection: "detect",
    ...STREAM(),
  });
  return r.data.call_control_id;
}

export const desligar = (ccid) => telnyx()?.calls.actions.hangup(ccid, {}).catch((e) => console.error("[telnyx] hangup:", e.message));
export const transferir = (ccid, para) =>
  telnyx()?.calls.actions.transfer(ccid, { to: para }).catch((e) => console.error("[telnyx] transfer:", e.message));

/** Lê e valida o webhook. Sem TELNYX_PUBLIC_KEY a assinatura não é conferida (só para testes). */
export async function lerWebhook(corpo, headers) {
  const publicKey = process.env.TELNYX_PUBLIC_KEY;
  if (publicKey) {
    const tx = telnyx() || new Telnyx({ apiKey: "sem-chave", publicKey });
    return tx.webhooks.unwrap(corpo, { headers });
  }
  if (process.env.NODE_ENV === "production") throw new Error("Defina TELNYX_PUBLIC_KEY para validar os webhooks");
  return JSON.parse(corpo);
}

/** Trata os eventos de ligação. `aoFinalizar(chamada, status)` roda quando a ligação termina. */
export async function tratarEvento(evento, aoFinalizar) {
  const tipo = evento?.data?.event_type;
  const p = evento?.data?.payload || {};
  const ccid = p.call_control_id;
  if (!ccid) return;

  if (tipo === "call.initiated" && p.direction === "incoming") {
    const empresa = db.find("empresas", (e) => e.telefone === p.to) || db.list("empresas")[0];
    if (!empresa) return desligar(ccid);
    db.insert("chamadas", {
      empresaId: empresa.id,
      direcao: "entrada",
      callControlId: ccid,
      numeroCliente: p.from,
      status: "tocando",
      inicioEm: new Date().toISOString(),
    });
    await telnyx().calls.actions.answer(ccid, STREAM());
    return;
  }

  const chamada = db.find("chamadas", (c) => c.callControlId === ccid);
  if (!chamada) return;

  if (tipo === "call.answered") {
    db.update("chamadas", chamada.id, { status: "em_andamento", atendidaEm: new Date().toISOString() });
  } else if (tipo === "call.machine.detection.ended") {
    db.update("chamadas", chamada.id, { atendidoPor: p.result });
    eventos.emit(`amd:${ccid}`, p.result); // "human" | "machine" | "not_sure"
  } else if (tipo === "call.hangup") {
    eventos.emit(`fim:${ccid}`);
    const inicio = chamada.atendidaEm ? Date.parse(chamada.atendidaEm) : null;
    if (inicio) db.update("chamadas", chamada.id, { duracaoSeg: Math.round((Date.now() - inicio) / 1000) });
    const status = chamada.atendidaEm ? "completed" : p.hangup_cause === "user_busy" ? "busy" : "no-answer";
    await aoFinalizar(chamada, chamada.transferida ? "transferida" : status, p.hangup_cause);
  }
}
