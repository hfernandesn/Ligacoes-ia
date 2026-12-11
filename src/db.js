// Armazenamento simples em arquivo JSON. Para produção, troque por Postgres/MySQL.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// No Render, se houver um disco montado em /var/data, os dados ficam nele (não somem ao reiniciar).
export const DISCO_PERMANENTE = !process.env.DB_FILE && fs.existsSync("/var/data");
const FILE = process.env.DB_FILE || (DISCO_PERMANENTE ? "/var/data/db.json" : path.resolve("data/db.json"));
const EMPTY = { empresas: [], chamadas: [], agendamentos: [], leads: [], config: {} };

let data = load();
let timer = null;

function load() {
  try {
    return { ...EMPTY, ...JSON.parse(fs.readFileSync(FILE, "utf8")) };
  } catch {
    return structuredClone(EMPTY);
  }
}

function gravar() {
  clearTimeout(timer);
  timer = null;
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE + ".tmp", JSON.stringify(data, null, 2));
  fs.renameSync(FILE + ".tmp", FILE);
}

function persist() {
  clearTimeout(timer);
  timer = setTimeout(gravar, 200);
}

// Ao desligar (ex.: atualização no Render), grava o que estiver pendente antes de sair.
for (const sinal of ["SIGTERM", "SIGINT"]) {
  process.once(sinal, () => {
    if (timer) gravar();
    process.exit(0);
  });
}

export const id = () => crypto.randomUUID();

export const db = {
  list: (col) => data[col],
  get: (col, itemId) => data[col].find((x) => x.id === itemId),
  find: (col, fn) => data[col].find(fn),
  filter: (col, fn) => data[col].filter(fn),
  insert(col, item) {
    const row = { id: id(), criadoEm: new Date().toISOString(), ...item };
    data[col].push(row);
    persist();
    return row;
  },
  update(col, itemId, patch) {
    const row = this.get(col, itemId);
    if (!row) return null;
    Object.assign(row, patch, { atualizadoEm: new Date().toISOString() });
    persist();
    return row;
  },
  remove(col, itemId) {
    const before = data[col].length;
    data[col] = data[col].filter((x) => x.id !== itemId);
    persist();
    return data[col].length !== before;
  },
  save: persist,
  // Configurações (chaves de API e senha do painel), guardadas só no servidor.
  config: () => data.config,
  setConfig(patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === "") delete data.config[k];
      else data.config[k] = v;
    }
    persist();
  },
};
