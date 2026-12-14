import { NextRequest, NextResponse } from "next/server";
import { comLogDoRobo } from "@/modules/agent/lib/governance";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { getCurrentTenantId, isCurrentUserTenantAdmin } from "@/modules/core/lib/tenant";
import { recordAuditEvent } from "@/modules/core/lib/audit/audit-log";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { createServerSupabaseClient } from "@/shared/db/supabase/server";
import { convertQuoteToSalesOrder } from "@/modules/vendas/lib/sales/quote-convert";
import { confirmarPedidoEfetivado } from "@/modules/vendas/lib/sales/confirm-sales-order";
import { criarProdutoAcabado } from "@/modules/agent/lib/produto-criar";
import type { Tables } from "@/modules/core/types/database";
import type { QuotePrintData } from "@/modules/vendas/lib/sales/quote-display";
import { generateQuotePdfBuffer } from "@/modules/vendas/lib/sales/generate-quote-pdf";
import { quoteFileName } from "@/modules/vendas/lib/sales/send-quote-email";
import { sortQuoteItemsByLineNumber } from "@/modules/vendas/lib/sales/quote-items-order";
import { nextRevisionOnSend } from "@/modules/vendas/lib/sales/quote-revision";
import {
  confidentialPricingErrorMessage,
  findConfidentialPricingText,
} from "@/modules/vendas/lib/sales/quote-confidential-guard";
import {
  buscarClientes,
  buscarProdutos,
  criarOrcamento,
  editarOrcamento,
  ehErro,
  resolverCliente,
} from "@/modules/agent/lib/orcamento-criar";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
/** Geração de PDF com Chromium headless (cold start ~5–10 s). */
export const maxDuration = 120;

/**
 * Orçamento para a HD Central (Claude) — o mesmo PDF do botão "Baixar PDF" e o
 * "marcar como enviado" de quando a proposta sai pelo e-mail do agente (/api/agent/mail).
 * Autorização: Bearer AGENT_API_KEY, ou sessão de administrador.
 *
 * GET  ?orcamento=584 | ORC-2026-0584 | <uuid>               → resumo (JSON)
 * GET  ?orcamento=584&formato=pdf                             → PDF do orçamento (application/pdf)
 * GET  ?produtos=<texto> | ?clientes=<texto>                 → busca (sem custo) para montar o orçamento
 * POST { acao: "criar", cliente_id | cliente:{nome,cnpj?,contato?,telefone?,email?,cidade?,uf?},
 *        itens:[{descricao, quantidade, preco_unitario, produto_id|produto_codigo, unidade?, observacao?}],
 *        observacoes?, validade_dias?, prazo_entrega_dias_uteis?, condicao_pagamento?, frete?: FOB|CIF|Outro,
 *        valor_frete?, email_cliente?, parcelas?: [{dias, percentual}] }
 *                                                             → rascunho (mesma lógica da tela) { id, numero, total }
 *      parcelas: ex. [{"dias":0,"percentual":30},{"dias":21,"percentual":70}] = 30% à vista + 70% a 21 dias
 *      da emissão; valores calculados sobre o total (última parcela fecha os centavos); dias com
 *      espaçamento constante; soma = 100. condicao_pagamento junto vira o texto impresso.
 *      Só preço de venda: campos de custo/fator/markup são recusados (400) e texto que cite
 *      fator/custo/margem nas observações ou descrições é recusado (422).
 * POST { acao: "cadastrar_cliente", cliente:{nome,cnpj?,telefone?,email?,cidade?,uf?},
 *        contato?:{nome, email?, telefone?, whatsapp?, cargo?, principal?, decisor?, nota?} }   (14/12/2026)
 *     → acha ou cria o cliente (mesma regra do "criar") e grava o contato no CRM (não duplica por e-mail/WhatsApp).
 *       Cliente achado sem telefone/e-mail recebe os que vierem. Nada sai para fora.
 * POST { acao: "criar_produto", nome, familia_de?: "HD1-L1I00-001", codigo?, unidade?: "PC",
 *        descricao_tecnica?, descricao?, ncm? }
 *     → 201 { id, codigo, nome, criado: true } — produto ACABADO com a classificação de familia_de;
 *     código = próximo NNN da classificação (gatilho da tela). Mesmo nome exato → 200 criado:false.
 *     Custo, preço, fator, markup e margem → 400.
 * POST { orcamento, acao: "editar", itens?, observacoes?, validade_dias?, prazo_entrega_dias_uteis?,
 *        frete?, valor_frete?, condicao_pagamento?, parcelas? }
 *     → altera só o que vier (rascunho/revisão); itens novos recalculam total e parcelas guardadas.
 * POST { orcamento, acao: "marcar_enviado", para?: [], assunto?, message_id? }
 *   → rascunho/revisão vira "sent" (send_count/revisão como no envio pela tela);
 *     já "sent" só soma send_count. Registra quote_marked_sent na auditoria.
 * POST { orcamento, acao: "aprovar", pc_cliente: "4500123" | "E-mail Fulano 14/12", manter_pendente?: false }
 *   → cliente aprovou (14/12/2026, Helder): mesmo caminho do botão Aprovar da tela —
 *     orçamento "approved", vira pedido de venda (PV) e, pela Norma de 04/12, o PV já nasce
 *     confirmado: contas a receber sincronizadas, acabado empenhado e MRP rodado (requisições).
 *     Já convertido → devolve o PV existente (idempotente). Nada sai para fora.
 */

type Admin = ReturnType<typeof createSupabaseAdminClient>;

const QUOTE_DETAIL_SELECT = `
  *,
  customer:customers(id, name, document, email, phone, address),
  items:quote_items(
    *,
    product:products!quote_items_product_id_fkey(*)
  )
`.trim();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENDABLE_STATUSES = new Set(["draft", "revision", "sent"]);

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

/** "584", "0584", "ORC-2026-0584" ou uuid → id do orçamento (o mais recente com esse número). */
async function acharOrcamento(
  admin: Admin,
  tenantId: string,
  ref: string
): Promise<{ id: string } | NextResponse> {
  const r = ref.trim();
  if (!r) return apiError("Informe orcamento (número ou id).", 400);
  if (UUID_RE.test(r)) return { id: r };
  const m = r.match(/(\d+)\s*$/);
  if (!m) return apiError(`Orçamento inválido: ${r}`, 400);
  const num = String(Number(m[1])).padStart(4, "0");
  const full = /^ORC-\d{4}-\d+$/i.test(r) ? r.toUpperCase() : null;
  let q = admin
    .from("quotes")
    .select("id, quote_number, created_at")
    .eq("tenant_id", tenantId)
    .order("created_at", { ascending: false })
    .limit(5);
  q = full ? q.eq("quote_number", full) : q.like("quote_number", `%-${num}`);
  const { data, error } = await q;
  if (error) return apiError("Erro ao buscar orçamento: " + error.message, 500);
  const row = (data ?? [])[0] as { id: string } | undefined;
  if (!row) return apiError(`Orçamento ${r} não encontrado`, 404);
  return { id: row.id };
}

async function carregar(admin: Admin, tenantId: string, id: string) {
  const { data, error } = await admin
    .from("quotes")
    .select(QUOTE_DETAIL_SELECT)
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error) return apiError("Erro ao buscar orçamento: " + error.message, 500);
  if (!data) return apiError("Orçamento não encontrado", 404);
  const row = data as unknown as Record<string, unknown> & { items?: unknown };
  return {
    ...row,
    items: Array.isArray(row.items)
      ? sortQuoteItemsByLineNumber(
          row.items as Array<{ line_number?: number | null; created_at?: string | null; id?: string | null }>
        )
      : row.items,
  } as unknown as QuotePrintData & {
    id: string;
    quote_number?: string | null;
    status?: string | null;
    send_count?: number | null;
    revision_number?: number | null;
    total?: number | null;
    client_name?: string | null;
  };
}

async function getHandler(request: NextRequest) {
  const admin = createSupabaseAdminClient();
  const tenant = await resolveTenant(request, admin);
  if (typeof tenant !== "string") return tenant;
  const sp = request.nextUrl.searchParams;
  if (sp.get("produtos") !== null || sp.get("clientes") !== null) {
    const r =
      sp.get("produtos") !== null
        ? await buscarProdutos(admin, tenant, sp.get("produtos") ?? "")
        : await buscarClientes(admin, tenant, sp.get("clientes") ?? "");
    return ehErro(r) ? apiError(r.erro, r.status) : apiOk(r);
  }
  const achado = await acharOrcamento(admin, tenant, sp.get("orcamento") ?? sp.get("id") ?? "");
  if (achado instanceof NextResponse) return achado;
  const quote = await carregar(admin, tenant, achado.id);
  if (quote instanceof NextResponse) return quote;

  if ((sp.get("formato") ?? "").toLowerCase() !== "pdf") {
    return apiOk({
      id: quote.id,
      numero: quote.quote_number ?? null,
      cliente: quote.client_name ?? null,
      status: quote.status ?? null,
      total: quote.total ?? null,
      envios: quote.send_count ?? 0,
      revisao: quote.revision_number ?? 0,
      arquivo: quoteFileName(quote),
    });
  }

  const hits = findConfidentialPricingText(quote);
  if (hits.length) return apiError(confidentialPricingErrorMessage(hits), 422);
  const { data: company } = await admin
    .from("company_settings")
    .select("*")
    .eq("tenant_id", tenant)
    .maybeSingle();
  try {
    const buffer = await generateQuotePdfBuffer(quote, (company as Tables<"company_settings"> | null) ?? null);
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${encodeURIComponent(quoteFileName(quote))}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return apiError(err instanceof Error ? err.message : "Erro ao gerar PDF", 500);
  }
}

/** Quem aparece como autor do PV: o usuário logado ou, com a chave do robô, o 1.º administrador (igual ao Comprador). */
async function usuarioDoPedido(request: NextRequest, admin: Admin, tenant: string): Promise<string | NextResponse> {
  const key = (process.env.AGENT_API_KEY ?? "").trim();
  const sent = (request.headers.get("authorization") ?? "").trim().replace(/^bearer\s+/i, "").trim();
  if (!(key && sent && sent === key)) {
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (user) return user.id;
  }
  const { data: adm } = await asUntypedAdmin(admin)
    .from("user_profiles")
    .select("id")
    .eq("tenant_id", tenant)
    .eq("role", "admin")
    .order("created_at", { ascending: true })
    .limit(1);
  const id = (adm?.[0] as { id?: string } | undefined)?.id;
  return id ?? apiError("Nenhum administrador no tenant.", 403);
}

async function aprovarOrcamento(
  request: NextRequest,
  admin: Admin,
  tenant: string,
  quoteId: string,
  b: Record<string, unknown>
) {
  const pc = String(b.pc_cliente ?? b.customer_po_number ?? "").trim();
  if (!pc) return apiError('Informe pc_cliente (n.º do pedido do cliente ou, sem n.º, ex. "E-mail Fulano 14/12").', 400);
  if (pc.length > 60) return apiError("pc_cliente: máximo 60 caracteres.", 400);

  const { data: q, error: qErr } = await admin
    .from("quotes")
    .select("id, quote_number, status, converted_to_sale_id")
    .eq("id", quoteId)
    .eq("tenant_id", tenant)
    .maybeSingle();
  if (qErr) return apiError("Erro ao buscar orçamento: " + qErr.message, 500);
  if (!q) return apiError("Orçamento não encontrado", 404);

  if (q.converted_to_sale_id) {
    const { data: so } = await admin
      .from("sales_orders")
      .select("id, order_number, status")
      .eq("id", q.converted_to_sale_id)
      .eq("tenant_id", tenant)
      .maybeSingle();
    return apiOk({ ja_convertido: true, orcamento: q.quote_number, sales_order_id: q.converted_to_sale_id, pedido: so?.order_number ?? null, status_pedido: so?.status ?? null });
  }
  const status = q.status ?? "";
  if (!["draft", "sent", "revision", "approved"].includes(status)) {
    return apiError(`Orçamento em "${status}": só rascunho, revisão, enviado ou aprovado viram pedido.`, 409);
  }

  const userId = await usuarioDoPedido(request, admin, tenant);
  if (userId instanceof NextResponse) return userId;

  if (status !== "approved") {
    const { error } = await admin.from("quotes").update({ status: "approved" }).eq("id", quoteId).eq("tenant_id", tenant);
    if (error) return apiError("Erro ao aprovar: " + error.message, 500);
  }

  const r = await convertQuoteToSalesOrder(admin, tenant, quoteId, userId, { customer_po_number: pc });
  if (!r.ok) return apiError(r.message, r.status);

  const { data: order } = await admin
    .from("sales_orders")
    .select("id, order_number")
    .eq("id", r.salesOrderId)
    .eq("tenant_id", tenant)
    .maybeSingle();
  const numero = order?.order_number ?? r.orderNumber;

  await recordAuditEvent(admin, {
    tenantId: tenant,
    actorId: null,
    actorEmail: "hd-central (robô)",
    table: "quotes",
    recordId: quoteId,
    eventKind: "quote_approved_and_converted",
    payload: { sales_order_id: r.salesOrderId, order_number: numero, pc_cliente: pc, via: "agent" },
  });

  const confirmacao =
    b.manter_pendente === true
      ? null
      : await confirmarPedidoEfetivado(admin, tenant, r.salesOrderId, userId).catch((e) => ({
          confirmado: false,
          motivo: e instanceof Error ? e.message : String(e),
          avisos: [] as string[],
        }));

  return apiOk({ orcamento: q.quote_number, status_antes: status, sales_order_id: r.salesOrderId, pedido: numero, pc_cliente: pc, confirmacao }, 201);
}

async function cadastrarCliente(admin: Admin, tenant: string, b: Record<string, unknown>) {
  const cli = await resolverCliente(admin, tenant, { cliente: b.cliente });
  if (ehErro(cli)) return apiError(cli.erro, cli.status);
  const db = asUntypedAdmin(admin);
  const t = (v: unknown) => (v === undefined || v === null ? null : String(v).trim() || null);
  const dig = (v: unknown) => String(v ?? "").replace(/\D/g, "");
  const c = (b.cliente && typeof b.cliente === "object" ? b.cliente : {}) as Record<string, unknown>;
  // completa telefone/e-mail do cadastro se estiverem vazios
  const { data: atual } = await db.from("customers").select("phone, email").eq("id", cli.id).eq("tenant_id", tenant).maybeSingle();
  const patch: Record<string, string> = {};
  const a = (atual ?? {}) as { phone?: string | null; email?: string | null };
  if (!a.phone && t(c.telefone)) patch.phone = t(c.telefone)!;
  if (!a.email && t(c.email)) patch.email = t(c.email)!;
  if (Object.keys(patch).length) await db.from("customers").update(patch).eq("id", cli.id).eq("tenant_id", tenant);

  let contato: Record<string, unknown> | null = null;
  const k = (b.contato && typeof b.contato === "object" ? b.contato : null) as Record<string, unknown> | null;
  if (k) {
    const nome = t(k.nome);
    if (!nome) return apiError("contato.nome é obrigatório.", 400);
    const email = t(k.email)?.toLowerCase() ?? null;
    const zap = dig(k.whatsapp) || null;
    const { data: existentes } = await db
      .from("crm_contacts")
      .select("id, name, email, whatsapp, phone")
      .eq("tenant_id", tenant)
      .eq("customer_id", cli.id);
    const lista = (existentes ?? []) as Array<{ id: string; name: string; email: string | null; whatsapp: string | null; phone: string | null }>;
    const ja = lista.find(
      (x) => (email && (x.email ?? "").toLowerCase() === email) || (zap && dig(x.whatsapp).endsWith(zap.slice(-10)))
    );
    if (ja) contato = { id: ja.id, nome: ja.name, criado: false };
    else {
      if (k.principal === true) await db.from("crm_contacts").update({ is_primary: false }).eq("tenant_id", tenant).eq("customer_id", cli.id);
      const { data: novo, error } = await db
        .from("crm_contacts")
        .insert({
          tenant_id: tenant,
          customer_id: cli.id,
          name: nome,
          role: t(k.cargo),
          email,
          phone: t(k.telefone),
          whatsapp: zap,
          is_primary: k.principal === true || !lista.length,
          is_decision_maker: k.decisor === true,
          notes: t(k.nota),
        })
        .select("id, name")
        .single();
      if (error || !novo) return apiError("Erro ao gravar o contato: " + (error?.message ?? "?"), 500);
      contato = { id: (novo as { id: string }).id, nome: (novo as { name: string }).name, criado: true };
    }
  }
  await recordAuditEvent(admin, {
    tenantId: tenant,
    actorId: null,
    actorEmail: "hd-central (robô)",
    table: "customers",
    recordId: cli.id,
    eventKind: "customer_registered_by_agent",
    payload: { cliente: cli.nome, criado: cli.criado, completou: Object.keys(patch), contato },
  });
  return apiOk({ cliente: { id: cli.id, nome: cli.nome, criado: cli.criado, completou: Object.keys(patch) }, contato }, cli.criado ? 201 : 200);
}

async function postHandler(request: NextRequest) {
  const admin = createSupabaseAdminClient();
  const tenant = await resolveTenant(request, admin);
  if (typeof tenant !== "string") return tenant;
  const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const acao = String(b.acao ?? "");
  if (!["marcar_enviado", "criar", "editar", "criar_produto", "aprovar", "cadastrar_cliente"].includes(acao)) {
    return apiError('acao deve ser "criar", "editar", "marcar_enviado", "aprovar", "criar_produto" ou "cadastrar_cliente".', 400);
  }
  if (acao === "cadastrar_cliente") return cadastrarCliente(admin, tenant, b);
  if (acao === "criar_produto") {
    const r = await criarProdutoAcabado(admin, tenant, b);
    if (ehErro(r)) return apiError(r.erro, r.status);
    if (r.criado) {
      await recordAuditEvent(admin, {
        tenantId: tenant,
        actorId: null,
        actorEmail: "hd-central (robô)",
        table: "products",
        recordId: r.id,
        eventKind: "product_created_by_agent",
        payload: { codigo: r.codigo, nome: r.nome, familia_de: b.familia_de ?? null },
      });
    }
    return apiOk(r, r.criado ? 201 : 200);
  }
  if (acao === "criar") {
    const r = await criarOrcamento(admin, tenant, b);
    if (ehErro(r)) return apiError(r.erro, r.status);
    await recordAuditEvent(admin, {
      tenantId: tenant,
      actorId: null,
      actorEmail: "hd-central (robô)",
      table: "quotes",
      recordId: r.id,
      eventKind: "quote_created_by_agent",
      payload: { numero: r.numero, total: r.total, itens: r.itens, cliente: r.cliente },
    });
    return apiOk(r, 201);
  }
  const achado = await acharOrcamento(admin, tenant, String(b.orcamento ?? b.id ?? ""));
  if (achado instanceof NextResponse) return achado;
  const quote = await carregar(admin, tenant, achado.id);
  if (quote instanceof NextResponse) return quote;

  if (acao === "aprovar") return aprovarOrcamento(request, admin, tenant, quote.id, b);

  if (acao === "editar") {
    const r = await editarOrcamento(
      admin,
      tenant,
      quote as unknown as { id: string; status?: string | null; notes?: string | null; quote_number?: string | null },
      b
    );
    if (ehErro(r)) return apiError(r.erro, r.status);
    await recordAuditEvent(admin, {
      tenantId: tenant,
      actorId: null,
      actorEmail: "hd-central (robô)",
      table: "quotes",
      recordId: quote.id,
      eventKind: "quote_edited_by_agent",
      payload: { numero: r.numero, total: r.total, itens: b.itens !== undefined, observacoes: b.observacoes !== undefined },
    });
    return apiOk(r);
  }

  const status = quote.status ?? "";
  if (!SENDABLE_STATUSES.has(status)) {
    return apiError(`Orçamento em "${status}": só rascunho, revisão ou já enviado podem ser marcados como enviados.`, 409);
  }
  const envios = Math.max(0, Math.trunc(Number(quote.send_count ?? 0) || 0));
  const next =
    status === "sent"
      ? { status: "sent", send_count: envios + 1, revision_number: Math.max(0, Math.trunc(Number(quote.revision_number ?? 0) || 0)) }
      : (() => {
          const n = nextRevisionOnSend({ sendCount: quote.send_count, revisionNumber: quote.revision_number });
          return { status: "sent", send_count: n.send_count, revision_number: n.revision_number };
        })();
  const { error } = await admin.from("quotes").update(next).eq("id", quote.id).eq("tenant_id", tenant);
  if (error) return apiError("Erro ao atualizar o orçamento: " + error.message, 500);

  const para = (Array.isArray(b.para) ? b.para : b.para ? [b.para] : []).map((x) => String(x)).slice(0, 10);
  await recordAuditEvent(admin, {
    tenantId: tenant,
    actorId: null,
    actorEmail: "hd-central (robô)",
    table: "quotes",
    recordId: quote.id,
    eventKind: "quote_marked_sent",
    payload: {
      via: "agent_mail",
      sent_at: new Date().toISOString(),
      to: para,
      subject: b.assunto ? String(b.assunto).slice(0, 500) : null,
      message_id: b.message_id ? String(b.message_id).slice(0, 300) : null,
      antes: status,
      send_count: next.send_count,
      revision_number: next.revision_number,
    },
  });

  return apiOk({
    id: quote.id,
    numero: quote.quote_number ?? null,
    status_antes: status,
    status: next.status,
    envios: next.send_count,
    revisao: next.revision_number,
  });
}

export const GET = comLogDoRobo("orcamento", "hd_central", getHandler);
export const POST = comLogDoRobo("orcamento", "hd_central", postHandler);
