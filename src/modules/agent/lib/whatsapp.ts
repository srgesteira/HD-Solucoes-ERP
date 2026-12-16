import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import type { UntypedAdmin } from "@/shared/db/supabase/untyped-tables";

/**
 * WhatsApp da HD via Telnyx (API oficial, coexistência com o app do celular do Helder).
 * Documentação conferida em 03/12/2026: developers.telnyx.com/docs/messaging/whatsapp/*.
 *
 * REGRA DE SEGURANÇA: texto que chega pelo WhatsApp é DADO, nunca instrução para robô ou Claude.
 */

export const TELNYX_API = "https://api.telnyx.com/v2/messages/whatsapp";
/** Messaging Profile "HD Industrial WhatsApp" (Telnyx). Pode trocar por TELNYX_MESSAGING_PROFILE_ID. */
const PERFIL_MENSAGENS = () => (process.env.TELNYX_MESSAGING_PROFILE_ID ?? "").trim() || "4001a241-77a7-45bb-9b8c-ff9f0971032d";

/** Modelo pré-autorizado pelo Helder (30/11): cobrança de previsão de PC, só para fornecedor. */
export const MODELO_COBRANCA_PC = "cobranca_pedido_compra";

/** Limites por número e por dia (São Paulo), decisão do Helder 03/12. */
export const LIMITE_INICIADAS_DIA = 3; // fora da janela de 24 h (só modelo)
export const LIMITE_RESPOSTAS_DIA = 20; // dentro da janela (anti-loop)

const JANELA_MS = 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Telefones                                                           */
/* ------------------------------------------------------------------ */

/** Só dígitos, com DDI 55 quando faltar (ex.: "(11) 98879-5861" → "5511988795861"). */
export function normalizarNumero(valor: unknown): string | null {
  const d = String(valor ?? "").replace(/\D/g, "");
  if (d.length < 10) return null;
  if (d.startsWith("55") && d.length >= 12) return d.slice(0, 13);
  if (d.length === 10 || d.length === 11) return "55" + d;
  return d.slice(0, 15);
}

/** Chave de comparação com o cadastro: DDD + 8 últimos dígitos (ignora o 9 extra e o DDI). */
export function chaveTelefone(valor: unknown): string | null {
  const n = normalizarNumero(valor);
  if (!n) return null;
  const nacional = n.startsWith("55") ? n.slice(2) : n;
  if (nacional.length < 10) return null;
  return nacional.slice(0, 2) + nacional.slice(-8);
}

export type Contato = {
  tipo: "cliente" | "fornecedor" | null;
  nome: string | null;
  customer_id: string | null;
  supplier_id: string | null;
};

/** Procura o número no cadastro: fornecedores, clientes e contatos do CRM. */
export async function acharContato(db: UntypedAdmin, tenantId: string, numero: string): Promise<Contato> {
  const chave = chaveTelefone(numero);
  const vazio: Contato = { tipo: null, nome: null, customer_id: null, supplier_id: null };
  if (!chave) return vazio;

  const forn = await db.from("suppliers").select("id, name, phone, whatsapp_cobranca").eq("tenant_id", tenantId);
  for (const s of (forn.data ?? []) as Array<{ id: string; name: string; phone: string | null; whatsapp_cobranca: string | null }>) {
    if (chaveTelefone(s.whatsapp_cobranca) === chave || chaveTelefone(s.phone) === chave) return { tipo: "fornecedor", nome: s.name, customer_id: null, supplier_id: s.id };
  }
  const cli = await db.from("customers").select("id, name, phone").eq("tenant_id", tenantId).not("phone", "is", null);
  for (const c of (cli.data ?? []) as Array<{ id: string; name: string; phone: string }>) {
    if (chaveTelefone(c.phone) === chave) return { tipo: "cliente", nome: c.name, customer_id: c.id, supplier_id: null };
  }
  const crm = await db
    .from("crm_contacts")
    .select("name, phone, whatsapp, customer_id, customers(name)")
    .eq("tenant_id", tenantId);
  for (const c of (crm.data ?? []) as Array<{ name: string; phone: string | null; whatsapp: string | null; customer_id: string; customers: { name: string } | null }>) {
    if (chaveTelefone(c.whatsapp) === chave || chaveTelefone(c.phone) === chave) {
      return { tipo: "cliente", nome: `${c.name} (${c.customers?.name ?? "cliente"})`, customer_id: c.customer_id, supplier_id: null };
    }
  }
  return vazio;
}

/* ------------------------------------------------------------------ */
/* Assinatura do webhook (Ed25519)                                     */
/* ------------------------------------------------------------------ */

const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
const TOLERANCIA_S = 300; // a Telnyx recomenda recusar timestamp com mais de 5 min

/** Confere `telnyx-signature-ed25519` sobre `${timestamp}|${corpo cru}`. */
export function assinaturaValida(corpoCru: string, assinaturaB64: string | null, timestamp: string | null): { ok: boolean; motivo?: string } {
  const chave = (process.env.TELNYX_PUBLIC_KEY ?? "").trim();
  if (!chave) return { ok: false, motivo: "TELNYX_PUBLIC_KEY não configurada" };
  if (!assinaturaB64 || !timestamp) return { ok: false, motivo: "sem assinatura" };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > TOLERANCIA_S) return { ok: false, motivo: "timestamp fora da tolerância" };
  try {
    const bruta = Buffer.from(chave, "base64");
    const key = createPublicKey({ key: bruta.length === 32 ? Buffer.concat([SPKI_ED25519, bruta]) : bruta, format: "der", type: "spki" });
    const ok = verifySignature(null, Buffer.from(`${timestamp}|${corpoCru}`, "utf8"), key, Buffer.from(assinaturaB64, "base64"));
    return ok ? { ok: true } : { ok: false, motivo: "assinatura não confere" };
  } catch {
    return { ok: false, motivo: "chave pública inválida" };
  }
}

/* ------------------------------------------------------------------ */
/* Triagem (mesmas ideias da Recepcionista v2, sem IA)                 */
/* ------------------------------------------------------------------ */

const PROPAGANDA = /(oferta|desconto|promo[cç][aã]o|webinar|black friday|% off|newsletter|[uú]ltima chamada|lan[cç]amento|cupom|sorteio|clique no link|cadastre-se)/i;
const COTACAO = /(cota[cç][aã]o|or[cç]amento|proposta|pedido de compra|\boc\b|rfq|pre[cç]o|urgente|filtro|caixa|ventilador|hepa|sala limpa|uta|exaust)/i;

export type Triagem = { robo: string; tipo: string; severidade: "critico" | "medio" | "baixo" };

/** Cliente → Recepcionista; fornecedor → Comprador; desconhecido: propaganda = só log, o resto = crítico. */
export function triar(contato: Contato, texto: string): Triagem {
  if (contato.tipo === "fornecedor") return { robo: "comprador", tipo: "fornecedor", severidade: "critico" };
  if (contato.tipo === "cliente") return { robo: "recepcionista", tipo: COTACAO.test(texto) ? "cotacao" : "cliente", severidade: "critico" };
  if (PROPAGANDA.test(texto) && !COTACAO.test(texto)) return { robo: "recepcionista", tipo: "propaganda", severidade: "baixo" };
  return { robo: "recepcionista", tipo: COTACAO.test(texto) ? "cotacao" : "nao_sei", severidade: "critico" };
}

/* ------------------------------------------------------------------ */
/* Janela, limites e envio                                             */
/* ------------------------------------------------------------------ */

/** Hoje em São Paulo (AAAA-MM-DD) e o início do dia em UTC. */
export function inicioDoDiaSP(agora = new Date()): string {
  const dia = agora.toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  return new Date(`${dia}T00:00:00-03:00`).toISOString();
}

/** Janela de 24 h: aberta se a última mensagem de ENTRADA do número tem menos de 24 h (eco não conta). */
export async function janela(db: UntypedAdmin, tenantId: string, numero: string) {
  const { data } = await db
    .from("whatsapp_mensagens")
    .select("enviado_em")
    .eq("tenant_id", tenantId)
    .eq("numero", numero)
    .eq("direcao", "entrada")
    .order("enviado_em", { ascending: false })
    .limit(1);
  const ultima = (data?.[0]?.enviado_em as string | undefined) ?? null;
  const expira = ultima ? new Date(new Date(ultima).getTime() + JANELA_MS) : null;
  return { aberta: !!expira && expira.getTime() > Date.now(), ultima_entrada: ultima, expira_em: expira?.toISOString() ?? null };
}

/** Envios de hoje para o número, separados em iniciados e respostas (marca gravada no payload). */
export async function enviosDeHoje(db: UntypedAdmin, tenantId: string, numero: string) {
  const { data } = await db
    .from("whatsapp_mensagens")
    .select("payload")
    .eq("tenant_id", tenantId)
    .eq("numero", numero)
    .eq("direcao", "saida")
    .gte("enviado_em", inicioDoDiaSP());
  const linhas = (data ?? []) as Array<{ payload: { _hd?: { envio?: string; pc?: string } } }>;
  return {
    iniciadas: linhas.filter((l) => l.payload?._hd?.envio === "iniciada").length,
    respostas: linhas.filter((l) => l.payload?._hd?.envio === "resposta").length,
    pcs: new Set(linhas.map((l) => l.payload?._hd?.pc).filter(Boolean) as string[]),
  };
}

export type Envio =
  | { kind: "texto"; texto: string }
  | { kind: "modelo"; nome: string; params: string[] }
  | { kind: "documento"; url: string; nome: string; legenda?: string };

/** Texto do envio para gravar e mostrar (modelo de cobrança preenchido; outros, nome + parâmetros). */
export function textoDoEnvio(e: Envio): string {
  if (e.kind === "texto") return e.texto;
  if (e.kind === "documento") return `[documento ${e.nome}]${e.legenda ? " " + e.legenda : ""}`;
  if (e.nome === MODELO_COBRANCA_PC) {
    return `Olá, ${e.params[0] ?? ""}, tudo bem? Passando para acompanhar ${e.params[1] ?? ""}. Consegue me confirmar a previsão de entrega? Obrigado!`;
  }
  return `[modelo ${e.nome}] ${e.params.join(" | ")}`;
}

/** Chave estável do conteúdo (aprovação e Idempotency-Key). */
export function chaveDoEnvio(numero: string, e: Envio): string {
  return createHash("sha256").update(numero + "|" + JSON.stringify(e)).digest("hex").slice(0, 32);
}

/** POST na Telnyx. Devolve o id da mensagem ou o erro (sem expor a chave). */
export async function enviarTelnyx(numero: string, e: Envio, idempotencia: string) {
  const apiKey = (process.env.TELNYX_API_KEY ?? "").trim();
  // Aceita o número salvo com ou sem "+", espaços ou traços: a Telnyx exige E.164 (+55...).
  const fromNum = normalizarNumero(process.env.TELNYX_WHATSAPP_FROM);
  const from = fromNum ? "+" + fromNum : "";
  if (!apiKey || !from) return { ok: false as const, erro: "TELNYX_API_KEY ou TELNYX_WHATSAPP_FROM não configurada", resposta: null };
  const whatsapp_message =
    e.kind === "texto"
      ? { type: "text", text: { body: e.texto.slice(0, 4000), preview_url: false } }
      : e.kind === "documento"
      ? { type: "document", document: { link: e.url, filename: e.nome.slice(0, 240), ...(e.legenda ? { caption: e.legenda.slice(0, 1000) } : {}) } }
      : {
          type: "template",
          template: {
            name: e.nome,
            language: { policy: "deterministic", code: "pt_BR" },
            components: e.params.length ? [{ type: "body", parameters: e.params.map((p) => ({ type: "text", text: String(p).slice(0, 500) })) }] : [],
          },
        };
  const r = await fetch(TELNYX_API, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", "idempotency-key": idempotencia },
    // Número da coexistência não é número Telnyx: sem messaging_profile_id a Telnyx recusa com 10004 "Invalid source number".
    body: JSON.stringify({ from, to: "+" + numero, messaging_profile_id: PERFIL_MENSAGENS(), whatsapp_message }),
    signal: AbortSignal.timeout(15_000),
  }).catch((err: Error) => ({ ok: false, status: 0, json: async () => ({ errors: [{ detail: err.message }] }) }) as unknown as Response);
  const corpo = (await r.json().catch(() => ({}))) as { data?: { id?: string }; errors?: Array<{ code?: string; title?: string; detail?: string }> };
  if (!r.ok || !corpo.data?.id) {
    const e0 = corpo.errors?.[0];
    const erro = e0?.code === "40008"
      ? "40008: fora da janela de 24 h, modelo não aprovado ou não entregue"
      : e0?.code === "40011"
        ? "40011: limite de envio, tentar depois"
        : `${e0?.code ?? r.status}: ${e0?.detail ?? e0?.title ?? "erro da Telnyx"}`;
    return { ok: false as const, erro, resposta: corpo };
  }
  return { ok: true as const, id: corpo.data.id, resposta: corpo };
}

/* ------------------------------------------------------------------ */
/* Webhook no formato real da Telnyx: "whatsapp.messages" (corpo Meta) */
/* ------------------------------------------------------------------ */

type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Mensagem (entrada ou eco) já no formato da tabela, sem tenant/contato. */
export type MsgWebhook = {
  direcao: "entrada" | "eco_celular";
  id: string; // id da Telnyx (ou wamid, se só vier ele)
  wamid: string | null; // id da Meta (foreign_id): chave contra duplicidade entre WABA e perfil
  numero: string; // sempre o CONTATO
  nome_perfil: string | null; // contacts[].profile.name (só na entrada)
  tipo: string;
  texto: string | null;
  midia: string | null; // URL da mídia quando a Telnyx manda (formato do perfil); Meta manda só id → null
  enviado_em: string;
  bruto: Obj;
};
export type StatusWebhook = { id: string; status: string; bruto: Obj };
export type LeituraWebhook = {
  mensagens: MsgWebhook[];
  status: StatusWebhook[];
  /** Pedaços que não reconheci: vão inteiros para a tabela com tipo "desconhecido". */
  desconhecidos: Array<{ motivo: string; bruto: Obj }>;
};

const temValue = (c: Obj) => ["messages", "statuses", "message_echoes"].some((k) => Array.isArray(c?.[k]));

/**
 * Acha o corpo Meta dentro do envelope da Telnyx.
 * Formato REAL (teste 04/12 11:10): data.payload JÁ É o `value` da Meta
 *   { messaging_product, metadata, contacts[], messages[] } — sem entry/changes.
 *   messages[].id = id da Telnyx (UUID); messages[].foreign_id = wamid da Meta.
 * Também aceita o envelope completo da Meta (entry[].changes[].value), por segurança.
 */
function acharMeta(ev: Obj): Obj | null {
  const candidatos = [ev?.data?.payload, ev?.data?.payload?.body, ev?.data, ev?.payload, ev];
  for (const c of candidatos) {
    if (!c || typeof c !== "object") continue;
    if (Array.isArray(c.entry)) return c;
    if (temValue(c)) return { entry: [{ changes: [{ field: "messages", value: c }] }] };
  }
  return null;
}

/** Texto legível de qualquer tipo de mensagem da Meta (texto, legenda, botão, lista, reação...). */
export function midiaDe(m: Obj): string | null {
  const tipo = String(m?.type ?? "");
  const u = m?.[tipo]?.url;
  return u ? String(u) : null;
}

export function textoMeta(m: Obj): { tipo: string; texto: string | null } {
  const tipo = String(m?.type ?? "desconhecido");
  const p = (m?.[tipo] ?? {}) as Obj;
  const t =
    tipo === "text" ? p.body
    : tipo === "button" ? p.text
    : tipo === "interactive" ? (p.button_reply?.title ?? p.list_reply?.title)
    : tipo === "reaction" ? p.emoji
    : tipo === "location" ? [p.name, p.address, p.latitude && `${p.latitude},${p.longitude}`].filter(Boolean).join(" · ")
    : (p.caption ?? p.filename ?? null);
  return { tipo, texto: t ? String(t).slice(0, 8000) : null };
}

/** wamid da mensagem: foreign_id (Telnyx) ou o próprio id quando já é um wamid. */
export function wamidDe(m: Obj): string | null {
  const f = m?.foreign_id ?? m?.body?.foreign_id ?? (String(m?.id ?? "").startsWith("wamid.") ? m.id : null);
  return f ? String(f) : null;
}

function quandoMeta(ts: unknown): string {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : new Date().toISOString();
}

/**
 * Lê o evento "whatsapp.messages" da Telnyx (corpo no formato da Meta):
 *   entry[].changes[] com field "messages"           → value.messages[] (entrada) e value.statuses[] (status do que enviamos)
 *                      field "smb_message_echoes"     → value.message_echoes[] (Helder respondeu pelo app = eco_celular)
 * Tudo o que não se encaixar volta em `desconhecidos`. Retorna null se não houver `entry[]`.
 */
export function lerWebhookMeta(ev: Obj): LeituraWebhook | null {
  const meta = acharMeta(ev);
  if (!meta) return null;
  const out: LeituraWebhook = { mensagens: [], status: [], desconhecidos: [] };

  for (const entry of meta.entry as Obj[]) {
    const changes = Array.isArray(entry?.changes) ? (entry.changes as Obj[]) : [];
    if (!changes.length) out.desconhecidos.push({ motivo: "entry sem changes", bruto: entry });
    for (const ch of changes) {
      const v = (ch?.value ?? {}) as Obj;
      const nomes = new Map<string, string>();
      for (const c of (v.contacts ?? []) as Obj[]) if (c?.wa_id && c?.profile?.name) nomes.set(normalizarNumero(c.wa_id) ?? String(c.wa_id), String(c.profile.name));
      let usado = false;

      for (const m of (v.messages ?? []) as Obj[]) {
        usado = true;
        const numero = normalizarNumero(m?.from);
        if (!numero || !m?.id) { out.desconhecidos.push({ motivo: "mensagem sem from/id", bruto: m }); continue; }
        const { tipo, texto } = textoMeta(m);
        out.mensagens.push({ direcao: "entrada", id: String(m.id), wamid: wamidDe(m), numero, nome_perfil: nomes.get(numero) ?? null, tipo, texto, midia: midiaDe(m), enviado_em: quandoMeta(m.timestamp), bruto: m });
      }
      for (const m of (v.message_echoes ?? []) as Obj[]) {
        usado = true;
        const numero = normalizarNumero(m?.to);
        if (!numero || !m?.id) { out.desconhecidos.push({ motivo: "eco sem to/id", bruto: m }); continue; }
        const { tipo, texto } = textoMeta(m);
        out.mensagens.push({ direcao: "eco_celular", id: String(m.id), wamid: wamidDe(m), numero, nome_perfil: null, tipo, texto, midia: midiaDe(m), enviado_em: quandoMeta(m.timestamp), bruto: m });
      }
      for (const s of (v.statuses ?? []) as Obj[]) {
        usado = true;
        if (!s?.id || !s?.status) { out.desconhecidos.push({ motivo: "status sem id", bruto: s }); continue; }
        const st = String(s.status);
        const nome = st === "read" ? "lido" : st === "delivered" ? "entregue" : st === "sent" ? "enviado"
          : st === "failed" ? `falhou${s.errors?.[0]?.code ? " " + s.errors[0].code : ""}` : st;
        out.status.push({ id: String(s.id), status: nome, bruto: s });
      }
      if (!usado) out.desconhecidos.push({ motivo: `change field "${ch?.field ?? "?"}" sem messages/statuses/message_echoes`, bruto: ch });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Triagem por número (Helder, 04/12)                                  */
/* ------------------------------------------------------------------ */

/** Assunto comercial de número desconhecido (pode ser lead). Lista do Helder, 04/12. */
export const COMERCIAL = /(or[cç]amento|cota[cç](?:[aã]o|[oõ]es)|pre[cç]o|produto|filtro|equipamento|empresa|pedido)/i;

export type CategoriaNumero = "equipe" | "ignorado";
export type TriagemMsg = "caso" | "equipe" | "ignorado" | "sem_assunto";

/** Categoria especial do número (whatsapp_numeros), se houver. */
export async function categoriaDoNumero(db: UntypedAdmin, tenantId: string, numero: string): Promise<{ categoria: CategoriaNumero; nome: string | null } | null> {
  const { data } = await db.from("whatsapp_numeros").select("categoria, nome").eq("tenant_id", tenantId).eq("numero", numero).maybeSingle();
  const r = data as { categoria: CategoriaNumero; nome: string | null } | null;
  return r ? { categoria: r.categoria, nome: r.nome } : null;
}

/**
 * Decide o destino de uma mensagem de ENTRADA:
 *   ignorado > equipe > cadastro (cliente/fornecedor) = caso > desconhecido comercial = caso > sem_assunto.
 * Ignorado e equipe vêm antes do cadastro: a lista do Helder manda.
 */
export function decidirTriagem(categoria: CategoriaNumero | null, contato: Contato, texto: string | null): TriagemMsg {
  if (categoria === "ignorado") return "ignorado";
  if (categoria === "equipe") return "equipe";
  if (contato.tipo) return "caso";
  return COMERCIAL.test(texto ?? "") ? "caso" : "sem_assunto";
}

/* ------------------------------------------------------------------ */
/* Cobrança de PC: número autorizado do fornecedor                     */
/* ------------------------------------------------------------------ */

export type FornecedorWhats = {
  whatsapp_cobranca: string | null;
  whatsapp_optin_em: string | null;
  whatsapp_optin_numero: string | null;
};

/**
 * Número que o robô pode usar para cobrar o fornecedor: suppliers.whatsapp_cobranca, só com aceite
 * registrado (whatsapp_optin_em) no MESMO número (whatsapp_optin_numero). Sem isso → null + motivo.
 */
export function whatsappCobranca(s: FornecedorWhats | null): { numero: string | null; motivo: string | null } {
  const n = normalizarNumero(s?.whatsapp_cobranca);
  if (!n) return { numero: null, motivo: "fornecedor sem whatsapp_cobranca no cadastro" };
  if (!s?.whatsapp_optin_em) return { numero: null, motivo: "fornecedor sem aceite (whatsapp_optin_em) registrado" };
  if (normalizarNumero(s.whatsapp_optin_numero) !== n) return { numero: null, motivo: "aceite registrado em outro número" };
  return { numero: n, motivo: null };
}
