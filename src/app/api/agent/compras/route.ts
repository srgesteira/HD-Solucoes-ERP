import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { getCurrentTenantId, isCurrentUserTenantAdmin } from "@/modules/core/lib/tenant";
import { comLogDoRobo } from "@/modules/agent/lib/governance";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * Histórico de compras por item — SOMENTE LEITURA (13/12/2026, pedido do Helder para o Comprador).
 * Autorização: Bearer AGENT_API_KEY, ou sessão de administrador. Não há POST/PATCH/DELETE nesta rota.
 *
 * GET ?item=MP-B00-015        → código do produto (contém) ou texto na descrição/nome do item
 *     [&limite=50]            → máximo de linhas (1–200, padrão 50)
 *     [&sugestoes=1]          → inclui PCs/itens de sugestão (padrão: só pedidos reais)
 * Resposta: linhas de PC (mais recentes primeiro) com fornecedor (nome, razão social, contato, e-mail,
 * telefone, CNPJ), nº do PC, data, status, quantidade, unidade, preço unitário, total e quantidade recebida.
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

export const GET = comLogDoRobo("compras", "comprador", getHandler);
