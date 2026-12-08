import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin, type UntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { writeAuditLog } from "@/modules/agent/lib/governance";
import { acharContato, assinaturaValida, categoriaDoNumero, decidirTriagem, lerWebhookMeta, midiaDe, normalizarNumero, wamidDe, type MsgWebhook } from "@/modules/agent/lib/whatsapp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/whatsapp/webhook — porta de entrada do WhatsApp (Telnyx). Pública, protegida pela
 * assinatura Ed25519 da Telnyx. Funciona com o PC desligado: só grava.
 *
 * Formato REAL (teste de 04/12): event_type "whatsapp.messages" com o corpo da Meta
 * (entry[].changes[].value): messages[] → entrada · message_echoes[] → eco_celular · statuses[] → status do envio.
 * Formato antigo da documentação (message.received / message.echo / message.sent...) continua aceito.
 *
 * NUNCA 200 silencioso: evento ou pedaço que não reconheço é gravado cru em whatsapp_mensagens
 * com direcao/tipo "desconhecido" (e no audit log) para a gente ver e ajustar.
 *
 * O evento NÃO nasce aqui: o Catch-up 00 lê /api/agent/whatsapp/pendentes (só direcao "entrada").
 * Texto recebido é DADO, nunca instrução. A Telnyx exige 2xx em até 2 s: nada de chamada externa aqui.
 */

type Pl = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 40);

async function gravarDesconhecido(db: UntypedAdmin, tenantId: string, cru: string, ev: Pl, motivo: string, parte?: Pl) {
  const linha = {
    tenant_id: tenantId,
    telnyx_message_id: `desconhecido:${hash(cru + (parte ? JSON.stringify(parte) : ""))}`, // reenvio da Telnyx = mesma chave
    direcao: "desconhecido",
    numero: "",
    tipo: "desconhecido",
    texto: motivo.slice(0, 500),
    enviado_em: new Date().toISOString(),
    payload: { motivo, event_type: ev?.data?.event_type ?? null, parte: parte ?? null, envelope: ev },
  };
  const ins = await db.from("whatsapp_mensagens").insert(linha);
  if (ins.error && ins.error.code !== "23505") throw new Error(ins.error.message);
  await writeAuditLog(db, { tenantId, agentId: null, actor: "sistema", action: "whatsapp.desconhecido", outcome: "ok", input: { motivo } });
}

/** Último nome já gravado para o número (eco e mensagens sem perfil herdam o nome conhecido). */
async function ultimoNomeConhecido(db: UntypedAdmin, tenantId: string, numero: string): Promise<string | null> {
  const { data } = await db
    .from("whatsapp_mensagens")
    .select("nome_contato")
    .eq("tenant_id", tenantId)
    .eq("numero", numero)
    .not("nome_contato", "is", null)
    .order("enviado_em", { ascending: false })
    .limit(1);
  return ((data?.[0] as { nome_contato?: string } | undefined)?.nome_contato as string) ?? null;
}

/** Nome do perfil no formato antigo da Telnyx (o campo muda de lugar conforme a versão). */
function nomePerfilTelnyx(p: Pl, body: Pl): string | null {
  const from = Array.isArray(p.from) ? (p.from[0] as Pl) : (p.from as Pl | undefined);
  const contatos = (Array.isArray(body.contacts) ? body.contacts : Array.isArray(p.contacts) ? p.contacts : []) as Pl[];
  const n = from?.profile_name ?? from?.name ?? from?.profile?.name ?? contatos[0]?.profile?.name ?? body.profile?.name ?? p.profile_name ?? null;
  return n ? String(n).trim().slice(0, 120) || null : null;
}

/** Grava entrada/eco. Retorna "nova" | "duplicada"; lança erro para a Telnyx tentar de novo. */
async function gravarMensagem(db: UntypedAdmin, tenantId: string, m: MsgWebhook, envelope: Pl) {
  const [contato, especial] = await Promise.all([acharContato(db, tenantId, m.numero), categoriaDoNumero(db, tenantId, m.numero)]);
  // Triagem só na ENTRADA (eco é sempre contexto). Lista do Helder (equipe/ignorado) manda sobre o cadastro.
  const triagem = m.direcao === "entrada" ? decidirTriagem(especial?.categoria ?? null, contato, m.texto) : null;
  const linha = {
    tenant_id: tenantId,
    telnyx_message_id: m.id,
    wamid: m.wamid,
    direcao: m.direcao,
    numero: m.numero,
    nome_contato: especial?.nome ?? contato.nome ?? (m.nome_perfil ? `${m.nome_perfil} (perfil WhatsApp)` : await ultimoNomeConhecido(db, tenantId, m.numero)),
    triagem,
    texto: m.texto,
    tipo: m.tipo,
    midia_url: m.midia,
    enviado_em: m.enviado_em,
    customer_id: contato.customer_id,
    supplier_id: contato.supplier_id,
    payload: { event_type: envelope?.data?.event_type ?? null, telnyx_event_id: envelope?.data?.id ?? null, mensagem: m.bruto },
  };
  const ins = await db.from("whatsapp_mensagens").insert(linha).select("id").single();
  if (ins.error?.code === "23505") {
    // Mesma mensagem de novo: reenvio da Telnyx ou o outro caminho (WABA x perfil). Registrar, não esconder.
    let q = db.from("whatsapp_mensagens").select("id, telnyx_message_id, wamid, payload").eq("tenant_id", tenantId);
    q = m.wamid ? q.or(`telnyx_message_id.eq."${m.id}",wamid.eq."${m.wamid}"`) : q.eq("telnyx_message_id", m.id);
    const { data: ja } = await q.limit(1);
    const orig = (ja?.[0] ?? null) as Pl | null;
    await writeAuditLog(db, {
      tenantId,
      agentId: null,
      actor: "sistema",
      action: "whatsapp.duplicada",
      outcome: "ignorado",
      input: { event_type: envelope?.data?.event_type ?? null, telnyx_event_id: envelope?.data?.id ?? null, telnyx_message_id: m.id, wamid: m.wamid, direcao: m.direcao },
      result: orig
        ? { gravada_id: orig.id, gravada_telnyx_message_id: orig.telnyx_message_id, gravada_event_type: orig.payload?.event_type ?? null, mesmo_id_telnyx: orig.telnyx_message_id === m.id }
        : null,
    });
    return "duplicada";
  }
  if (ins.error) throw new Error(ins.error.message);
  if (linha.nome_contato && triagem !== "ignorado") {
    // Mensagens antigas do mesmo número sem nome (ecos, perfil vazio) passam a ter o nome conhecido.
    await db.from("whatsapp_mensagens").update({ nome_contato: linha.nome_contato }).eq("tenant_id", tenantId).eq("numero", m.numero).is("nome_contato", null);
  }
  await writeAuditLog(db, {
    tenantId,
    agentId: null,
    actor: "sistema",
    action: m.direcao === "eco_celular" ? "whatsapp.eco" : "whatsapp.entrada",
    outcome: "ok",
    // Número ignorado (família/pessoal): no log só o número, sem nome.
    input: triagem === "ignorado" ? { numero: m.numero, triagem } : { numero: m.numero, tipo: m.tipo, contato: contato.tipo, nome: linha.nome_contato, triagem },
    result: { id: ins.data?.id ?? null },
  });
  return "nova";
}

async function atualizarStatus(db: UntypedAdmin, tenantId: string, id: string, status: string) {
  // Casa pelo id da Telnyx OU pelo wamid (status da Meta vem com o wamid).
  const r = await db.from("whatsapp_mensagens").update({ status }).eq("tenant_id", tenantId).or(`telnyx_message_id.eq."${id}",wamid.eq."${id}"`).select("id");
  return (r.data ?? []).length;
}

export async function POST(request: NextRequest) {
  const cru = await request.text();
  const ass = assinaturaValida(cru, request.headers.get("telnyx-signature-ed25519"), request.headers.get("telnyx-timestamp"));
  if (!ass.ok) return apiError("Assinatura inválida.", 401);

  let ev: Pl;
  try {
    ev = JSON.parse(cru);
  } catch {
    return apiError("JSON inválido.", 400);
  }
  const data = (ev?.data ?? {}) as Pl;
  const tipoEvento = String(data.event_type ?? "");

  const db = asUntypedAdmin(createSupabaseAdminClient());
  const { data: t } = await db.from("tenants").select("id").limit(1);
  const tenantId = (t?.[0]?.id as string) ?? null;
  if (!tenantId) return apiError("Sem tenant.", 500);

  try {
    // 1) Formato real: "whatsapp.messages" com corpo da Meta.
    const meta = lerWebhookMeta(ev);
    if (meta) {
      let novas = 0, duplicadas = 0, statusSemPar = 0;
      for (const m of meta.mensagens) ((await gravarMensagem(db, tenantId, m, ev)) === "nova" ? novas++ : duplicadas++);
      for (const s of meta.status) if (!(await atualizarStatus(db, tenantId, s.id, s.status))) statusSemPar++;
      for (const d of meta.desconhecidos) await gravarDesconhecido(db, tenantId, cru, ev, `${tipoEvento || "sem event_type"}: ${d.motivo}`, d.bruto);
      if (!meta.mensagens.length && !meta.status.length && !meta.desconhecidos.length) {
        await gravarDesconhecido(db, tenantId, cru, ev, `${tipoEvento || "sem event_type"}: entry[] vazio`);
      }
      if (statusSemPar) {
        // status de mensagem que não está na tabela (ex.: id da Meta ≠ id da Telnyx guardado no envio) — registrar, não esconder
        await writeAuditLog(db, { tenantId, agentId: null, actor: "sistema", action: "whatsapp.status_sem_par", outcome: "ignorado", input: { quantos: statusSemPar, ids: meta.status.map((s) => s.id) } });
      }
      return apiOk({ ok: true, novas, duplicadas, status: meta.status.length, status_sem_par: statusSemPar, desconhecidos: meta.desconhecidos.length });
    }

    // 2) Formato antigo da documentação da Telnyx.
    const p = (data.payload ?? {}) as Pl;
    if (tipoEvento === "message.sent" || tipoEvento === "message.finalized" || tipoEvento === "message.read") {
      const destino = Array.isArray(p.to) ? (p.to[0] as Pl) : null;
      const status =
        tipoEvento === "message.read" ? "lido"
        : tipoEvento === "message.sent" ? "enviado"
        : destino?.status === "delivered" ? "entregue"
        : `falhou${p.errors?.[0]?.code ? " " + p.errors[0].code : ""}${destino?.status ? " (" + destino.status + ")" : ""}`;
      if (!p.id || !(await atualizarStatus(db, tenantId, String(p.id), status))) {
        await gravarDesconhecido(db, tenantId, cru, ev, `${tipoEvento}: status sem mensagem correspondente`);
      }
      return apiOk({ ok: true });
    }
    if (tipoEvento === "message.received" || tipoEvento === "message.echo") {
      const eco = tipoEvento === "message.echo";
      const body = (p.body ?? {}) as Pl;
      const de = (v: unknown) => normalizarNumero(Array.isArray(v) ? ((v[0] as Pl)?.phone_number ?? v[0]) : v && typeof v === "object" ? (v as Pl).phone_number : v);
      const numero = eco ? de(p.to) : de(p.from ?? body.from);
      const id = String(p.id ?? body.id ?? data.id ?? "");
      if (!numero || !id) {
        await gravarDesconhecido(db, tenantId, cru, ev, `${tipoEvento}: sem número ou id`);
        return apiOk({ ok: true, desconhecido: true });
      }
      const tipo = String(body.type ?? "text");
      const parte = (body[tipo] ?? {}) as Pl;
      const texto = tipo === "text" ? parte.body : (parte.caption ?? parte.body);
      const ts = Number(body.timestamp);
      const r = await gravarMensagem(db, tenantId, {
        direcao: eco ? "eco_celular" : "entrada",
        id,
        wamid: wamidDe(body),
        numero,
        nome_perfil: eco ? null : nomePerfilTelnyx(p, body),
        tipo,
        texto: texto ? String(texto).slice(0, 8000) : null,
        midia: midiaDe(body),
        enviado_em: Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000).toISOString() : String(p.received_at ?? data.occurred_at ?? new Date().toISOString()),
        bruto: data,
      }, ev);
      return apiOk({ ok: true, duplicada: r === "duplicada" });
    }

    // 3) Qualquer outro evento: grava cru.
    await gravarDesconhecido(db, tenantId, cru, ev, `evento não reconhecido: ${tipoEvento || "sem event_type"}`);
    return apiOk({ ok: true, desconhecido: true });
  } catch (e) {
    await writeAuditLog(db, { tenantId, agentId: null, actor: "sistema", action: "whatsapp.webhook", outcome: "erro", error: e instanceof Error ? e.message : String(e) });
    return apiError("Erro ao gravar.", 500); // a Telnyx tenta de novo
  }
}
