import { registerPurchaseOrderInvoice } from "@/modules/compras/lib/purchasing/purchase-payables";
import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { getCurrentTenantId, isCurrentUserTenantAdmin } from "@/modules/core/lib/tenant";
import { comLogDoRobo } from "@/modules/agent/lib/governance";
import { finalizePurchaseOrderReceive } from "@/modules/compras/lib/purchasing/purchase-order-receive-finalize";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Histórico de compras por item — SOMENTE LEITURA (13/12/2026, pedido do Helder para o Comprador).
 * Autorização: Bearer AGENT_API_KEY, ou sessão de administrador.
 *
 * GET ?item=MP-B00-015        → código do produto (contém) ou texto na descrição/nome do item
 *     [&limite=50]            → máximo de linhas (1–200, padrão 50)
 *     [&sugestoes=1]          → inclui PCs/itens de sugestão (padrão: só pedidos reais)
 * Resposta: linhas de PC (mais recentes primeiro) com fornecedor (nome, razão social, contato, e-mail,
 * telefone, CNPJ), nº do PC, data, status, quantidade, unidade, preço unitário, total e quantidade recebida.
 *
 * POST (14/12/2026, pedido do Helder — o que ele fala da produção vira dado no ERP):
 *   {"acao":"receber","pc":"60/2026","aguardando_nf":true,"data_chegada":"AAAA-MM-DD"?}
 *       → mesmo recebimento da tela (Registrar chegada do material): estoque entra; conta fica em previsão até a NF.
 *         Com NF: {"acao":"receber","pc":"…","nf_numero":"…","nf_data":"AAAA-MM-DD","nf_valor"?:n}.
 *   {"acao":"previsao","pc":"64/2026","previsao":"AAAA-MM-DD"} → muda a previsão de entrega do PC (não recebido).
 *   {"acao":"nf","pc":"57/2026","nf_numero":"026806","nf_data":"AAAA-MM-DD","nf_valor":462.53,"parcelas"?:[{vencimento,valor}]}
 *       (15/12/2026) → lança/corrige a NF de um PC já recebido (mesma regra da tela: a conta vira real com o valor
 *       e o vencimento da nota; parcela já paga não muda). Devolve as contas do PC depois.
 *   {"acao":"confirmar","pc":"65/2026","previsao"?:"AAAA-MM-DD"} (15/12/2026) → fornecedor confirmou o pedido:
 *       status enviado → confirmado (para a cobrança "recebeu meu pedido?"); previsão opcional junto.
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

type Prod = { id: string; code: string | null; name: string };
type Item = {
  id: string; purchase_order_id: string | null; product_id: string | null; description: string; quantity: number;
  unit: string; unit_price: number; total_price: number; received_quantity: number; status: string; is_suggestion: boolean;
};
type Pc = {
  id: string; po_number: string; order_date: string; status: string; supplier_id: string | null;
  expected_delivery: string | null; actual_delivery: string | null; is_suggestion: boolean;
};
type Forn = {
  id: string; name: string; legal_name: string | null; contact_person: string | null;
  email: string | null; phone: string | null; document: string | null;
};

async function getHandler(request: NextRequest): Promise<NextResponse> {
  const admin = createSupabaseAdminClient();
  const tenant = await resolveTenant(request, admin);
  if (tenant instanceof NextResponse) return tenant;
  const db = asUntypedAdmin(admin);

  const sp = request.nextUrl.searchParams;
  // texto de busca sem os caracteres que quebram o filtro .or() do PostgREST
  const q = (sp.get("item") ?? sp.get("codigo") ?? sp.get("q") ?? "").replace(/[%*,()\\]/g, " ").replace(/\s+/g, " ").trim();
  if (q.length < 3) return apiError("Informe ?item= com código ou descrição (mín. 3 caracteres).", 400);
  const limite = Math.min(200, Math.max(1, Number(sp.get("limite")) || 50));
  const sugestoes = sp.get("sugestoes") === "1";

  const { data: prods, error: e1 } = await db
    .from("products")
    .select("id, code, name")
    .eq("tenant_id", tenant)
    .or(`code.ilike.%${q}%,name.ilike.%${q}%`)
    .limit(100);
  if (e1) return apiError("Erro ao buscar produtos", 500, e1.message);
  const produtos = (prods ?? []) as Prod[];
  const ids = produtos.map((p) => p.id);

  const filtro = ids.length ? `description.ilike.%${q}%,product_id.in.(${ids.join(",")})` : `description.ilike.%${q}%`;
  let qi = db
    .from("purchase_order_items")
    .select("id, purchase_order_id, product_id, description, quantity, unit, unit_price, total_price, received_quantity, status, is_suggestion")
    .eq("tenant_id", tenant)
    .not("purchase_order_id", "is", null)
    .or(filtro)
    .limit(500);
  if (!sugestoes) qi = qi.eq("is_suggestion", false);
  const { data: its, error: e2 } = await qi;
  if (e2) return apiError("Erro ao buscar itens de PC", 500, e2.message);
  const itens = (its ?? []) as Item[];

  const pcIds = [...new Set(itens.map((i) => i.purchase_order_id).filter(Boolean))] as string[];
  const pcs = new Map<string, Pc>();
  for (let k = 0; k < pcIds.length; k += 100) {
    const { data, error } = await db
      .from("purchase_orders")
      .select("id, po_number, order_date, status, supplier_id, expected_delivery, actual_delivery, is_suggestion")
      .eq("tenant_id", tenant)
      .in("id", pcIds.slice(k, k + 100));
    if (error) return apiError("Erro ao buscar PCs", 500, error.message);
    for (const p of (data ?? []) as Pc[]) pcs.set(p.id, p);
  }

  const fIds = [...new Set([...pcs.values()].map((p) => p.supplier_id).filter(Boolean))] as string[];
  const forns = new Map<string, Forn>();
  if (fIds.length) {
    const { data, error } = await db
      .from("suppliers")
      .select("id, name, legal_name, contact_person, email, phone, document")
      .eq("tenant_id", tenant)
      .in("id", fIds);
    if (error) return apiError("Erro ao buscar fornecedores", 500, error.message);
    for (const f of (data ?? []) as Forn[]) forns.set(f.id, f);
  }

  // produtos dos itens que vieram só pela descrição
  const faltam = [...new Set(itens.map((i) => i.product_id).filter((x) => x && !ids.includes(x)))] as string[];
  if (faltam.length) {
    const { data } = await db.from("products").select("id, code, name").eq("tenant_id", tenant).in("id", faltam.slice(0, 200));
    for (const p of (data ?? []) as Prod[]) produtos.push(p);
  }
  const prodPorId = new Map(produtos.map((p) => [p.id, p]));

  const linhas = itens
    .map((i) => {
      const pc = i.purchase_order_id ? pcs.get(i.purchase_order_id) : undefined;
      if (!pc || (!sugestoes && pc.is_suggestion)) return null;
      const f = pc.supplier_id ? forns.get(pc.supplier_id) : undefined;
      const p = i.product_id ? prodPorId.get(i.product_id) : undefined;
      return {
        pc: pc.po_number,
        data: pc.order_date,
        status_pc: pc.status,
        entrega_prevista: pc.expected_delivery,
        entrega_real: pc.actual_delivery,
        fornecedor: f
          ? { nome: f.name, razao_social: f.legal_name, contato: f.contact_person, email: f.email, telefone: f.phone, cnpj: f.document }
          : null,
        codigo: p?.code ?? null,
        descricao: i.description || p?.name || "",
        quantidade: Number(i.quantity),
        unidade: i.unit,
        preco_unitario: Number(i.unit_price),
        total: Number(i.total_price),
        recebido: Number(i.received_quantity),
        status_item: i.status,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => (a.data < b.data ? 1 : a.data > b.data ? -1 : b.pc.localeCompare(a.pc)))
    .slice(0, limite);

  const brl = (n: number) => n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  const texto = linhas.length
    ? linhas
        .map(
          (l) =>
            `${l.pc} (${l.data}, ${l.status_pc}) – ${l.fornecedor?.nome ?? "sem fornecedor"}` +
            `${l.fornecedor?.contato ? ` / ${l.fornecedor.contato}` : ""} – ${l.codigo ?? ""} ${l.descricao} – ` +
            `${l.quantidade} ${l.unidade} × ${brl(l.preco_unitario)}`
        )
        .join("\n")
    : `Nenhum pedido de compra com "${q}".`;

  return apiOk({ busca: q, produtos: produtos.slice(0, 20).map((p) => ({ codigo: p.code, nome: p.name })), total_linhas: linhas.length, linhas, texto });
}

async function postHandler(request: NextRequest): Promise<NextResponse> {
  const admin = createSupabaseAdminClient();
  const tenant = await resolveTenant(request, admin);
  if (tenant instanceof NextResponse) return tenant;
  const db = asUntypedAdmin(admin);

  const b = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const acao = String(b.acao ?? "");
  const numero = String(b.pc ?? "").trim();
  if (!numero) return apiError("Informe pc (ex.: 60/2026).", 400);
  const iso = (v: unknown) => {
    const d = String(v ?? "").slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
  };
  const hoje = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });

  const { data: pcs, error } = await db
    .from("purchase_orders")
    .select("id, po_number, status, order_date, expected_delivery, actual_delivery")
    .eq("tenant_id", tenant)
    .eq("is_suggestion", false)
    .eq("po_number", numero)
    .limit(2);
  if (error) return apiError("Erro ao buscar o PC", 500, error.message);
  if (!pcs?.length) return apiError(`PC ${numero} não encontrado.`, 404);
  if (pcs.length > 1) return apiError(`Mais de um PC com o número ${numero}.`, 409);
  const pc = pcs[0] as { id: string; po_number: string; status: string; order_date: string | null; expected_delivery: string | null };
  if (pc.status === "cancelled") return apiError(`PC ${numero} está cancelado.`, 400);

  if (acao === "nf") {
    if (pc.status !== "received") return apiError(`PC ${numero} não está recebido: use acao "receber" com a NF.`, 409);
    const nfNumero = String(b.nf_numero ?? "").trim().slice(0, 40);
    const nfData = iso(b.nf_data);
    if (!nfNumero || !nfData) return apiError("Informe nf_numero e nf_data (AAAA-MM-DD).", 400);
    const nfValor = b.nf_valor === undefined || b.nf_valor === null || b.nf_valor === "" ? null : Number(b.nf_valor);
    if (nfValor !== null && (!Number.isFinite(nfValor) || nfValor < 0)) return apiError("nf_valor inválido", 400);
    let parcelas: Array<{ vencimento: string; valor: number }> | undefined;
    if (Array.isArray(b.parcelas) && b.parcelas.length) {
      parcelas = [];
      for (const raw of b.parcelas as Array<Record<string, unknown>>) {
        const v = iso(raw?.vencimento);
        const valor = Number(raw?.valor);
        if (!v || !Number.isFinite(valor) || valor <= 0) return apiError("Parcela inválida: {vencimento: AAAA-MM-DD, valor > 0}.", 400);
        parcelas.push({ vencimento: v, valor });
      }
    }
    try {
      const res = await registerPurchaseOrderInvoice(admin, tenant, pc.id, {
        nf_numero: nfNumero,
        nf_data: nfData,
        nf_valor: nfValor,
        parcelas,
      });
      const { data: contas } = await db
        .from("accounts_payable")
        .select("id, description, original_amount, current_amount, due_date, status, is_forecast, source_kind")
        .eq("tenant_id", tenant)
        .eq("purchase_order_id", pc.id);
      return apiOk({ pc: numero, nf_status: "lancada", resultado: res, contas: contas ?? [] });
    } catch (e) {
      return apiError(e instanceof Error ? e.message : "Erro ao lançar NF", 500);
    }
  }

  if (acao === "confirmar") {
    if (pc.status !== "sent") return apiError(`PC ${numero} está "${pc.status}": só PC enviado pode ser confirmado.`, 409);
    const d = b.previsao ? iso(b.previsao) : null;
    if (b.previsao && !d) return apiError("previsao inválida (AAAA-MM-DD).", 400);
    const { error: e } = await db
      .from("purchase_orders")
      .update(d ? { status: "confirmed", expected_delivery: d } : { status: "confirmed" })
      .eq("id", pc.id)
      .eq("tenant_id", tenant);
    if (e) return apiError("Erro ao confirmar o PC", 500, e.message);
    return apiOk({ pc: numero, status: "confirmed", previsao: d ?? pc.expected_delivery });
  }

  if (acao === "previsao") {
    const d = iso(b.previsao);
    if (!d) return apiError("previsao inválida (AAAA-MM-DD).", 400);
    if (pc.status === "received") return apiError(`PC ${numero} já foi recebido.`, 409);
    const { error: e } = await db
      .from("purchase_orders")
      .update({ expected_delivery: d })
      .eq("id", pc.id)
      .eq("tenant_id", tenant);
    if (e) return apiError("Erro ao gravar a previsão", 500, e.message);
    return apiOk({ pc: numero, previsao_anterior: pc.expected_delivery, previsao: d });
  }

  if (acao === "receber") {
    if (pc.status === "received") return apiError(`PC ${numero} já foi recebido.`, 409);
    if (pc.status === "draft") return apiError(`PC ${numero} ainda é rascunho: envie/aprove o PC antes de receber.`, 400);
    const aguardandoNf = b.aguardando_nf === true;
    const nfData = b.nf_data ? iso(b.nf_data) : null;
    if (b.nf_data && !nfData) return apiError("nf_data inválida (AAAA-MM-DD).", 400);
    const nfNumero = b.nf_numero ? String(b.nf_numero).slice(0, 40) : null;
    if (aguardandoNf && (nfData || nfNumero)) return apiError("Informe aguardando_nf OU os dados da NF, não os dois.", 400);
    if (!aguardandoNf && !(nfData && nfNumero)) return apiError("Informe aguardando_nf:true ou nf_numero + nf_data.", 400);
    let nfValor: number | null = null;
    if (b.nf_valor !== undefined && b.nf_valor !== null && b.nf_valor !== "") {
      nfValor = Number(b.nf_valor);
      if (!Number.isFinite(nfValor) || nfValor < 0) return apiError("nf_valor inválido", 400);
    }
    let chegada: string | null = null;
    if (b.data_chegada) {
      chegada = iso(b.data_chegada);
      if (!chegada || chegada > hoje || chegada < String(pc.order_date ?? "")) {
        return apiError("data_chegada inválida (AAAA-MM-DD, entre o pedido e hoje).", 400);
      }
    }
    try {
      const { receive, payablesBaseDate, payablesConfirmed } = await finalizePurchaseOrderReceive(admin, tenant, pc.id, {
        awaitingInvoice: aguardandoNf,
        materialArrivalDate: chegada ?? undefined,
        invoiceIssueDate: nfData ?? undefined,
        invoiceNumber: nfNumero,
        invoiceAmount: nfValor,
      });
      return apiOk({
        pc: numero,
        recebido: true,
        data_chegada: chegada,
        nf_status: aguardandoNf ? "aguardando" : "lancada",
        receive,
        payables: { baseDate: payablesBaseDate, confirmed: payablesConfirmed, forecast: aguardandoNf },
      });
    } catch (err) {
      return apiError(err instanceof Error ? err.message : "Erro ao processar recebimento.", 500);
    }
  }

  return apiError('acao inválida: use receber, previsao, confirmar ou nf.', 400);
}

export const GET = comLogDoRobo("compras", "comprador", getHandler);
export const POST = comLogDoRobo("compras", "comprador", postHandler);
