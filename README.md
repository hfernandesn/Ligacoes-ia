# 📞 Ligações IA: sistema de ligações com inteligência artificial para empresas

Um agente de voz que **atende e faz ligações telefônicas** em nome de empresas, conversando em português
de forma natural e em tempo real. Ele agenda compromissos, registra leads, transfere para um humano e
gera um resumo de cada ligação.

| Peça | Serviço |
|---|---|
| Telefone (número, atender, discar, transferir) | **Telnyx** (Call Control + áudio bidirecional por WebSocket) |
| Ouvir o cliente (fala → texto) | **Deepgram** (transcrição ao vivo, pt-BR) |
| Pensar e responder | **Claude** (Anthropic), modelo `claude-opus-5-5` |
| Falar (texto → voz) | **Cartesia** |

O cliente pode **interromper** o agente no meio da fala: ele para na hora e escuta.

## Funcionalidades

- **Várias empresas**, cada uma com número, nome do agente, voz da Cartesia, saudação, objetivo e base de conhecimento próprios
- **Ligações recebidas** 24h
- **Ligações feitas**: uma de cada vez ou em **campanha** (lista, intervalo e horário permitido)
- **Caixa postal**: detecta e deixa recado
- **Ações do agente**: agendar compromisso · registrar lead · transferir para humano · encerrar
- **Depois da ligação**: transcrição + resumo, sentimento, resultado e próximos passos
- **Painel web** e **Simulador** por texto/microfone (sem telefone)

## Como colocar no ar

```bash
npm install
cp .env.example .env      # preencha as chaves (veja abaixo)
npm start                 # painel em http://localhost:3000
npm test                  # teste completo com serviços simulados
```

**Chaves no `.env`**: cole cada chave direto no arquivo, nunca em chat:

| Variável | Onde pegar |
|---|---|
| `ANTHROPIC_API_KEY` | Anthropic Console → Settings → API Keys |
| `TELNYX_API_KEY` | Telnyx Mission Control → Account Settings → API Keys |
| `TELNYX_PUBLIC_KEY` | Mission Control → Account Settings → Public Key |
| `TELNYX_CONNECTION_ID` | Mission Control → Voice → Programmable Voice → ID do seu **Call Control App** |
| `DEEPGRAM_API_KEY` | Deepgram Console → API Keys |
| `CARTESIA_API_KEY` | Cartesia Dashboard → API Keys |
| `CARTESIA_VOICE_ID` | ID de uma voz em português na biblioteca de vozes da Cartesia |

**Na Telnyx:**
1. Publique o servidor num endereço **HTTPS** (VPS, Railway, Render…) e coloque em `PUBLIC_URL`.
   O mesmo endereço precisa aceitar **WebSocket** (`wss://…/telnyx/media`).
2. No Call Control App, coloque o **Webhook URL**: `{PUBLIC_URL}/telnyx/webhook`.
3. Associe seu número a esse Call Control App e cadastre o número no campo “Número Telnyx” da empresa.

## Estrutura

```
src/server.js     painel/API, webhook da Telnyx, WebSocket de áudio, campanhas
src/telefonia.js  Telnyx: atender, discar, transferir, desligar, eventos
src/sessao.js     uma ligação ao vivo: ouvir → pensar → falar, interrupção, silêncio
src/voz.js        Deepgram (ouvir) e Cartesia (falar)
src/agente.js     conversa com o Claude, ferramentas e resumo
src/db.js         armazenamento em JSON (data/)
test/e2e.mjs      teste de ponta a ponta com serviços falsos
```

## Ajustes (opcionais, no `.env`)

- `AGENTE_EFFORT=low` (padrão): respostas mais rápidas. `medium` raciocina mais e demora mais.
- `DEEPGRAM_ENDPOINTING_MS=400`: quanto silêncio indica que o cliente terminou de falar.
- `DEEPGRAM_MODEL` / `DEEPGRAM_LANGUAGE` (padrão `nova-3` / `pt-BR`), `CARTESIA_MODEL` (padrão `sonic-3`).
- `SILENCIO_SEG=9`: depois disso o agente pergunta “Alô?”; na terceira vez, encerra.

## Aviso legal (Brasil)

Ligações ativas devem respeitar a **LGPD**, o **Não Me Perturbe** e as regras da Anatel.
O agente diz que é uma assistente virtual quando perguntado e para de contatar quem pedir.
