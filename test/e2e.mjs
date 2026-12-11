// Teste de ponta a ponta com serviços falsos (Telnyx, Deepgram, Cartesia, Anthropic). Rode: npm test
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import http from "node:http";
const require = createRequire(import.meta.url);
const express = require("express");
const { WebSocketServer, WebSocket } = require("ws");

const APP = "http://localhost:4000";
const log = [];
const ev = (s) => { log.push(s); console.log("  •", s); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function esperar(fn, ms = 8000, nome = "") {
  const t = Date.now();
  while (Date.now() - t < ms) { if (fn()) return; await sleep(50); }
  throw new Error("timeout esperando: " + nome);
}

// ---------- falsos ----------
const fake = express();
fake.use(express.json());
const telnyxCalls = [];
fake.post("/v2/calls/:id/actions/:acao", (req, res) => { telnyxCalls.push({ id: req.params.id, acao: req.params.acao, body: req.body }); ev(`Telnyx ${req.params.acao} ${req.params.id} ${JSON.stringify(req.body).slice(0, 120)}`); res.json({ data: { result: "ok" } }); });
fake.post("/v2/calls", (req, res) => { telnyxCalls.push({ acao: "dial", body: req.body }); ev("Telnyx dial " + JSON.stringify(req.body)); res.json({ data: { call_control_id: "cc-out", call_leg_id: "l", call_session_id: "s", is_alive: true, record_type: "call" } }); });

const ttsPedidos = [];
fake.post("/tts/bytes", async (req, res) => {
  ttsPedidos.push(req.body);
  if (req.get("X-API-Key") !== "cart-key" || !req.get("Cartesia-Version")) return res.status(401).end();
  const ms = req.body.transcript.length > 60 ? 3000 : 400; // fala longa = 3 s
  const total = (ms / 1000) * 8000;
  for (let i = 0; i < total; i += 800) { res.write(Buffer.alloc(Math.min(800, total - i), 0xff)); await sleep(5); }
  res.end();
});

const claudeReqs = [];
let roteiro = [];
fake.post("/v1/messages", (req, res) => {
  claudeReqs.push(req.body);
  const r = roteiro.shift() || { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" };
  res.json({ id: "msg_" + claudeReqs.length, type: "message", role: "assistant", model: req.body.model, stop_reason: r.stop_reason, stop_sequence: null, content: r.content, usage: { input_tokens: 10, output_tokens: 10 } });
});

const srv = http.createServer(fake);
const dgWss = new WebSocketServer({ noServer: true });
let dg = null, dgQuery = null, dgAuth = null, dgBytes = 0;
srv.on("upgrade", (req, s, h) => dgWss.handleUpgrade(req, s, h, (ws) => {
  dg = ws; dgQuery = new URL(req.url, "http://x").searchParams; dgAuth = req.headers.authorization;
  ws.on("message", (m, bin) => { if (bin) dgBytes += m.length; });
}));
await new Promise((r) => srv.listen(4100, r));
const dgDiz = (texto, final = true) => dg.send(JSON.stringify({ type: "Results", is_final: final, speech_final: final, channel: { alternatives: [{ transcript: texto }] } }));

// ---------- app ----------
const app = spawn("node", ["src/server.js"], {
  cwd: new URL("..", import.meta.url).pathname,
  env: { ...process.env, PORT: "4000", PUBLIC_URL: APP, DB_FILE: `${(await import("node:os")).tmpdir()}/ligacoes-ia-teste-${Date.now()}.json`,
    TELNYX_API_KEY: "tx", TELNYX_BASE_URL: "http://localhost:4100/v2", TELNYX_CONNECTION_ID: "conn-1",
    DEEPGRAM_API_KEY: "dg-key", DEEPGRAM_URL: "ws://localhost:4100", CARTESIA_API_KEY: "cart-key", CARTESIA_VOICE_ID: "voz-pt",
    CARTESIA_URL: "http://localhost:4100", ANTHROPIC_API_KEY: "sk-test", ANTHROPIC_BASE_URL: "http://localhost:4100", SILENCIO_SEG: "60", ADMIN_TOKEN: "senha-teste" },
});
app.stdout.on("data", (d) => process.stdout.write("  [app] " + d));
app.stderr.on("data", (d) => process.stdout.write("  [app-err] " + d));
await sleep(1500);

const j = (url, body) => fetch(APP + url, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", Authorization: "Bearer senha-teste" }, body: body && JSON.stringify(body) }).then((r) => r.json());
const empresa = await j("/api/empresas", { nome: "Clínica Sorriso", telefone: "+551140000000", saudacao: "Olá, Clínica Sorriso!", numeroTransferencia: "+5511988887777" });
const webhook = (event_type, payload) => fetch(APP + "/telnyx/webhook", { method: "POST", body: JSON.stringify({ data: { event_type, payload } }) });

let ok = true;
const check = (cond, msg) => { console.log((cond ? "✅ " : "❌ ") + msg); if (!cond) ok = false; };

try {
  console.log("\n== Ligação recebida ==");
  await webhook("call.initiated", { call_control_id: "cc-in", direction: "incoming", from: "+5511999990000", to: "+551140000000" });
  await esperar(() => telnyxCalls.some((c) => c.acao === "answer"), 3000, "answer");
  const ans = telnyxCalls.find((c) => c.acao === "answer").body;
  check(ans.stream_url === "ws://localhost:4000/telnyx/media" && ans.stream_bidirectional_mode === "rtp" && ans.stream_bidirectional_codec === "PCMU" && ans.stream_track === "inbound_track", "answer com stream bidirecional PCMU");
  await webhook("call.answered", { call_control_id: "cc-in" });

  const midia = []; let clears = 0;
  const ws = new WebSocket("ws://localhost:4000/telnyx/media");
  ws.on("message", (m) => { const x = JSON.parse(m); if (x.event === "media") midia.push(Buffer.from(x.media.payload, "base64").length); if (x.event === "clear") clears++; });
  await new Promise((r) => ws.on("open", r));
  ws.send(JSON.stringify({ event: "connected", version: "1.0.0" }));
  ws.send(JSON.stringify({ event: "start", stream_id: "st1", start: { call_control_id: "cc-in", media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 } } }));
  const audioCliente = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 0x7f).toString("base64") } })), 20);

  await esperar(() => dg, 3000, "deepgram conectar");
  check(dgAuth === "Token dg-key" && dgQuery.get("encoding") === "mulaw" && dgQuery.get("sample_rate") === "8000" && dgQuery.get("language") === "multi", "Deepgram: auth e parâmetros mu-law 8k multilíngue");
  await esperar(() => midia.length >= 20, 3000, "saudação tocar");
  check(ttsPedidos[0]?.transcript === "Olá, Clínica Sorriso!" && ttsPedidos[0].output_format.encoding === "pcm_mulaw" && ttsPedidos[0].output_format.sample_rate === 8000, "Saudação sintetizada na Cartesia (mu-law 8k)");
  const t0 = Date.now(); const n0 = midia.length;
  await sleep(1000);
  check(dgBytes > 0, `Áudio do cliente chegou na Deepgram (${dgBytes} bytes)`);
  check(midia.every((n) => n <= 160), "Áudio enviado em quadros de 20 ms");

  console.log("\n== Turno 1: resposta longa + interrupção ==");
  roteiro.push({ stop_reason: "end_turn", content: [{ type: "text", text: "Claro! Temos horários de segunda a sexta, das oito da manhã às seis da tarde. Qual dia fica melhor pra você?" }] });
  const antes = midia.length;
  dgDiz("quero marcar uma avaliação");
  await esperar(() => claudeReqs.length === 1, 3000, "claude 1");
  const r1 = claudeReqs[0];
  check(r1.model === "claude-opus-5-5" && r1.fallbacks === "default" && r1.tools.length === 4 && r1.output_config.effort === "low", "Claude chamado com modelo, ferramentas, effort e fallback");
  check(String(r1.messages[0].content).includes("quero marcar uma avaliação"), "Fala do cliente enviada ao Claude");
  await esperar(() => midia.length > antes + 20, 3000, "resposta tocando");
  const tFalaIni = Date.now();
  await sleep(500);
  dgDiz("espera", false); dgDiz("espera um pouco", false); // cliente fala por cima
  await esperar(() => clears > 0, 2000, "clear");
  check(Date.now() - tFalaIni < 2500, "Interrupção: agente parou de falar (evento clear) antes do fim da fala de 3 s");
  const aposClear = midia.length; await sleep(600);
  check(midia.length - aposClear <= 2, "Nenhum áudio enviado depois da interrupção");

  console.log("\n== Turno 2: ferramenta (agendar) + encerrar ==");
  roteiro.push({ stop_reason: "tool_use", content: [
    { type: "text", text: "Perfeito, agendado para terça às dez. Até logo!" },
    { type: "tool_use", id: "tu1", name: "agendar_compromisso", input: { nome_cliente: "João", data_hora: "2026-12-15 10:00", assunto: "Avaliação", observacoes: "" } },
    { type: "tool_use", id: "tu2", name: "encerrar_ligacao", input: { motivo: "agendado" } } ] });
  dgDiz("pode ser terça às dez, meu nome é João");
  await esperar(() => telnyxCalls.some((c) => c.acao === "hangup"), 6000, "hangup");
  check(claudeReqs.length === 2, "Encerrou sem chamada extra ao Claude");
  const ag = await j("/api/agendamentos");
  check(ag.length === 1 && ag[0].nome_cliente === "João" && ag[0].telefone === "+5511999990000", "Agendamento salvo com telefone do cliente");
  check(telnyxCalls.find((c) => c.acao === "hangup").id === "cc-in", "Telnyx hangup na ligação certa");

  console.log("\n== Fim da ligação e resumo ==");
  roteiro.push({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ resumo: "Cliente agendou avaliação.", sentimento: "positivo", resultado: "agendado", proximos_passos: "Confirmar na véspera" }) }] });
  await webhook("call.hangup", { call_control_id: "cc-in", hangup_cause: "normal_clearing" });
  clearInterval(audioCliente); ws.close();
  await sleep(800);
  const chamadas = await j("/api/chamadas");
  const c = chamadas.find((x) => x.callControlId === "cc-in");
  check(c.finalizada && c.status === "completed" && c.analise?.resultado === "agendado", "Chamada finalizada com resumo: " + JSON.stringify(c.analise));
  check(c.transcricao.map((t) => t.quem).join(",") === "agente,cliente,agente,cliente,agente", "Transcrição: " + c.transcricao.map((t) => `${t.quem}: ${t.texto}`).join(" | "));

  console.log("\n== Ligação feita (saída) com caixa postal ==");
  const lig = await j("/api/ligar", { empresaId: empresa.id, numero: "+5511977776666", ignorarHorario: true });
  const dial = telnyxCalls.find((c) => c.acao === "dial")?.body;
  check(dial && dial.connection_id === "conn-1" && dial.from === "+551140000000" && dial.to === "+5511977776666" && dial.answering_machine_detection === "detect" && dial.stream_url && dial.webhook_url === APP + "/telnyx/webhook", "Dial com conexão, stream, AMD e webhook");
  const ws2 = new WebSocket("ws://localhost:4000/telnyx/media");
  await new Promise((r) => ws2.on("open", r));
  const tts0 = ttsPedidos.length;
  ws2.send(JSON.stringify({ event: "start", stream_id: "st2", start: { call_control_id: "cc-out", media_format: { encoding: "PCMU" } } }));
  await sleep(300);
  check(ttsPedidos.length === tts0, "Espera a detecção de caixa postal antes de falar");
  await webhook("call.machine.detection.ended", { call_control_id: "cc-out", result: "machine" });
  await esperar(() => telnyxCalls.some((c) => c.acao === "hangup" && c.id === "cc-out"), 5000, "hangup saída");
  check(ttsPedidos.at(-1).transcript.includes("Tentamos falar com você"), "Deixou recado na caixa postal e desligou");
  ws2.close();
} catch (e) {
  ok = false; console.log("❌ " + e.message);
} finally {
  app.kill(); srv.close(); dgWss.close();
  console.log(ok ? "\nTUDO OK" : "\nFALHOU");
  process.exit(ok ? 0 : 1);
}
