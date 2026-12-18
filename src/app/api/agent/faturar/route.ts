import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { getCurrentTenantId, isCurrentUserTenantAdmin } from "@/modules/core/lib/tenant";
import { validateSalesOrderCanEmitNfe } from "@/modules/faturamento/lib/sales-order-invoice-gates";
import { emitirNFe, consultarNFe } from "@/modules/faturamento/lib/nfe/focusnfe.service";
import { sendAuthorizedNfeEmail } from "@/modules/fiscal/lib/bling/send-nfe-status-email";

import { comLogDoRobo, travaEfeitoExternoDoRobo, writeAuditLog, TOKEN_PREFIX } from "@/modules/agent/lib/governance";
import { exigirAprovacao } from "@/modules/agent/lib/approvals";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * Robô Faturista — usado pela HD Central quando o Helder diz "faturar PV-X".
 * Autorização: Bearer AGENT_API_KEY, ou sessão de administrador.
 *
 * GET  ?pv=PV-2026-0012 (ou só "12")  → resumo do pedido, itens, travas (gate) e notas já existentes. Não altera nada.
 * POST { pv, acao: "emitir" }    → emite a NF pelo fluxo normal do ERP (Bling/Focus), só se o gate estiver liberado.
 * POST { pv, acao: "consultar" } → atualiza o estado da última nota do pedido.
 * POST { pv, acao: "enviar", to?: [] } → envia a NF autorizada (DANFE + XML) ao cliente pelo Zoho.
 */

type Admin = ReturnType<typeof createSupabaseAdminClient>;

async function resolveTenant(request: NextRequest, admin: Admin): Promise<string | NextResponse> {
  const key = (process.env.AGENT_API_KEY ?? "").trim();
  const sent = (request.headers.get("authorization") ?? "").trim().replace(/^bearer\s+/i, "").trim();
  if (key && sent && sent === key) {
    const { data } = await admin.from("tenants").select("id").limit(1);
    return data?.[0]?.id ?? apiError("Tenant não encontrado", 403);
  }
  if (!(await isCurrentUserTenantAdmin())) return apiError("Não autorizado", 401);
  return (await getCurrentTenantId()) ?? apiError("Tenant não encontrado", 403);
}

type Pedido = {
  id: string;
  order_number: string;
  status: string;
  order_date: string | null;
  client_name: string | null;
  client_email: string | null;
  total: number | null;
  invoice_document_type: string | null;
  customer_po_number: string | null;
  fiscal_status: string | null;
  ready_for_invoice: boolean | null;
  shipping_type?: string | null;
  carrier_name?: string | null;
  freight_cost?: number | null;
  freight_payer?: string | null;
  pcp_reply_comercial_observation?: string | null;
};

async function acharPedido(admin: Admin, tenant: string, pv: string): Promise<Pedido | string> {
  const db = asUntypedAdmin(admin);
  const q = pv.trim().toUpperCase();
  if (!q) return "Informe o pedido (pv).";
  const campos =
    "id, order_number, status, order_date, client_name, client_email, total, invoice_document_type, customer_po_number, fiscal_status, ready_for_invoice, shipping_type, carrier_name, freight_cost, freight_payer, pcp_reply_comercial_observation";
  const exato = await db.from("sales_orders").select(campos).eq("tenant_id", tenant).eq("order_number", q).limit(1);
  if (exato.error) return exato.error.message;
  if (exato.data?.length) return exato.data[0] as Pedido;
  const num = q.match(/(\d+)\D*$/)?.[1] ?? "";
  if (!num) return `Pedido ${pv} não encontrado.`;
  const parcial = await db
    .from("sales_orders")
    .select(campos)
    .eq("tenant_id", tenant)
    .ilike("order_number", `%${num.replace(/^0+/, "") || "0"}`)
    .order("order_date", { ascending: false })
    .limit(20);
  if (parcial.error) return parcial.error.message;
  const lista = (parcial.data ?? []) as Pedido[];
  const certos = lista.filter(
    (p) => Number(p.order_number.split("-").pop()) === Number(num)
  );
  if (certos.length === 1) return certos[0];
  if (certos.length > 1) return `Mais de um pedido bate com "${pv}": ${certos.map((p) => p.order_number).join(", ")}.`;
  return `Pedido ${pv} não encontrado.`;
}

async function notasDo(admin: Admin, tenant: string, soId: string) {
  const db = asUntypedAdmin(admin);
  const { data } = await db
    .from("nfes")
    .select("id, status, provider, nfe_number, nfe_key, pdf_url, xml_url, customer_notified_at, created_at")
    .eq("tenant_id", tenant)
    .eq("sales_order_id", soId)
    .order("created_at", { ascending: false });
  return (data ?? []) as Array<{
    id: string;
    status: string;
    provider: string | null;
    nfe_number: string | null;
    nfe_key: string | null;
    pdf_url: string | null;
    xml_url: string | null;
    customer_notified_at: string | null;
    created_at: string;
  }>;
}

async function resumo(admin: Admin, tenant: string, so: Pedido) {
  const db = asUntypedAdmin(admin);
  const [{ data: itens }, gate, notas] = await Promise.all([
    db
      .from("sales_order_items")
      .select("line_number, description, quantity, unit, unit_price, total_price")
      .eq("tenant_id", tenant)
      .eq("sales_order_id", so.id)
      .order("line_number"),
    validateSalesOrderCanEmitNfe(admin, tenant, so.id),
    notasDo(admin, tenant, so.id),
  ]);
  return {
    pedido: {
      numero: so.order_number,
      status: so.status,
      data: so.order_date,
      cliente: so.client_name,
      email_cliente: so.client_email,
      total: so.total,
      tipo_nota: so.invoice_document_type,
      pc_cliente: so.customer_po_number,
      fiscal: so.fiscal_status,
      material_pronto: so.ready_for_invoice,
      // 14/12/2026 (Helder): pedido pronto → combinar a entrega ANTES da NF (FOB = e-mail "disponível para retirada").
      frete: {
        tipo: so.shipping_type ?? null,
        transportadora: so.carrier_name ?? null,
        valor: Number(so.freight_cost ?? 0),
        quem_paga: so.freight_payer ?? null,
      },
      entrega: (so.pcp_reply_comercial_observation ?? "").match(/\bentrega=([a-z_]+)/)?.[1] ?? null,
    },
    itens: itens ?? [],
    pode_emitir: gate.ok,
    travas: gate.reasons,
    avisos: gate.warnings,
    notas,
  };
}

async function getHandler(request: NextRequest) {
  const admin = createSupabaseAdminClient();
  const tenant = await resolveTenant(request, admin);
  if (typeof tenant !== "string") return tenant;
  const so = await acharPedido(admin, tenant, request.nextUrl.searchParams.get("pv") ?? "");
  if (typeof so === "string") return apiError(so, 404);
  try {
    return apiOk(await resumo(admin, tenant, so));
  } catch (e) {
    return apiError(e instanceof Error ? e.message : "Erro ao ler o pedido.", 500);
  }
}

async function postHandler(request: NextRequest) {
  const admin = createSupabaseAdminClient();
  const tenant = await resolveTenant(request, admin);
  if (typeof tenant !== "string") return tenant;
  const body = (await request.json().catch(() => ({}))) as { pv?: string; acao?: string; to?: unknown; aprovacao_id?: unknown; ok_helder?: unknown };
  const so = await acharPedido(admin, tenant, String(body.pv ?? ""));
  if (typeof so === "string") return apiError(so, 404);
  const acao = String(body.acao ?? "");
  if (acao === "emitir" || acao === "enviar") {
    const trava = await travaEfeitoExternoDoRobo(request, tenant, `faturar.${acao}`);
    if (trava) return trava;
  }
  // Pré-autorizado (Helder 16/12): reenviar ao cliente a NF-e JÁ AUTORIZADA do próprio pedido,
  // só para o e-mail do cadastro (sem 'to' livre).
  const envioPreAutorizado =
    acao === "enviar" &&
    !(Array.isArray(body.to) && body.to.length) &&
    (await notasDo(admin, tenant, so.id)).some((n) => n.status === "authorized");
  // OK do Helder na conversa (Helder 18/12): a HD Central já pergunta "posso emitir?" e só chama com o OK dele.
  // Só vale para a HD Central (Bearer AGENT_API_KEY, sem token de robô e sem x-robo) e exige o texto do OK, que vai para o log.
  const authz = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  const okHelder = typeof body.ok_helder === "string" ? body.ok_helder.trim() : "";
  const viaHdCentral = !!authz && !authz.startsWith(TOKEN_PREFIX) && !(request.headers.get("x-robo") ?? "").trim();
  const okNaConversa = (acao === "emitir" || acao === "enviar") && viaHdCentral && okHelder.length >= 2;
  if (okNaConversa) {
    await writeAuditLog(asUntypedAdmin(admin), {
      tenantId: tenant,
      agentId: null,
      action: `faturar.${acao}`,
      outcome: "ok",
      actor: "claude",
      input: { pv: so.order_number, ok_helder: okHelder.slice(0, 300) },
    });
  }
  if ((acao === "emitir" || acao === "enviar") && !envioPreAutorizado && !okNaConversa) {
    // Fase 5: robô só emite/envia com pedido APROVADO pelo diretor na fila (uma aprovação vale para emitir e enviar o mesmo PV).
    const valor = so.total != null ? ` (R$ ${Number(so.total).toLocaleString("pt-BR", { minimumFractionDigits: 2 })})` : "";
    const aprov = await exigirAprovacao(request, tenant, "faturista", body.aprovacao_id, {
      acao: acao === "emitir" ? "nfe.emitir" : "nfe.enviar",
      acoesAceitas: ["nfe.emitir", "nfe.enviar"],
      chave: so.order_number,
      resumo: `${acao === "emitir" ? "Emitir e enviar NF-e" : "Enviar NF-e"} do ${so.order_number} — ${so.client_name ?? "cliente"}${valor}`,
      dados: { pv: so.order_number, cliente: so.client_name, total: so.total, pedido_cliente: so.customer_po_number },
    });
    if (!aprov.ok) return aprov.response;
  }

  try {
    if (acao === "emitir") {
      const gate = await validateSalesOrderCanEmitNfe(admin, tenant, so.id);
      if (!gate.ok) return apiError(`Não dá para emitir ${so.order_number}: ${gate.reasons.join(" ")}`, 400);
      const out = await emitirNFe(admin, tenant, so.id);
      return apiOk({ emitida: true, nfe_id: out.nfe_id, ref: out.focus_ref, ...(await resumo(admin, tenant, so)) });
    }

    if (acao === "consultar") {
      const ultima = (await notasDo(admin, tenant, so.id))[0];
      if (!ultima) return apiError(`${so.order_number} não tem nota.`, 404);
      await consultarNFe(admin, tenant, ultima.id);
      return apiOk(await resumo(admin, tenant, so));
    }

    if (acao === "enviar") {
      const autorizada = (await notasDo(admin, tenant, so.id)).find((n) => n.status === "authorized");
      if (!autorizada) return apiError(`${so.order_number} não tem nota autorizada.`, 400);
      const to = Array.isArray(body.to) ? body.to.filter((e): e is string => typeof e === "string" && e.includes("@")) : undefined;
      const r = await sendAuthorizedNfeEmail(admin, tenant, autorizada.id, {
        force: true,
        toOverride: to && to.length ? to : undefined,
      });
      return apiOk({ ...r, nota: autorizada.nfe_number });
    }

    return apiError('acao deve ser "emitir", "consultar" ou "enviar".', 400);
  } catch (e) {
    return apiError(e instanceof Error ? e.message : "Erro no faturamento.", 500);
  }
}

export const GET = comLogDoRobo("faturar", "faturista", getHandler);
export const POST = comLogDoRobo("faturar", "faturista", postHandler);
