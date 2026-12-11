// Chaves de API configuráveis pelo painel. Ficam guardadas no servidor e são aplicadas em process.env.
import crypto from "node:crypto";
import { db } from "./db.js";

export const CHAVES = [
  { chave: "ANTHROPIC_API_KEY", nome: "Claude (Anthropic) — API Key", secreta: true },
  { chave: "TELNYX_API_KEY", nome: "Telnyx — API Key", secreta: true },
  { chave: "TELNYX_PUBLIC_KEY", nome: "Telnyx — Public Key", secreta: false },
  { chave: "TELNYX_CONNECTION_ID", nome: "Telnyx — ID do Call Control App", secreta: false },
  { chave: "DEEPGRAM_API_KEY", nome: "Deepgram — API Key", secreta: true },
  { chave: "CARTESIA_API_KEY", nome: "Cartesia — API Key", secreta: true },
  { chave: "CARTESIA_VOICE_ID", nome: "Cartesia — ID da voz", secreta: false },
];
const PERMITIDAS = new Set(CHAVES.map((c) => c.chave));

/** Na inicialização: valores salvos pelo painel entram em process.env. */
export function aplicarConfigSalva() {
  for (const [k, v] of Object.entries(db.config())) if (PERMITIDAS.has(k)) process.env[k] = v;
}

/** Lista para o painel: nunca devolve o valor de uma chave secreta, só os 4 últimos caracteres. */
export function listarConfig() {
  return CHAVES.map(({ chave, nome, secreta }) => {
    const v = process.env[chave] || "";
    return { chave, nome, secreta, configurado: !!v, valor: secreta ? (v ? "••••" + v.slice(-4) : "") : v };
  });
}

export function salvarConfig(valores) {
  const patch = {};
  for (const [k, v] of Object.entries(valores || {})) {
    if (!PERMITIDAS.has(k) || typeof v !== "string") continue;
    const limpo = v.trim();
    if (!limpo) continue; // campo vazio = não mexe
    patch[k] = limpo;
    process.env[k] = limpo;
  }
  db.setConfig(patch);
  return Object.keys(patch);
}

// ---------- Senha do painel ----------
// ADMIN_TOKEN (variável de ambiente) tem prioridade. Sem ele, a senha é criada no primeiro acesso ao painel.
const hash = (senha, sal) => crypto.scryptSync(senha, sal, 32).toString("hex");
const verificadas = new Set();

export const precisaCriarSenha = () => !process.env.ADMIN_TOKEN && !db.config().senhaHash;

export function criarSenha(senha) {
  if (!precisaCriarSenha()) throw new Error("A senha já foi criada");
  if (typeof senha !== "string" || senha.length < 8) throw new Error("A senha precisa ter pelo menos 8 caracteres");
  const sal = crypto.randomBytes(16).toString("hex");
  db.setConfig({ senhaSal: sal, senhaHash: hash(senha, sal) });
}

export function senhaConfere(senha) {
  if (!senha) return false;
  if (process.env.ADMIN_TOKEN) {
    const a = Buffer.from(senha), b = Buffer.from(process.env.ADMIN_TOKEN);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const { senhaSal, senhaHash } = db.config();
  if (!senhaHash) return false;
  if (verificadas.has(senha)) return true;
  const ok = crypto.timingSafeEqual(Buffer.from(hash(senha, senhaSal), "hex"), Buffer.from(senhaHash, "hex"));
  if (ok) verificadas.add(senha);
  return ok;
}
