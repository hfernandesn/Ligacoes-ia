// Uma sessão por ligação: recebe o áudio da Telnyx, transcreve (Deepgram), pensa (Claude),
// fala (Cartesia) e devolve o áudio para a Telnyx. Permite interromper o agente falando por cima.
import { db } from "./db.js";
import { responder } from "./agente.js";
import { abrirDeepgram, sintetizar } from "./voz.js";
import { eventos, desligar, transferir } from "./telefonia.js";

const FRAME = 160; // 20 ms de mu-law 8 kHz
const ADIANTAMENTO_MS = 200; // quanto áudio mandamos à frente do tempo real
const SILENCIO_MS = Number(process.env.SILENCIO_SEG || 9) * 1000;

const dormir = (ms, signal) =>
  new Promise((ok) => {
    if (ms <= 0 || signal?.aborted) return ok();
    const t = setTimeout(ok, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), ok()), { once: true });
  });

const registrar = (chamada, quem, texto) => {
  (chamada.transcricao ??= []).push({ quem, texto, em: new Date().toISOString() });
  db.save();
};

class Sessao {
  constructor(ws, chamada, empresa) {
    Object.assign(this, { ws, chamada, empresa, ccid: chamada.callControlId });
    this.falando = null; // AbortController da fala atual
    this.fila = "";
    this.processando = false;
    this.silencios = 0;
    this.acabou = false;
    this.dg = abrirDeepgram({
      onParcial: (t) => this.aoOuvirParcial(t),
      onFrase: (t) => this.aoOuvirFrase(t),
      onErro: (e) => console.error("[deepgram]", e.message),
    });
    this.fimHandler = () => this.encerrar();
    eventos.once(`fim:${this.ccid}`, this.fimHandler);
    this.iniciar().catch((e) => console.error("[sessao]", e));
  }

  async iniciar() {
    if (this.chamada.direcao === "saida") {
      // Espera a detecção de caixa postal (no máximo 4 s) antes de cumprimentar.
      const amd = await new Promise((ok) => {
        const t = setTimeout(() => ok("not_sure"), 4000);
        eventos.once(`amd:${this.ccid}`, (r) => (clearTimeout(t), ok(r)));
      });
      if (amd === "machine") {
        const recado =
          this.empresa.recadoCaixaPostal ||
          `Olá, aqui é da ${this.empresa.nome}. Tentamos falar com você e retornaremos em breve. Obrigado!`;
        registrar(this.chamada, "agente", recado);
        await this.falar(recado);
        return desligar(this.ccid);
      }
    }
    registrar(this.chamada, "agente", this.empresa.saudacao);
    await this.falar(this.empresa.saudacao);
    this.armarSilencio();
  }

  ouvir(audio) {
    if (!this.acabou) this.dg.enviar(audio);
  }

  aoOuvirParcial(texto) {
    clearTimeout(this.timerSilencio);
    // Cliente falou por cima: o agente para de falar na hora.
    if (this.falando && texto.split(/\s+/).length >= 2) this.interromper();
  }

  aoOuvirFrase(texto) {
    if (this.acabou) return;
    this.silencios = 0;
    registrar(this.chamada, "cliente", texto);
    this.fila = (this.fila + " " + texto).trim();
    if (!this.processando) this.processar();
  }

  async processar() {
    this.processando = true;
    try {
      while (this.fila && !this.acabou) {
        const texto = this.fila;
        this.fila = "";
        const { fala, acao } = await responder(this.chamada, this.empresa, texto);
        if (this.acabou) return;
        // Se o cliente continuou falando enquanto o agente pensava, responde ao conjunto.
        if (this.fila && !acao) continue;
        registrar(this.chamada, "agente", fala);
        const completa = await this.falar(fala);
        if (acao === "encerrar") {
          this.acabou = true;
          return desligar(this.ccid);
        }
        if (acao === "transferir" && this.empresa.numeroTransferencia) {
          this.acabou = true;
          db.update("chamadas", this.chamada.id, { transferida: true });
          return transferir(this.ccid, this.empresa.numeroTransferencia);
        }
        if (!completa && !this.fila) break; // interrompido: espera a próxima frase do cliente
      }
    } finally {
      this.processando = false;
      if (!this.acabou) this.armarSilencio();
    }
  }

  /** Fala o texto. Retorna false se foi interrompido. */
  async falar(texto) {
    this.interromper();
    const ctrl = new AbortController();
    this.falando = ctrl;
    let buffer = Buffer.alloc(0);
    let enviadoMs = 0;
    const t0 = Date.now();
    const enviar = async (frame) => {
      await dormir(enviadoMs - (Date.now() - t0) - ADIANTAMENTO_MS, ctrl.signal);
      if (ctrl.signal.aborted || this.ws.readyState !== 1) return;
      this.ws.send(JSON.stringify({ event: "media", media: { payload: frame.toString("base64") } }));
      enviadoMs += (frame.length / 8000) * 1000;
    };
    try {
      for await (const chunk of sintetizar(texto, { vozId: this.empresa.vozCartesia, signal: ctrl.signal })) {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= FRAME && !ctrl.signal.aborted) {
          await enviar(buffer.subarray(0, FRAME));
          buffer = buffer.subarray(FRAME);
        }
      }
      if (buffer.length && !ctrl.signal.aborted) await enviar(buffer);
      await dormir(enviadoMs - (Date.now() - t0), ctrl.signal); // espera o áudio terminar de tocar
    } catch (e) {
      if (!ctrl.signal.aborted) console.error("[cartesia]", e.message);
    }
    if (this.falando === ctrl) this.falando = null;
    return !ctrl.signal.aborted;
  }

  interromper() {
    if (!this.falando) return;
    this.falando.abort();
    this.falando = null;
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify({ event: "clear" }));
  }

  armarSilencio() {
    clearTimeout(this.timerSilencio);
    this.timerSilencio = setTimeout(async () => {
      if (this.acabou || this.processando || this.falando) return;
      this.silencios++;
      if (this.silencios >= 3) {
        this.acabou = true;
        const tchau = "Parece que a ligação está muda. Vou encerrar, mas pode nos ligar quando quiser. Até logo!";
        registrar(this.chamada, "agente", tchau);
        await this.falar(tchau);
        return desligar(this.ccid);
      }
      await this.falar("Alô? Você ainda está aí?");
      this.armarSilencio();
    }, SILENCIO_MS);
  }

  encerrar() {
    if (this.fechada) return;
    this.fechada = this.acabou = true;
    this.interromper();
    clearTimeout(this.timerSilencio);
    eventos.off(`fim:${this.ccid}`, this.fimHandler);
    this.dg.fechar();
  }
}

/** Liga um WebSocket de mídia da Telnyx a uma sessão. */
export function tratarMidia(ws) {
  let sessao = null;
  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.event === "start") {
      const ccid = msg.start?.call_control_id;
      const chamada = db.find("chamadas", (c) => c.callControlId === ccid);
      const empresa = chamada && db.get("empresas", chamada.empresaId);
      if (!empresa) return ws.close();
      sessao = new Sessao(ws, chamada, empresa);
    } else if (msg.event === "media" && sessao) {
      const payload = msg.media?.payload;
      if (payload) sessao.ouvir(Buffer.from(payload, "base64"));
    } else if (msg.event === "stop") {
      sessao?.encerrar();
    }
  });
  ws.on("close", () => sessao?.encerrar());
  ws.on("error", () => sessao?.encerrar());
}
