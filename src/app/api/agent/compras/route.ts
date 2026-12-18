import { registerPurchaseOrderInvoice } from "@/modules/compras/lib/purchasing/purchase-payables";
import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { getCurrentTenantId, isCurrentUserTenantAdmin } from "@/modules/core/lib/tenant";
import { comLogDoRobo } from "@/modules/agent/lib/governance";
import { finalizePurchaseOrderReceive } from "@/modules/compras/lib/purchasing/purchase-order-receive-finalize";
import {
  createPurchaseOrder,
  purchaseOrderLinesFromPayload,
} from "@/modules/compras/lib/purchasing/purchase-order-create";
import {
  ensurePayablesForPurchaseOrder,
  purchaseOrderRowToPayablesInput,
} from "@/modules/compras/lib/purchasing/purchase-payables";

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
 *   {"acao":"criar_estoque", ...} (18/12/2026) → PC de ESTOQUE sem requisição/PV (compra de balcão), mesma regra
 *       de criação da tela (createPurchaseOrder). Só registra no ERP: não envia nada ao fornecedor.
 *       Campos: fornecedor_id | fornecedor (nome, razão social ou CNPJ), itens:[{codigo, quantidade, preco_unitario,
 *       unidade?, descricao?, ipi_valor?}], data?, previsao?, parcelas?(1), dias_primeiro_vencimento?(30),
 *       dias_entre_parcelas?(0), forma_pagamento?, frete?, observacao?, etapa?("compra"),
 *       status?("confirmado" | "rascunho"; confirmado já gera a conta a pagar em previsão).
 *   {"acao":"renomear_produto","codigo":"MP-…","nome":"…"} (18/12/2026) → troca o nome do produto/insumo.
 *   receber (18/12/2026): a cascata de custo nas composições roda depois da resposta; reenviar o recebimento
 *       de um PC que caiu no meio (estoque já lançado, PC ainda confirmado) completa status/NF/conta sem
 *       duplicar estoque (entrada por delta).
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
  const iso = (v: unknown) => {
    const d = String(v ?? "").slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
  };
  const hoje = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });

  if (acao === "criar_estoque") return criarPcEstoque(admin, db, tenant, b, iso, hoje);
  if (acao === "renomear_produto") return renomearProduto(db, tenant, b);

  const numero = String(b.pc ?? "").trim();
  if (!numero) return apiError("Informe pc (ex.: 60/2026).", 400);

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
      const { receive, payablesBaseDate, payablesConfirmed, costPropagation } = await finalizePurchaseOrderReceive(admin, tenant, pc.id, {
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
        custo_composicoes: costPropagation === "after_response" ? "recalculando em segundo plano" : costPropagation,
      });
    } catch (err) {
      return apiError(err instanceof Error ? err.message : "Erro ao processar recebimento.", 500);
    }
  }

  return apiError("acao inválida: use receber, previsao, confirmar, nf, criar_estoque ou renomear_produto.", 400);
}

type Db = ReturnType<typeof asUntypedAdmin>;
const num = (v: unknown, padrao: number) => (v === undefined || v === null || v === "" ? padrao : Number(v));

/** Produto por código (code) ou código técnico, exato. */
async function acharProdutos(db: Db, tenant: string, codigos: string[]) {
  const out = new Map<string, { id: string; code: string | null; technical_code: string | null; name: string; unit: string | null; is_active: boolean }>();
  if (!codigos.length) return out;
  const lista = [...new Set(codigos.flatMap((c) => [c, c.toUpperCase()]))].map((c) => `"${c.replace(/"/g, "")}"`).join(",");
  const { data, error } = await db
    .from("products")
    .select("id, code, technical_code, name, unit, is_active")
    .eq("tenant_id", tenant)
    .or(`code.in.(${lista}),technical_code.in.(${lista})`)
    .limit(500);
  if (error) throw new Error(error.message);
  type P = { id: string; code: string | null; technical_code: string | null; name: string; unit: string | null; is_active: boolean };
  for (const p of (data ?? []) as P[]) {
    if (p.code) out.set(p.code.toUpperCase(), p);
    if (p.technical_code && !out.has(p.technical_code.toUpperCase())) out.set(p.technical_code.toUpperCase(), p);
  }
  return out;
}

async function criarPcEstoque(
  admin: Admin,
  db: Db,
  tenant: string,
  b: Record<string, unknown>,
  iso: (v: unknown) => string | null,
  hoje: string
): Promise<NextResponse> {
  // Fornecedor: id, ou nome/razão social/CNPJ (precisa achar exatamente um ativo; não cadastra).
  let fornecedorId = typeof b.fornecedor_id === "string" && b.fornecedor_id.trim() ? b.fornecedor_id.trim() : null;
  let fornecedorNome = "";
  if (fornecedorId) {
    const { data: f } = await db.from("suppliers").select("id, name").eq("id", fornecedorId).eq("tenant_id", tenant).maybeSingle();
    if (!f) return apiError("fornecedor_id não encontrado.", 404);
    fornecedorNome = String((f as { name: string }).name);
  } else {
    const termo = String(b.fornecedor ?? "").replace(/[%*,()\\]/g, " ").replace(/\s+/g, " ").trim();
    if (termo.length < 3) return apiError("Informe fornecedor_id ou fornecedor (nome, razão social ou CNPJ).", 400);
    const digitos = termo.replace(/\D/g, "");
    const filtro =
      digitos.length >= 11
        ? `document.ilike.%${digitos}%,document.ilike.%${termo}%`
        : `name.ilike.%${termo}%,legal_name.ilike.%${termo}%`;
    const { data: fs, error } = await db
      .from("suppliers")
      .select("id, name, legal_name, document")
      .eq("tenant_id", tenant)
      .eq("is_active", true)
      .or(filtro)
      .limit(10);
    if (error) return apiError("Erro ao buscar fornecedor", 500, error.message);
    const achados = (fs ?? []) as Array<{ id: string; name: string; legal_name: string | null; document: string | null }>;
    const exato = achados.filter((f) => f.name.toLowerCase() === termo.toLowerCase());
    const escolhido = exato.length === 1 ? exato[0] : achados.length === 1 ? achados[0] : null;
    if (!escolhido) {
      return apiError(
        achados.length ? `Mais de um fornecedor com "${termo}": informe fornecedor_id.` : `Fornecedor "${termo}" não encontrado (cadastre antes).`,
        achados.length ? 409 : 404,
        achados.map((f) => ({ id: f.id, nome: f.name, razao_social: f.legal_name, cnpj: f.document }))
      );
    }
    fornecedorId = escolhido.id;
    fornecedorNome = escolhido.name;
  }

  // Itens por código do produto.
  const brutos = Array.isArray(b.itens) ? (b.itens as Array<Record<string, unknown>>) : [];
  if (!brutos.length) return apiError("Informe itens: [{codigo, quantidade, preco_unitario}].", 400);
  const codigos = brutos.map((i) => String(i?.codigo ?? "").trim().toUpperCase());
  if (codigos.some((c) => !c)) return apiError("Todo item precisa de codigo.", 400);
  const prods = await acharProdutos(db, tenant, [...new Set(brutos.map((i) => String(i?.codigo ?? "").trim()))]);
  const faltam = codigos.filter((c) => !prods.has(c));
  if (faltam.length) return apiError(`Produto não encontrado: ${[...new Set(faltam)].join(", ")}.`, 404);
  const payload = brutos.map((i, k) => {
    const p = prods.get(codigos[k])!;
    return {
      product_id: p.id,
      description: typeof i.descricao === "string" && i.descricao.trim() ? i.descricao.trim() : p.name,
      quantity: Number(i.quantidade),
      unit: typeof i.unidade === "string" && i.unidade.trim() ? i.unidade.trim() : p.unit || "UN",
      unit_price: Number(i.preco_unitario),
      ipi_value: i.ipi_valor === undefined || i.ipi_valor === null ? undefined : Number(i.ipi_valor),
    };
  });
  const bad = payload.findIndex((l) => !(l.quantity > 0) || !Number.isFinite(l.unit_price) || l.unit_price < 0);
  if (bad >= 0) return apiError(`Item ${codigos[bad]}: quantidade > 0 e preco_unitario >= 0.`, 400);
  const linhas = purchaseOrderLinesFromPayload(payload);
  if (!linhas.ok) return apiError(linhas.message, linhas.status);

  // Cabeçalho.
  const data = b.data ? iso(b.data) : hoje;
  if (!data || data > hoje) return apiError("data inválida (AAAA-MM-DD, até hoje).", 400);
  const previsao = b.previsao ? iso(b.previsao) : null;
  if (b.previsao && !previsao) return apiError("previsao inválida (AAAA-MM-DD).", 400);
  const parcelas = num(b.parcelas, 1);
  const diasPrimeiro = num(b.dias_primeiro_vencimento, 30);
  const diasEntre = num(b.dias_entre_parcelas, 0);
  const frete = num(b.frete, 0);
  if (!Number.isInteger(parcelas) || parcelas < 1) return apiError("parcelas inválido (inteiro >= 1).", 400);
  if (!Number.isInteger(diasPrimeiro) || diasPrimeiro < 0) return apiError("dias_primeiro_vencimento inválido (inteiro >= 0).", 400);
  if (!Number.isInteger(diasEntre) || diasEntre < 0) return apiError("dias_entre_parcelas inválido (inteiro >= 0).", 400);
  if (!Number.isFinite(frete) || frete < 0) return apiError("frete inválido.", 400);
  const etapa = b.etapa ? String(b.etapa) : "compra";
  if (!["chapa", "chapa_com_solda", "pintura", "compra"].includes(etapa)) {
    return apiError("etapa inválida (chapa, chapa_com_solda, pintura, compra).", 400);
  }
  const statusPedido = String(b.status ?? "confirmado").toLowerCase();
  if (!["confirmado", "confirmed", "rascunho", "draft"].includes(statusPedido)) {
    return apiError('status inválido: "confirmado" (padrão) ou "rascunho".', 400);
  }
  const confirmar = statusPedido === "confirmado" || statusPedido === "confirmed";
  const forma = typeof b.forma_pagamento === "string" ? b.forma_pagamento.trim().slice(0, 120) : "";
  const obs = typeof b.observacao === "string" ? b.observacao.trim().slice(0, 1000) : "";
  const notas = [
    "Compra para estoque (sem requisição/PV), registrada pela HD Central.",
    forma ? `Pagamento: ${forma}.` : "",
    obs,
  ].filter(Boolean).join("\n");

  const criado = await createPurchaseOrder(admin, tenant, {
    supplier_id: fornecedorId,
    order_date: data,
    expected_delivery: previsao,
    etapa,
    notes: notas,
    requested_by: null,
    discount: 0,
    tax: 0,
    freight_cost: frete,
    insurance_cost: 0,
    other_costs: 0,
    total_tax_non_creditable: 0,
    payment_installments: parcelas,
    payment_days_to_first_due: diasPrimeiro,
    payment_days_between_installments: diasEntre,
    payment_installment_amounts: [],
    lines: linhas.lines,
  });
  if (!criado.ok) return apiError(criado.message, criado.status);

  let contas: unknown = null;
  if (confirmar) {
    const { data: po, error: upErr } = await admin
      .from("purchase_orders")
      .update({ status: "confirmed", approved_at: new Date().toISOString() })
      .eq("id", criado.id)
      .eq("tenant_id", tenant)
      .select(
        "id, po_number, order_date, expected_delivery, actual_delivery, supplier_id, subtotal, discount, tax, total_ipi, freight_cost, insurance_cost, other_costs, total_tax_non_creditable, payment_installments, payment_days_to_first_due, payment_days_between_installments, payment_installment_amounts"
      )
      .single();
    if (upErr || !po) {
      return apiError(`PC ${criado.po_number} criado em rascunho, mas não confirmado: ${upErr?.message ?? "sem retorno"}`, 500);
    }
    try {
      contas = await ensurePayablesForPurchaseOrder(admin, tenant, purchaseOrderRowToPayablesInput(po), {
        previousStatus: "draft",
        currentStatus: "confirmed",
      });
    } catch (e) {
      return apiError(
        `PC ${criado.po_number} criado e confirmado, mas a conta a pagar falhou: ${e instanceof Error ? e.message : String(e)}`,
        500
      );
    }
  }

  return apiOk(
    {
      criado: true,
      pc: criado.po_number,
      purchase_order_id: criado.id,
      status: confirmar ? "confirmed" : "draft",
      fornecedor: fornecedorNome,
      itens: payload.map((l, k) => ({ codigo: codigos[k], descricao: l.description, quantidade: l.quantity, unidade: l.unit, preco_unitario: l.unit_price })),
      subtotal: criado.subtotal,
      total: criado.total,
      contas_a_pagar: contas,
      proximo_passo: confirmar
        ? `Material chegou: {"acao":"receber","pc":"${criado.po_number}", nf_numero+nf_data | aguardando_nf:true}`
        : "PC em rascunho: confirme na tela antes de receber.",
    },
    201
  );
}

async function renomearProduto(db: Db, tenant: string, b: Record<string, unknown>): Promise<NextResponse> {
  const codigo = String(b.codigo ?? "").trim().toUpperCase();
  const nome = String(b.nome ?? "").replace(/\s+/g, " ").trim();
  if (!codigo) return apiError("Informe codigo.", 400);
  if (!nome || nome.length > 200) return apiError("Informe nome (1 a 200 caracteres).", 400);
  const prods = await acharProdutos(db, tenant, [String(b.codigo ?? "").trim()]);
  const p = prods.get(codigo);
  if (!p) return apiError(`Produto ${codigo} não encontrado.`, 404);
  if (p.name === nome) return apiOk({ codigo, nome, alterado: false });
  const { error } = await db.from("products").update({ name: nome }).eq("id", p.id).eq("tenant_id", tenant);
  if (error) return apiError("Erro ao renomear", 500, error.message);
  return apiOk({ codigo: p.code ?? p.technical_code, nome_anterior: p.name, nome, alterado: true });
}

export const GET = comLogDoRobo("compras", "comprador", getHandler);
export const POST = comLogDoRobo("compras", "comprador", postHandler);
