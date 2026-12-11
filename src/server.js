import "dotenv/config";
import express from "express";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import { db } from "./db.js";
import { responder, resumir } from "./agente.js";
import { telnyx, discar as discarTelnyx, lerWebhook, tratarEvento } from "./telefonia.js";
import { tratarMidia } from "./sessao.js";
import { aplicarConfigSalva, listarConfig, salvarConfig, precisaCriarSenha, criarSenha, senhaConfere } from "./config.js";
import { DISCO_PERMANENTE } from "./db.js";

aplicarConfigSalva(); // chaves salvas pelo painel valem antes de tudo

const { PORT = 3000 } = process.env;
// No Render, o endereço público vem pronto em RENDER_EXTERNAL_URL.
process.env.PUBLIC_URL ||= process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
const { PUBLIC_URL } = process.env;

const app = express();

// ======================= Utilidades =======================
const sem = (c) => {
  const { mensagens, ...resto } = c;
  return resto;
};

function registrar(chamada, quem, texto) {
  (chamada.transcricao ??= []).push({ quem, texto, em: new Date().toISOString() });
}

async function finalizar(chamada, status, causa) {
  if (chamada.finalizada) return;
  const empresa = db.get("empresas", chamada.empresaId);
  db.update("chamadas", chamada.id, { status, causaFim: causa, finalizada: true, fimEm: new Date().toISOString() });
  if (empresa) {
    const analise = await resumir(chamada, empresa);
    if (analise) db.update("chamadas", chamada.id, { analise });
  }
}

// ======================= Webhooks da Telnyx =======================
// No Call Control App da Telnyx, configure o Webhook URL: {PUBLIC_URL}/telnyx/webhook
app.post("/telnyx/webhook", express.raw({ type: "*/*" }), async (req, res) => {
  let evento;
  try {
    evento = await lerWebhook(req.body.toString("utf8"), req.headers);
  } catch (err) {
    console.error("[telnyx] webhook recusado:", err.message);
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  tratarEvento(evento, finalizar).catch((e) => console.error("[telnyx] evento:", e.message));
});

app.get("/saude", (req, res) => res.json({ ok: true })); // usado pelo Render para saber se está no ar
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.resolve("public")));

// ======================= API do painel =======================
const api = express.Router();
// Primeiro acesso: cria a senha do painel (só funciona enquanto não houver senha).
api.post("/criar-senha", (req, res) => {
  try {
    criarSenha(req.body?.senha);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ erro: err.message });
  }
});
api.use((req, res, next) => {
  if (precisaCriarSenha()) return res.status(401).json({ erro: "Crie a senha do painel", criarSenha: true });
  const token = (req.get("Authorization") || "").replace(/^Bearer /, "");
  return senhaConfere(token) ? next() : res.status(401).json({ erro: "Senha incorreta" });
});

api.get("/config", (req, res) => res.json(listarConfig()));
api.put("/config", (req, res) => res.json({ salvas: salvarConfig(req.body), config: listarConfig() }));

const CAMPOS_EMPRESA = [
  "nome", "telefone", "nomeAgente", "saudacao", "objetivo", "baseConhecimento",
  "numeroTransferencia", "vozCartesia", "recadoCaixaPostal", "horarioInicio", "horarioFim",
];
const pick = (o) => Object.fromEntries(CAMPOS_EMPRESA.filter((k) => k in o).map((k) => [k, o[k]]));

api.get("/status", (req, res) =>
  res.json({
    telnyx: !!telnyx(),
    deepgram: !!process.env.DEEPGRAM_API_KEY,
    cartesia: !!process.env.CARTESIA_API_KEY && !!process.env.CARTESIA_VOICE_ID,
    claude: !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
    publicUrl: PUBLIC_URL,
    protegido: true,
    discoPermanente: DISCO_PERMANENTE || !!process.env.DB_FILE,
  }),
);

api.get("/empresas", (req, res) => res.json(db.list("empresas")));
api.post("/empresas", (req, res) => {
  const dados = pick(req.body);
  if (!dados.nome) return res.status(400).json({ erro: "Informe o nome da empresa" });
  dados.saudacao ||= `Olá! Você está falando com a ${dados.nome}. Como posso ajudar?`;
  res.status(201).json(db.insert("empresas", dados));
});
api.put("/empresas/:id", (req, res) => {
  const e = db.update("empresas", req.params.id, pick(req.body));
  e ? res.json(e) : res.status(404).json({ erro: "Empresa não encontrada" });
});
api.delete("/empresas/:id", (req, res) => res.json({ ok: db.remove("empresas", req.params.id) }));

function dentroDoHorario(empresa) {
  const h = Number(new Date().toLocaleString("en-US", { timeZone: process.env.TZ_EMPRESA || "America/Sao_Paulo", hour: "numeric", hour12: false }));
  return h >= Number(empresa.horarioInicio ?? 8) && h < Number(empresa.horarioFim ?? 20);
}

async function discar(empresa, numero, contexto, campanhaId) {
  if (!empresa.telefone) throw new Error("A empresa não tem número da Telnyx cadastrado");
  const chamada = db.insert("chamadas", {
    empresaId: empresa.id, direcao: "saida", numeroCliente: numero, contexto, campanhaId,
    status: "discando", inicioEm: new Date().toISOString(),
  });
  try {
    const callControlId = await discarTelnyx({ empresa, numero, chamada });
    db.update("chamadas", chamada.id, { callControlId });
  } catch (err) {
    db.update("chamadas", chamada.id, { status: "failed", finalizada: true, erro: err.message });
    throw err;
  }
  return chamada;
}

api.post("/ligar", async (req, res) => {
  const empresa = db.get("empresas", req.body.empresaId);
  if (!empresa) return res.status(404).json({ erro: "Empresa não encontrada" });
  if (!req.body.numero) return res.status(400).json({ erro: "Informe o número (formato +5511999999999)" });
  if (!req.body.ignorarHorario && !dentroDoHorario(empresa))
    return res.status(400).json({ erro: "Fora do horário permitido de ligações para esta empresa" });
  try {
    res.status(201).json(sem(await discar(empresa, req.body.numero, req.body.contexto)));
  } catch (err) {
    res.status(500).json({ erro: err.message });
  }
});

// Campanha: liga para uma lista de contatos, um por vez, respeitando o intervalo e o horário.
api.post("/campanha", (req, res) => {
  const empresa = db.get("empresas", req.body.empresaId);
  if (!empresa) return res.status(404).json({ erro: "Empresa não encontrada" });
  const contatos = (req.body.contatos || []).filter((c) => c.numero);
  if (!contatos.length) return res.status(400).json({ erro: "Nenhum contato válido" });
  const campanhaId = crypto.randomUUID();
  const intervalo = Math.max(10, Number(req.body.intervaloSeg) || 60) * 1000;
  let i = 0;
  const proximo = async () => {
    if (i >= contatos.length) return;
    if (!dentroDoHorario(empresa)) return setTimeout(proximo, 10 * 60 * 1000); // tenta de novo em 10 min
    const c = contatos[i++];
    try {
      await discar(empresa, c.numero, c.contexto, campanhaId);
    } catch (err) {
      console.error("[campanha]", c.numero, err.message);
    }
    setTimeout(proximo, intervalo);
  };
  proximo();
  res.status(202).json({ campanhaId, total: contatos.length });
});

api.get("/chamadas", (req, res) => {
  const lista = db.filter("chamadas", (c) => !req.query.empresaId || c.empresaId === req.query.empresaId);
  res.json(lista.slice(-500).reverse().map(sem));
});
api.get("/chamadas/:id", (req, res) => {
  const c = db.get("chamadas", req.params.id);
  c ? res.json(sem(c)) : res.status(404).json({ erro: "Chamada não encontrada" });
});
api.get("/agendamentos", (req, res) => res.json([...db.list("agendamentos")].reverse()));
api.get("/leads", (req, res) => res.json([...db.list("leads")].reverse()));

api.get("/estatisticas", (req, res) => {
  const ch = db.list("chamadas").filter((c) => c.direcao !== "simulacao");
  res.json({
    total: ch.length,
    entrada: ch.filter((c) => c.direcao === "entrada").length,
    saida: ch.filter((c) => c.direcao === "saida").length,
    atendidas: ch.filter((c) => c.status === "completed").length,
    transferidas: ch.filter((c) => c.transferida).length,
    agendamentos: db.list("agendamentos").length,
    leads: db.list("leads").length,
    duracaoMedia: Math.round(ch.reduce((s, c) => s + (c.duracaoSeg || 0), 0) / (ch.filter((c) => c.duracaoSeg).length || 1)),
  });
});

// Simulador: testa o agente por texto, sem telefone (usa exatamente o mesmo motor).
api.post("/simulador", (req, res) => {
  const empresa = db.get("empresas", req.body.empresaId);
  if (!empresa) return res.status(404).json({ erro: "Empresa não encontrada" });
  const chamada = db.insert("chamadas", {
    empresaId: empresa.id, direcao: "simulacao", numeroCliente: "simulador",
    status: "em_andamento", inicioEm: new Date().toISOString(),
  });
  registrar(chamada, "agente", empresa.saudacao);
  res.status(201).json({ chamadaId: chamada.id, fala: empresa.saudacao });
});
api.post("/simulador/:id", async (req, res) => {
  const chamada = db.get("chamadas", req.params.id);
  const empresa = chamada && db.get("empresas", chamada.empresaId);
  if (!empresa) return res.status(404).json({ erro: "Simulação não encontrada" });
  if (chamada.finalizada) return res.status(400).json({ erro: "Ligação já encerrada" });
  const texto = String(req.body.texto || "").trim();
  registrar(chamada, "cliente", texto);
  const r = await responder(chamada, empresa, texto);
  registrar(chamada, "agente", r.fala);
  db.save();
  if (r.acao) finalizar(chamada, r.acao === "transferir" ? "transferida" : "completed");
  res.json(r);
});

app.use("/api", api);

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  if (new URL(req.url, "http://x").pathname !== "/telnyx/media") return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => tratarMidia(ws));
});

server.listen(PORT, () => {
  console.log(`📞 Ligações IA rodando em http://localhost:${PORT}`);
  console.log(`   Webhook Telnyx: ${PUBLIC_URL}/telnyx/webhook`);
  const faltando = [
    ["TELNYX_API_KEY", process.env.TELNYX_API_KEY], ["TELNYX_CONNECTION_ID", process.env.TELNYX_CONNECTION_ID],
    ["DEEPGRAM_API_KEY", process.env.DEEPGRAM_API_KEY], ["CARTESIA_API_KEY", process.env.CARTESIA_API_KEY],
    ["CARTESIA_VOICE_ID", process.env.CARTESIA_VOICE_ID],
  ].filter(([, v]) => !v).map(([k]) => k);
  if (faltando.length) console.log(`   ⚠ Falta configurar: ${faltando.join(", ")} (configure em Painel → Configurações)`);
  if (!process.env.TELNYX_PUBLIC_KEY) console.log("   ⚠ TELNYX_PUBLIC_KEY vazio: webhooks sem verificação de assinatura.");
  if (precisaCriarSenha()) console.log("   ⚠ Painel sem senha: abra o painel e crie a senha no primeiro acesso.");
  if (!DISCO_PERMANENTE && !process.env.DB_FILE) console.log("   ⚠ Sem disco permanente: dados e configurações somem ao reiniciar (no Render, adicione um disco em /var/data).");
});
