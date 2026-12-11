// Armazenamento simples em arquivo JSON. Para produção, troque por Postgres/MySQL.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const FILE = process.env.DB_FILE || path.resolve("data/db.json");
const EMPTY = { empresas: [], chamadas: [], agendamentos: [], leads: [] };

let data = load();
let timer = null;

function load() {
  try {
    return { ...EMPTY, ...JSON.parse(fs.readFileSync(FILE, "utf8")) };
  } catch {
    return structuredClone(EMPTY);
  }
}

function persist() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE + ".tmp", JSON.stringify(data, null, 2));
    fs.renameSync(FILE + ".tmp", FILE);
  }, 200);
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
};
