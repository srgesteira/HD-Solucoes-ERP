import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { getCurrentTenantId, isCurrentUserTenantAdmin } from "@/modules/core/lib/tenant";
import { createServerSupabaseClient } from "@/shared/db/supabase/server";
import { calculateMaterialRequirements, processMrpForSalesOrder } from "@/modules/pcp/lib/mrp-service";
import { issueRequisitionsAsPurchaseOrder } from "@/modules/compras/lib/purchasing/requisition-issue";
import { ensurePayablesForPurchaseOrder, purchaseOrderRowToPayablesInput } from "@/modules/compras/lib/purchasing/purchase-payables";

import { requisicoesAbertas, textoListaComprador, dedupeComprador } from "@/modules/agent/lib/listas-robos";
import { todayIsoSaoPaulo } from "@/shared/utils/date";
import { comLogDoRobo, travaEfeitoExternoDoRobo } from "@/modules/agent/lib/governance";
import { exigirAprovacao } from "@/modules/agent/lib/approvals";
import { contextoFornecedorItem, limiteValidade } from "@/modules/agent/lib/learning";
import { confirmarPedidoEfetivado } from "@/modules/vendas/lib/sales/confirm-sales-order";
import { setSalesOrderInvoiceDocumentType } from "@/modules/faturamento/lib/invoice-document-type";
import { isInvoiceDocumentType, type InvoiceDocumentType } from "@/modules/core/types/sales-order-billing.types";
import { saveSalesOrderItemUsageType } from "@/modules/faturamento/lib/fiscal-order-review-service";
import { isItemUsageType, type ItemUsageType } from "@/modules/fiscal/lib/item-usage-type";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * Robô Comprador — usado pela HD Central (e chamado pelo PCP quando há pedido sem plano).
 * Autorização: Bearer AGENT_API_KEY, ou sessão de administrador.
 *
 * GET                → PVs confirmados que ainda não passaram pelo MRP + requisições de compra em aberto.
 * GET ?pv=28         → o que falta comprar para o PV (MRP: necessidade x estoque x a caminho),
 *                      agrupado por fornecedor preferido, com último custo; e as requisições já abertas do PV.
 * POST { pv, acao: "planejar" }  → roda o MRP do PV como no botão do ERP: cria as requisições de compra
 *                                  rastreadas ao pedido e a OP (igual ao "Confirmar" do MRP). Não manda nada para fora.
 * POST { acao: "emitir_pc", requisicoes: [ids], fornecedor_id? } → junta requisições num PC em rascunho.
 *                                  Enviar o PC ao fornecedor continua sendo com OK do Helder.
 */

type Admin = ReturnType<typeof createSupabaseAdminClient>;
type Quem = { tenant: string; userId: string };

async function resolver(request: NextRequest, admin: Admin): Promise<Quem | NextResponse> {
  const key = (process.env.AGENT_API_KEY ?? "").trim();
  const sent = (request.headers.get("authorization") ?? "").trim().replace(/^bearer\s+/i, "").trim();
  if (key && sent && sent === key) {
    const { data } = await admin.from("tenants").select("id").limit(1);
    const tenant = data?.[0]?.id;
    if (!tenant) return apiError("Tenant não encontrado", 403);
    const { data: adm } = await asUntypedAdmin(admin)
      .from("user_profiles")
      .select("id")
      .eq("tenant_id", tenant)
      .eq("role", "admin")
      .order("created_at", { ascending: true })
      .limit(1);
    const userId = (adm?.[0] as { id?: string } | undefined)?.id;
    if (!userId) return apiError("Nenhum administrador no tenant.", 403);
    return { tenant, userId };
  }
  if (!(await isCurrentUserTenantAdmin())) return apiError("Não autorizado", 401);
  const tenant = await getCurrentTenantId();
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!tenant || !user) return apiError("Tenant não encontrado", 403);
  return { tenant, userId: user.id };
}

type PV = { id: string; order_number: string; client_name: string | null; status: string; expected_delivery: string | null; mrp_processed: boolean | null };

async function acharPv(admin: Admin, tenant: string, pv: string): Promise<PV | string> {
  const num = pv.match(/(\d+)\D*$/)?.[1] ?? "";
  if (!num) return "Informe o pedido (pv).";
  const { data, error } = await asUntypedAdmin(admin)
    .from("sales_orders")
    .select("id, order_number, client_name, status, expected_delivery, mrp_processed")
    .eq("tenant_id", tenant)
    .ilike("order_number", `%${num.replace(/^0+/, "") || "0"}`)
    .limit(20);
  if (error) return error.message;
  const certos = ((data ?? []) as PV[]).filter(
    (p) => p.order_number.toUpperCase() === pv.trim().toUpperCase() || Number(p.order_number.split("-").pop()) === Number(num)
  );
  if (certos.length === 1) return certos[0];
  return certos.length ? `Mais de um pedido bate com ${pv}.` : `Pedido ${pv} não encontrado.`;
}

async function requisicoesDoPv(admin: Admin, tenant: string, soId: string) {
  const db = asUntypedAdmin(admin);
  const { data: itens } = await db
    .from("sales_order_items")
    .select("id, production_order_id")
    .eq("tenant_id", tenant)
    .eq("sales_order_id", soId);
  const linhas = (itens ?? []) as Array<{ id: string; production_order_id: string | null }>;
  const idsItem = linhas.map((l) => l.id);
  const idsOp = [...new Set(linhas.map((l) => l.production_order_id).filter((x): x is string => !!x))];
  if (!idsItem.length) return [];
  const filtros = [`sales_order_item_id.in.(${idsItem.join(",")})`];
  if (idsOp.length) filtros.push(`production_order_id.in.(${idsOp.join(",")})`);
  const { data } = await db
    .from("purchase_order_items")
    .select("id, description, quantity, need_date, suggested_supplier_id, product_id, purchase_order_id, status")
    .eq("tenant_id", tenant)
    .eq("is_suggestion", false)
    .or(filtros.join(","));
  return (data ?? []) as Array<{
    id: string;
    description: string;
    quantity: number;
    need_date: string | null;
    suggested_supplier_id: string | null;
    product_id: string | null;
    purchase_order_id: string | null;
    status: string;
  }>;
}

async function nomesFornecedores(admin: Admin, ids: string[]) {
  const m = new Map<string, string>();
  const u = [...new Set(ids.filter(Boolean))];
  if (!u.length) return m;
  const { data } = await asUntypedAdmin(admin).from("suppliers").select("*").in("id", u);
  for (const s of (data ?? []) as Array<Record<string, unknown>>)
    m.set(String(s.id), String(s.trade_name || s.name || s.company_name || "fornecedor").slice(0, 40));
  return m;
}

async function getHandler(request: NextRequest) {
  const admin = createSupabaseAdminClient();
  const quem = await resolver(request, admin);
  if (quem instanceof NextResponse) return quem;
  const { tenant } = quem;
  const db = asUntypedAdmin(admin);
  const pvParam = request.nextUrl.searchParams.get("pv");

  try {
    // ?lista=1 (07/12/2026): TODAS as requisições abertas, numeradas — a lista do Comprador das 7h30.
    if (request.nextUrl.searchParams.get("lista") === "1") {
      const hoje = todayIsoSaoPaulo();
      const itens = await requisicoesAbertas(db, tenant);
      return apiOk({ hoje, total: itens.length, dedupe_key: dedupeComprador(hoje), itens, texto: itens.length ? textoListaComprador(itens, hoje) : "" });
    }
    if (!pvParam) {
      const { data: pvs } = await db
        .from("sales_orders")
        .select("order_number, client_name, expected_delivery, status, mrp_processed")
        .eq("tenant_id", tenant)
        .in("status", ["confirmed", "in_production"])
        .order("expected_delivery", { ascending: true });
      const { count } = await db
        .from("purchase_order_items")
        .select("id", { count: "exact", head: true })
        .eq("tenant_id", tenant)
        .eq("is_suggestion", false)
        .eq("status", "draft")
        .is("purchase_order_id", null);
      const lista = (pvs ?? []) as Array<{ order_number: string; client_name: string | null; expected_delivery: string | null; mrp_processed: boolean | null }>;
      return apiOk({
        sem_mrp: lista.filter((p) => !p.mrp_processed).map((p) => ({ pv: p.order_number, cliente: p.client_name, entrega: p.expected_delivery })),
        requisicoes_abertas: count ?? 0,
      });
    }

    const so = await acharPv(admin, tenant, pvParam);
    if (typeof so === "string") return apiError(so, 404);
    const reqs = await calculateMaterialRequirements(admin, tenant, so.id);
    // ?bruto=1 (04/12/2026): necessidade BRUTA de todas as linhas do MRP (estoque ainda não é confiável).
    if (request.nextUrl.searchParams.get("bruto") === "1") {
      const ids = [...new Set(reqs.map((r) => r.product_id))];
      const { data: ps } = ids.length
        ? await db
            .from("products")
            .select("id, technical_code, name, has_composition, gera_requisicao, purchase_lead_time_days, preferred_supplier:suppliers!products_preferred_supplier_id_fkey(name)")
            .in("id", ids)
        : { data: [] };
      const mp = new Map(((ps ?? []) as Array<Record<string, unknown>>).map((p) => [String(p.id), p]));
      return apiOk({
        pv: so.order_number,
        cliente: so.client_name,
        entrega: so.expected_delivery,
        status: so.status,
        mrp_rodado: !!so.mrp_processed,
        linhas: reqs.map((r) => {
          const p = mp.get(r.product_id) ?? {};
          const cod = String(p.technical_code ?? "");
          return {
            codigo: cod,
            descricao: r.description,
            necessario: r.needed,
            unidade: r.unit,
            estoque_erp: r.quantity_on_hand,
            falta_liquida: r.shortage,
            tipo: p.has_composition || /^HD[12]-/.test(cod) ? "producao_interna" : p.gera_requisicao === false ? "nao_gera_requisicao" : "compra",
            fornecedor_preferido: (p.preferred_supplier as { name?: string } | null)?.name ?? null,
            lead_time_dias: p.purchase_lead_time_days ?? null,
          };
        }),
      });
    }
    const faltas = reqs.filter((r) => r.shortage > 0.0001);
    const prodIds = [...new Set(faltas.map((f) => f.product_id))];
    const { data: prods } = prodIds.length
      ? await db.from("products").select("id, preferred_supplier_id, cost_price, technical_code").in("id", prodIds)
      : { data: [] };
    const pm = new Map(
      ((prods ?? []) as Array<{ id: string; preferred_supplier_id: string | null; cost_price: number | null; technical_code: string | null }>).map((p) => [p.id, p])
    );
    // Banco de aprendizado: item sem fornecedor preferido → usa a regra válida (6 meses) do comprador
    // antes de perguntar. A regra só diz QUEM; o pedido de compra continua indo para a fila (risco Alto).
    const aprendido = new Map<string, { fornecedor_id: string; ultimo_pc: string | null }>();
    const semPreferido = prodIds.filter((id) => !pm.get(id)?.preferred_supplier_id);
    if (semPreferido.length) {
      const { data: comp } = await db.from("agents").select("id").eq("tenant_id", tenant).eq("slug", "comprador").maybeSingle();
      if (comp?.id) {
        const { data: regras } = await db
          .from("robot_learning")
          .select("context, approved_answer")
          .eq("tenant_id", tenant)
          .eq("agent_id", comp.id)
          .gt("last_confirmed_at", limiteValidade())
          .in("context", semPreferido.map(contextoFornecedorItem));
        for (const r of (regras ?? []) as Array<{ context: string; approved_answer: Record<string, unknown> | null }>) {
          const fid = r.approved_answer?.fornecedor_id;
          if (typeof fid === "string") {
            aprendido.set(r.context.slice("fornecedor_item:".length), {
              fornecedor_id: fid,
              ultimo_pc: typeof r.approved_answer?.ultimo_pc === "string" ? (r.approved_answer.ultimo_pc as string) : null,
            });
          }
        }
      }
    }
    const abertas = await requisicoesDoPv(admin, tenant, so.id);
    const forn = await nomesFornecedores(admin, [
      ...[...pm.values()].map((p) => p.preferred_supplier_id ?? ""),
      ...[...aprendido.values()].map((a) => a.fornecedor_id),
      ...abertas.map((a) => a.suggested_supplier_id ?? ""),
    ]);
    const grupos = new Map<string, { fornecedor: string; itens: unknown[]; custo_estimado: number }>();
    for (const f of faltas) {
      const p = pm.get(f.product_id);
      const regra = aprendido.get(f.product_id);
      const fid = p?.preferred_supplier_id ?? regra?.fornecedor_id ?? "";
      const g = grupos.get(fid) ?? { fornecedor: forn.get(fid) ?? "sem fornecedor preferido", itens: [], custo_estimado: 0 };
      const custo = Number(p?.cost_price ?? 0);
      g.itens.push({
        codigo: p?.technical_code ?? null,
        descricao: f.description,
        falta: Math.round(f.shortage * 1000) / 1000,
        unidade: f.unit,
        necessario: f.needed,
        estoque: f.quantity_on_hand,
        a_caminho: f.quantity_incoming,
        custo_unit: custo || null,
        fornecedor_por: p?.preferred_supplier_id ? "cadastro" : regra ? `banco_de_aprendizado (último ${regra.ultimo_pc ?? "PC"})` : "perguntar",
      });
      g.custo_estimado += custo * f.shortage;
      grupos.set(fid, g);
    }
    // Item 3 do fluxo (15/12/2026): COMO se compra de cada fornecedor (retira, WhatsApp, e-mail, Mercado Livre...).
    // Regra no banco de aprendizado do comprador, contexto como_compra:<fornecedor_id>, gravada via
    // POST /api/learning {robo:"comprador", contexto, pergunta, resposta:{canal, contato?, link?, obs?}}.
    const comoCompra = new Map<string, Record<string, unknown>>();
    const fids = [...grupos.keys()].filter(Boolean);
    if (fids.length) {
      const { data: comp } = await db.from("agents").select("id").eq("tenant_id", tenant).eq("slug", "comprador").maybeSingle();
      if (comp?.id) {
        const { data: regras } = await db
          .from("robot_learning")
          .select("context, approved_answer")
          .eq("tenant_id", tenant)
          .eq("agent_id", comp.id)
          .gt("last_confirmed_at", limiteValidade())
          .in("context", fids.map((id) => `como_compra:${id}`));
        for (const r of (regras ?? []) as Array<{ context: string; approved_answer: Record<string, unknown> | null }>) {
          if (r.approved_answer) comoCompra.set(r.context.slice("como_compra:".length), r.approved_answer);
        }
      }
    }
    return apiOk({
      pv: so.order_number,
      cliente: so.client_name,
      entrega: so.expected_delivery,
      mrp_rodado: !!so.mrp_processed,
      tem_falta: faltas.length > 0,
      comprar: [...grupos.entries()].map(([fornecedor_id, g]) => ({
        fornecedor_id: fornecedor_id || null,
        ...g,
        como_compra: comoCompra.get(fornecedor_id) ?? null,
        perguntar_como_compra: !comoCompra.has(fornecedor_id),
        custo_estimado: Math.round(g.custo_estimado * 100) / 100,
      })),
      requisicoes: abertas.map((a) => ({
        id: a.id,
        descricao: a.description,
        quantidade: a.quantity,
        precisa_em: a.need_date,
        fornecedor: a.suggested_supplier_id ? forn.get(a.suggested_supplier_id) ?? null : null,
        fornecedor_id: a.suggested_supplier_id,
        em_pc: !!a.purchase_order_id,
        status: a.status,
      })),
    });
  } catch (e) {
    return apiError(e instanceof Error ? e.message : "Erro no comprador.", 500);
  }
}

async function postHandler(request: NextRequest) {
  const admin = createSupabaseAdminClient();
  const quem = await resolver(request, admin);
  if (quem instanceof NextResponse) return quem;
  const { tenant, userId } = quem;
  const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const acao = String(b.acao ?? "");

  try {
    // Norma (04/12/2026): confirmar PV efetivado → efeitos da confirmação + MRP "production" (OPs + requisições).
    // { acao:"confirmar", pv, tipo_nota?: "nfe_product"|..., utilizacao?: "consumo"|..., manter_entrega?: true }
    if (acao === "confirmar") {
      const so = await acharPv(admin, tenant, String(b.pv ?? ""));
      if (typeof so === "string") return apiError(so, 404);
      const tipo = typeof b.tipo_nota === "string" ? b.tipo_nota.trim() : "";
      if (tipo && !isInvoiceDocumentType(tipo)) return apiError("tipo_nota inválido (nfse, nfe_product, nfe_industrialization, nfe_remessa).", 400);
      const uso = typeof b.utilizacao === "string" ? b.utilizacao.trim() : "";
      if (uso && !isItemUsageType(uso)) return apiError("utilizacao inválida (consumo, materia_prima, revenda).", 400);
      const fiscal: string[] = [];
      if (tipo) {
        const r = await setSalesOrderInvoiceDocumentType(admin, tenant, so.id, tipo as InvoiceDocumentType);
        fiscal.push(r.ok ? `tipo de nota = ${tipo}` : `tipo de nota: ${r.reasons.join(" ")}`);
      }
      if (uso) {
        const { data: its } = await admin.from("sales_order_items").select("id").eq("sales_order_id", so.id).eq("tenant_id", tenant);
        let ok = 0;
        for (const it of its ?? []) {
          const r = await saveSalesOrderItemUsageType(admin, tenant, so.id, it.id, uso as ItemUsageType);
          if (r.ok) ok++;
          else fiscal.push(`utilização item ${it.id.slice(0, 8)}: ${r.reasons.join(" ")}`);
        }
        fiscal.push(`utilização ${uso} em ${ok} item(ns)`);
      }
      const c = await confirmarPedidoEfetivado(admin, tenant, so.id, userId, { manterEntrega: b.manter_entrega === true });
      if (!c.confirmado) return apiError(`${so.order_number}: ${c.motivo}`, 400);
      return apiOk({ pv: so.order_number, confirmado: true, entrega: c.expected_delivery, fiscal, avisos: c.avisos, mrp: c.mrp });
    }

    if (acao === "planejar") {
      const so = await acharPv(admin, tenant, String(b.pv ?? ""));
      if (typeof so === "string") return apiError(so, 404);
      // refazer=true: roda de novo (OPs existentes são reaproveitadas; só completa as requisições).
      if (so.mrp_processed && b.refazer !== true) return apiError(`${so.order_number} já foi planejado (MRP rodado). Use refazer:true para completar as requisições.`, 400);
      const r = await processMrpForSalesOrder(admin, tenant, userId, so.id, true, { createTracePurchaseOrders: true });
      const abertas = await requisicoesDoPv(admin, tenant, so.id);
      return apiOk({
        planejado: true,
        pv: so.order_number,
        linhas: r.lines.length,
        requisicoes: abertas.filter((a) => !a.purchase_order_id).length,
      });
    }

    // 07/12/2026 (Helder): { acao:"descartar", requisicoes:[ids] } → requisição aberta (rascunho, sem PC) vira "dismissed".
    // Interno: não fala com fornecedor. Só mexe em requisição ainda aberta.
    if (acao === "descartar") {
      const ids = Array.isArray(b.requisicoes) ? b.requisicoes.filter((x): x is string => typeof x === "string").slice(0, 200) : [];
      if (!ids.length) return apiError("Informe requisicoes: [ids].", 400);
      const { data, error } = await asUntypedAdmin(admin)
        .from("purchase_order_items")
        .update({ status: "dismissed" })
        .eq("tenant_id", tenant)
        .eq("is_suggestion", false)
        .eq("status", "draft")
        .is("purchase_order_id", null)
        .in("id", ids)
        .select("id");
      if (error) return apiError("Erro ao descartar: " + error.message, 500);
      const feitos = ((data ?? []) as Array<{ id: string }>).map((d) => d.id);
      return apiOk({ descartadas: feitos.length, ignoradas: ids.filter((i) => !feitos.includes(i)) });
    }

    if (acao === "emitir_pc") {
      const trava = await travaEfeitoExternoDoRobo(request, tenant, "comprador.emitir_pc");
      if (trava) return trava;
      const ids = Array.isArray(b.requisicoes) ? b.requisicoes.filter((x): x is string => typeof x === "string") : [];
      if (!ids.length) return apiError("Informe requisicoes (ids).", 400);
      const fornecedor = typeof b.fornecedor_id === "string" && b.fornecedor_id.trim() ? b.fornecedor_id.trim() : null;
      // Fase 5: robô só emite PC com pedido APROVADO pelo diretor (mesmo fornecedor e mesmas requisições).
      const db = asUntypedAdmin(admin);
      const { data: forn } = fornecedor
        ? await db.from("suppliers").select("name").eq("id", fornecedor).eq("tenant_id", tenant).maybeSingle()
        : { data: null };
      const chave = `pc:${fornecedor ?? "sem-fornecedor"}:${[...ids].sort().join(",")}`.slice(0, 120);
      const aprov = await exigirAprovacao(request, tenant, "comprador", b.aprovacao_id, {
        acao: "compra.pedido",
        chave,
        resumo: `Pedido de compra para ${(forn?.name as string) ?? "fornecedor a definir"} — ${ids.length} requisição(ões)${b.pv ? ` do ${String(b.pv)}` : ""}`,
        dados: { fornecedor_id: fornecedor, fornecedor: (forn?.name as string) ?? null, requisicoes: ids, pv: b.pv ?? null },
      });
      if (!aprov.ok) return aprov.response;
      const r = await issueRequisitionsAsPurchaseOrder(admin, tenant, userId, ids, { supplier_id: fornecedor });
      return apiOk({ emitido: true, resultado: r });
    }

    // 07/12/2026 (Helder): compra já feita por fora (Mercado Livre, balcão, cartão) → registrar o PC no ERP.
    // { acao:"compra_avulsa", requisicoes:[{id, qtd?, preco_unit}], fornecedor_id? | fornecedor_nome?,
    //   vencimento:"AAAA-MM-DD", observacao?, pv?, aprovacao_id? }
    // Reabre requisição descartada (sem PC), ajusta qtd/preço, emite o PC já "confirmed" (compra feita)
    // e gera a conta a pagar com o vencimento informado. Interno: não fala com fornecedor. Passa por /aprovacoes.
    if (acao === "compra_avulsa") {
      const db = asUntypedAdmin(admin);
      const linhas = Array.isArray(b.requisicoes)
        ? (b.requisicoes as Array<{ id?: unknown; qtd?: unknown; preco_unit?: unknown }>)
            .filter((r) => typeof r?.id === "string")
            .map((r) => ({
              id: String(r.id),
              qtd: r.qtd == null ? null : Number(r.qtd),
              preco: Number(r.preco_unit),
            }))
        : [];
      if (!linhas.length) return apiError("Informe requisicoes: [{id, qtd?, preco_unit}].", 400);
      if (linhas.some((l) => !(l.preco >= 0) || (l.qtd != null && !(l.qtd > 0))))
        return apiError("preco_unit (>= 0) e qtd (> 0) precisam ser números.", 400);
      const venc = typeof b.vencimento === "string" ? b.vencimento.trim() : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(venc)) return apiError("Informe vencimento: AAAA-MM-DD.", 400);
      const obs = typeof b.observacao === "string" ? b.observacao.trim().slice(0, 500) : "";

      const { data: reqs } = await db
        .from("purchase_order_items")
        .select("id, description, quantity, unit, status, purchase_order_id")
        .eq("tenant_id", tenant)
        .eq("is_suggestion", false)
        .in("id", linhas.map((l) => l.id));
      const achadas = (reqs ?? []) as Array<{
        id: string; description: string; quantity: number; unit: string; status: string; purchase_order_id: string | null;
      }>;
      if (achadas.length !== linhas.length) return apiError("Requisição não encontrada.", 404);
      const ruim = achadas.find((r) => r.purchase_order_id || !["draft", "dismissed"].includes(r.status));
      if (ruim) return apiError(`Requisição ${ruim.id.slice(0, 8)} já está num PC ou não está aberta/descartada.`, 400);

      // Fornecedor: id, ou nome (acha ativo pelo nome; se não existir, cadastra depois da aprovação).
      let fornecedorId = typeof b.fornecedor_id === "string" && b.fornecedor_id.trim() ? b.fornecedor_id.trim() : null;
      const fornecedorNome = typeof b.fornecedor_nome === "string" ? b.fornecedor_nome.trim().slice(0, 120) : "";
      let fornecedorLabel = fornecedorNome;
      if (fornecedorId) {
        const { data: f } = await db.from("suppliers").select("name").eq("id", fornecedorId).eq("tenant_id", tenant).maybeSingle();
        if (!f) return apiError("fornecedor_id não encontrado.", 404);
        fornecedorLabel = String(f.name);
      } else if (fornecedorNome) {
        const { data: fs } = await db
          .from("suppliers")
          .select("id, name")
          .eq("tenant_id", tenant)
          .eq("is_active", true)
          .ilike("name", fornecedorNome)
          .limit(1);
        const f = (fs ?? [])[0] as { id: string; name: string } | undefined;
        if (f) { fornecedorId = f.id; fornecedorLabel = f.name; }
      } else return apiError("Informe fornecedor_id ou fornecedor_nome.", 400);

      const total = linhas.reduce((s, l) => {
        const r = achadas.find((a) => a.id === l.id)!;
        return s + (l.qtd ?? Number(r.quantity)) * l.preco;
      }, 0);
      const itensTxt = linhas
        .map((l) => {
          const r = achadas.find((a) => a.id === l.id)!;
          return `${l.qtd ?? r.quantity} ${r.unit} ${r.description} @ R$ ${l.preco.toFixed(2)}`;
        })
        .join("; ");
      const chave = `avulsa:${fornecedorLabel.toLowerCase()}:${linhas.map((l) => l.id).sort().join(",")}`.slice(0, 120);
      const aprov = await exigirAprovacao(request, tenant, "comprador", b.aprovacao_id, {
        acao: "compra.pedido",
        chave,
        resumo: `Registrar compra já feita — ${fornecedorLabel}: ${itensTxt} · total R$ ${total.toFixed(2)} · vence ${venc}${b.pv ? ` · ${String(b.pv)}` : ""}`,
        dados: { fornecedor_id: fornecedorId, fornecedor: fornecedorLabel, requisicoes: linhas, vencimento: venc, total, observacao: obs, pv: b.pv ?? null },
      });
      if (!aprov.ok) return aprov.response;

      if (!fornecedorId) {
        const base = fornecedorNome.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "FORN";
        for (let i = 0; i < 5 && !fornecedorId; i++) {
          const { data: novo, error } = await db
            .from("suppliers")
            .insert({ tenant_id: tenant, code: i ? `${base}-${i + 1}` : base, name: fornecedorNome, is_active: true, notes: "Cadastrado pelo Comprador (compra avulsa)." })
            .select("id")
            .single();
          if (novo) fornecedorId = (novo as { id: string }).id;
          else if (error?.code !== "23505") return apiError("Erro ao cadastrar fornecedor: " + (error?.message ?? ""), 500);
        }
        if (!fornecedorId) return apiError("Não consegui gerar código para o fornecedor.", 500);
      }

      for (const l of linhas) {
        const r = achadas.find((a) => a.id === l.id)!;
        const qtd = l.qtd ?? Number(r.quantity);
        const { error } = await db
          .from("purchase_order_items")
          .update({ status: "draft", quantity: qtd, unit_price: l.preco, total_price: Math.round(qtd * l.preco * 100) / 100 })
          .eq("tenant_id", tenant)
          .eq("id", l.id)
          .is("purchase_order_id", null);
        if (error) return apiError("Erro ao reabrir requisição: " + error.message, 500);
      }

      const r = await issueRequisitionsAsPurchaseOrder(admin, tenant, userId, linhas.map((l) => l.id), { supplier_id: fornecedorId });
      const { data: po } = await db
        .from("purchase_orders")
        .select("id, po_number, order_date, expected_delivery, actual_delivery, supplier_id, subtotal, discount, tax, total_ipi, freight_cost, insurance_cost, other_costs, total_tax_non_creditable, notes")
        .eq("id", r.purchase_order_id)
        .single();
      const p = po as Record<string, unknown> & { order_date: string; expected_delivery: string | null; notes: string | null };
      const baseData = String(p.expected_delivery ?? p.order_date).slice(0, 10);
      const dias = Math.round((Date.parse(venc + "T12:00:00Z") - Date.parse(baseData + "T12:00:00Z")) / 86400000);
      const notas = [p.notes, `Compra já feita (registrada pelo Comprador).${obs ? " " + obs : ""}`].filter(Boolean).join("\n");
      const { error: upErr } = await db
        .from("purchase_orders")
        .update({ status: "confirmed", payment_installments: 1, payment_days_to_first_due: dias, payment_days_between_installments: 0, notes: notas, approved_by: userId, approved_at: new Date().toISOString() })
        .eq("id", r.purchase_order_id);
      if (upErr) return apiError("PC criado mas não confirmado: " + upErr.message, 500);
      const contas = await ensurePayablesForPurchaseOrder(
        admin,
        tenant,
        purchaseOrderRowToPayablesInput({ ...p, payment_installments: 1, payment_days_to_first_due: dias, payment_days_between_installments: 0, payment_installment_amounts: [] } as unknown as Parameters<typeof purchaseOrderRowToPayablesInput>[0]),
        { previousStatus: "draft", currentStatus: "confirmed" }
      );
      return apiOk({ registrado: true, pc: r.po_number, purchase_order_id: r.purchase_order_id, fornecedor: fornecedorLabel, total, vencimento: venc, contas_a_pagar: contas });
    }

    if (acao === "fornecedor_preferido") {
      const itens = Array.isArray(b.itens) ? (b.itens as Array<{ produto_id?: string; fornecedor_id?: string }>) : [];
      const db = asUntypedAdmin(admin);
      const out: string[] = [];
      for (const it of itens) {
        if (!it.produto_id || !it.fornecedor_id) continue;
        const { error } = await db
          .from("products")
          .update({ preferred_supplier_id: it.fornecedor_id })
          .eq("id", it.produto_id)
          .eq("tenant_id", tenant);
        out.push(`${it.produto_id.slice(0, 8)} ${error ? "ERRO " + error.message : "ok"}`);
      }
      return apiOk({ atualizados: out.filter((x) => x.endsWith("ok")).length, detalhes: out });
    }

    return apiError('acao deve ser "planejar", "emitir_pc", "compra_avulsa", "descartar" ou "fornecedor_preferido".', 400);
  } catch (e) {
    return apiError(e instanceof Error ? e.message : "Erro no comprador.", 500);
  }
}

export const GET = comLogDoRobo("comprador", "comprador", getHandler);
export const POST = comLogDoRobo("comprador", "comprador", postHandler);
