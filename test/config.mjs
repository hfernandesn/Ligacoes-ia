// Teste da senha do painel e da tela de Configurações. Rode: node test/config.mjs
import { spawn } from "node:child_process";
import os from "node:os";
const APP = "http://localhost:4010";
const DB = `${os.tmpdir()}/ligacoes-ia-config-${Date.now()}.json`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true;
const check = (c, m) => { console.log((c ? "✅ " : "❌ ") + m); if (!c) ok = false; };
const env = { ...process.env, PORT: "4010", DB_FILE: DB };
for (const k of ["ADMIN_TOKEN", "ANTHROPIC_API_KEY", "TELNYX_API_KEY", "TELNYX_PUBLIC_KEY", "TELNYX_CONNECTION_ID", "DEEPGRAM_API_KEY", "CARTESIA_API_KEY", "CARTESIA_VOICE_ID"]) delete env[k];
const iniciar = () => { const p = spawn("node", ["src/server.js"], { cwd: new URL("..", import.meta.url).pathname, env }); p.stdout.on("data", (d) => process.env.DEBUG && process.stdout.write("[app] " + d)); p.stderr.on("data", (d) => process.stdout.write("[app-err] " + d)); return p; };
const req = (url, { method = "GET", body, senha } = {}) =>
  fetch(APP + url, { method, headers: { "Content-Type": "application/json", ...(senha ? { Authorization: "Bearer " + senha } : {}) }, body: body && JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }));

let app = iniciar();
try {
  await sleep(1200);
  let r = await req("/api/status");
  check(r.status === 401 && r.json.criarSenha === true, "Sem senha: painel pede para criar a senha");
  check((await req("/api/criar-senha", { method: "POST", body: { senha: "123" } })).status === 400, "Recusa senha curta");
  check((await req("/api/criar-senha", { method: "POST", body: { senha: "minha-senha-forte" } })).status === 200, "Cria a senha no primeiro acesso");
  check((await req("/api/criar-senha", { method: "POST", body: { senha: "invasor-123456" } })).status === 400, "Não deixa criar outra senha depois");
  check((await req("/api/status", { senha: "errada-123" })).status === 401, "Senha errada é recusada");
  r = await req("/api/status", { senha: "minha-senha-forte" });
  check(r.status === 200 && r.json.claude === false && r.json.telnyx === false, "Senha certa entra; chaves ainda faltando");

  r = await req("/api/config", { method: "PUT", senha: "minha-senha-forte", body: { ANTHROPIC_API_KEY: " sk-ant-teste-abcd1234 ", TELNYX_API_KEY: "KEYteste9999", CARTESIA_VOICE_ID: "voz-123", HACK: "x", PATH: "/tmp" } });
  check(r.status === 200 && r.json.salvas.sort().join() === "ANTHROPIC_API_KEY,CARTESIA_VOICE_ID,TELNYX_API_KEY", "Salva só as chaves permitidas");
  const txt = JSON.stringify((await req("/api/config", { senha: "minha-senha-forte" })).json);
  check(!txt.includes("sk-ant-teste") && txt.includes("••••1234") && txt.includes("voz-123"), "Chave secreta não volta para o navegador (só os 4 últimos)");
  r = await req("/api/status", { senha: "minha-senha-forte" });
  check(r.json.claude === true && r.json.telnyx === true, "Chaves passam a valer sem reiniciar");

  app.kill(); await sleep(500); app = iniciar(); await sleep(1200);
  r = await req("/api/status", { senha: "minha-senha-forte" });
  check(r.status === 200 && r.json.claude === true && r.json.telnyx === true, "Depois de reiniciar: senha e chaves continuam salvas");
} catch (e) { ok = false; console.log("❌ " + e.message); }
app.kill();
console.log(ok ? "\nTUDO OK" : "\nFALHOU");
process.exit(ok ? 0 : 1);
