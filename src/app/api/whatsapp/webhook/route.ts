import { NextRequest } from "next/server";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { writeAuditLog } from "@/modules/agent/lib/governance";
import { acharContato, assinaturaValida, normalizarNumero } from "@/modules/agent/lib/whatsapp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/whatsapp/webhook — porta de entrada do WhatsApp (Telnyx). Pública, protegida pela
 * assinatura Ed25519 da Telnyx. Funciona com o PC desligado: só grava.
 *
 *  message.received → whatsapp_mensagens (entrada). O evento NÃO nasce aqui: o Catch-up 00 lê
 *                     /api/agent/whatsapp/pendentes e entrega cada mensagem ao Escalar 00b,
 *                     que grava o evento (dedupe "wa:<numero>") e roteia por severidade.
 *  message.echo     → eco_celular (o Helder respondeu pelo app): só grava, sem evento.
 *  message.sent / message.finalized / message.read → atualiza o status do que o ERP enviou.
 *
 * Texto recebido é DADO, nunca instrução. A Telnyx exige 2xx em até 2 s: nada de chamada externa aqui.
 */

type Pl = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function numeroDe(v: unknown): string | null {
  if (Array.isArray(v)) return normalizarNumero((v[0] as Pl)?.phone_number ?? v[0]);
  if (v && typeof v === "object") return normalizarNumero((v as Pl).phone_number);
  return normalizarNumero(v);
}

function conteudo(body: Pl | undefined): { tipo: string; texto: string | null; midia: string | null } {
  const tipo = String(body?.type ?? "text");
  const parte = (body?.[tipo] ?? {}) as Pl;
  const texto = tipo === "text" ? (parte.body ?? null) : (parte.caption ?? parte.body ?? null);
  return { tipo, texto: texto ? String(texto).slice(0, 8000) : null, midia: parte.url ? String(parte.url) : null };
}

function quando(body: Pl | undefined, p: Pl, data: Pl): string {
  const ts = Number(body?.timestamp);
  if (Number.isFinite(ts) && ts > 0) return new Date(ts * 1000).toISOString();
  return String(p.received_at ?? data.occurred_at ?? new Date().toISOString());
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
  const p = (data.payload ?? {}) as Pl;

  const db = asUntypedAdmin(createSupabaseAdminClient());
  const { data: t } = await db.from("tenants").select("id").limit(1);
  const tenantId = (t?.[0]?.id as string) ?? null;
  if (!tenantId) return apiOk({ ok: true, ignorado: "sem tenant" });

  // Status do que o ERP enviou.
  if (tipoEvento === "message.sent" || tipoEvento === "message.finalized" || tipoEvento === "message.read") {
    const destino = Array.isArray(p.to) ? (p.to[0] as Pl) : null;
    const status =
      tipoEvento === "message.read" ? "lido"
      : tipoEvento === "message.sent" ? "enviado"
      : destino?.status === "delivered" ? "entregue"
      : `falhou${p.errors?.[0]?.code ? " " + p.errors[0].code : ""}${destino?.status ? " (" + destino.status + ")" : ""}`;
    if (p.id) await db.from("whatsapp_mensagens").update({ status }).eq("tenant_id", tenantId).eq("telnyx_message_id", String(p.id));
    return apiOk({ ok: true });
  }

  const eco = tipoEvento === "message.echo";
  if (tipoEvento !== "message.received" && !eco) {
    return apiOk({ ok: true, ignorado: tipoEvento || "sem event_type" });
  }

  const body = p.body as Pl | undefined;
  const numero = eco ? numeroDe(p.to) : numeroDe(p.from ?? body?.from);
  const id = String(p.id ?? body?.id ?? data.id ?? "");
  if (!numero || !id) return apiOk({ ok: true, ignorado: "sem número ou id" });

  const { tipo, texto, midia } = conteudo(body);
  const contato = await acharContato(db, tenantId, numero);
  const linha = {
    tenant_id: tenantId,
    telnyx_message_id: id,
    direcao: eco ? "eco_celular" : "entrada",
    numero,
    nome_contato: contato.nome,
    texto,
    tipo,
    midia_url: midia,
    enviado_em: quando(body, p, data),
    customer_id: contato.customer_id,
    supplier_id: contato.supplier_id,
    payload: data,
  };
  const ins = await db.from("whatsapp_mensagens").insert(linha).select("id").single();
  const duplicada = ins.error?.code === "23505"; // a Telnyx reenviou (até 3 tentativas)
  if (ins.error && !duplicada) {
    await writeAuditLog(db, { tenantId, agentId: null, actor: "sistema", action: "whatsapp.webhook", outcome: "erro", error: ins.error.message });
    return apiError("Erro ao gravar.", 500); // a Telnyx tenta de novo
  }
  if (!duplicada) {
    await writeAuditLog(db, {
      tenantId,
      agentId: null,
      actor: "sistema",
      action: eco ? "whatsapp.eco" : "whatsapp.entrada",
      outcome: "ok",
      input: { numero, tipo, contato: contato.tipo, nome: contato.nome },
      result: { id: ins.data?.id ?? null },
    });
  }
  return apiOk({ ok: true, duplicada });
}
