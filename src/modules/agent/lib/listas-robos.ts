import type { UntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { lerFeriados } from "@/modules/agent/lib/feriados";

/**
 * Listas que os robôs ENTREGAM ao Helder (07/12/2026, decisão do Helder):
 *  - Comprador (dia útil 7h30): UMA lista numerada com TODAS as requisições abertas → "pode ir 1, 3…".
 *  - PCP: PV que passou pelo MRP e ainda não teve lista enviada → evento imediato (compras + produção).
 *  - Robô que roda "sucesso" sem entregar quando havia itens com ele = falha (/saude e resumo das 8h).
 */

export type ReqAberta = {
  n: number;
  id: string;
  codigo: string | null;
  item: string;
  qtd: number;
  unidade: string;
  pv: string | null;
  cliente: string | null;
  precisa_em: string | null;
  fornecedor_id: string | null;
  fornecedor: string | null;
  criada_em: string;
};

const dm = (iso: string | null | undefined) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : "sem data");
const num = (q: number) => (Number.isInteger(q) ? String(q) : String(Number(q.toFixed(3))).replace(".", ","));

type SoInfo = { pv: string; cliente: string | null; entrega: string | null };

/** sales_order_item / OP → PV (número e cliente). */
async function mapaPv(db: UntypedAdmin, tenant: string, soItemIds: string[], opIds: string[]) {
  const porItem = new Map<string, SoInfo>();
  const porOp = new Map<string, SoInfo>();
  if (!soItemIds.length && !opIds.length) return { porItem, porOp };
  const filtros: string[] = [];
  if (soItemIds.length) filtros.push(`id.in.(${soItemIds.join(",")})`);
  if (opIds.length) filtros.push(`production_order_id.in.(${opIds.join(",")})`);
  const { data } = await db
    .from("sales_order_items")
    .select("id, production_order_id, sales_order:sales_orders(order_number, client_name, expected_delivery)")
    .eq("tenant_id", tenant)
    .or(filtros.join(","));
  type L = {
    id: string;
    production_order_id: string | null;
    sales_order: { order_number: string; client_name: string | null; expected_delivery: string | null } | null;
  };
  for (const l of (data ?? []) as unknown as L[]) {
    if (!l.sales_order) continue;
    const info = { pv: l.sales_order.order_number, cliente: l.sales_order.client_name, entrega: l.sales_order.expected_delivery };
    porItem.set(l.id, info);
    if (l.production_order_id) porOp.set(l.production_order_id, info);
  }
  return { porItem, porOp };
}

async function nomesFornecedores(db: UntypedAdmin, ids: string[]) {
  const m = new Map<string, string>();
  const u = [...new Set(ids.filter(Boolean))];
  if (!u.length) return m;
  const { data } = await db.from("suppliers").select("*").in("id", u);
  for (const s of (data ?? []) as Array<Record<string, unknown>>)
    m.set(String(s.id), String(s.trade_name || s.name || s.company_name || "fornecedor").slice(0, 40));
  return m;
}

/** Todas as requisições abertas (mesmo filtro do relógio), numeradas por data de necessidade. */
export async function requisicoesAbertas(db: UntypedAdmin, tenant: string): Promise<ReqAberta[]> {
  const { data, error } = await db
    .from("purchase_order_items")
    .select(
      "id, description, quantity, unit, need_date, created_at, suggested_supplier_id, sales_order_item_id, production_order_id, product:products(technical_code, preferred_supplier_id)"
    )
    .eq("tenant_id", tenant)
    .eq("is_suggestion", false)
    .eq("status", "draft")
    .is("purchase_order_id", null);
  if (error) throw new Error(error.message);
  type R = {
    id: string;
    description: string | null;
    quantity: number;
    unit: string | null;
    need_date: string | null;
    created_at: string;
    suggested_supplier_id: string | null;
    sales_order_item_id: string | null;
    production_order_id: string | null;
    product: { technical_code: string | null; preferred_supplier_id: string | null } | null;
  };
  const rows = (data ?? []) as unknown as R[];
  const { porItem, porOp } = await mapaPv(
    db,
    tenant,
    [...new Set(rows.map((r) => r.sales_order_item_id).filter((x): x is string => !!x))],
    [...new Set(rows.map((r) => r.production_order_id).filter((x): x is string => !!x))]
  );
  const fornId = (r: R) => r.suggested_supplier_id ?? r.product?.preferred_supplier_id ?? null;
  const forn = await nomesFornecedores(db, rows.map((r) => fornId(r) ?? ""));
  rows.sort(
    (a, b) =>
      (a.need_date ?? "9999").localeCompare(b.need_date ?? "9999") || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)
  );
  return rows.map((r, k) => {
    const so = (r.sales_order_item_id && porItem.get(r.sales_order_item_id)) || (r.production_order_id && porOp.get(r.production_order_id)) || null;
    const fid = fornId(r);
    return {
      n: k + 1,
      id: r.id,
      codigo: r.product?.technical_code ?? null,
      item: `${r.product?.technical_code ?? ""} ${r.description ?? ""}`.trim().slice(0, 90),
      qtd: Number(r.quantity ?? 0),
      unidade: r.unit ?? "UN",
      pv: so?.pv ?? null,
      cliente: so?.cliente ?? null,
      precisa_em: r.need_date,
      fornecedor_id: fid,
      fornecedor: fid ? forn.get(fid) ?? null : null,
      criada_em: r.created_at.slice(0, 10),
    };
  });
}

export function textoListaComprador(itens: ReqAberta[], hoje: string): string {
  const L = [`COMPRADOR ${dm(hoje)} — ${itens.length} requisição(ões) aberta(s). Responda "pode ir 1, 3…" (ou "todos").`];
  for (const i of itens)
    L.push(
      `${i.n}. ${i.item} · ${num(i.qtd)} ${i.unidade} · ${i.pv ?? "sem PV"} · precisa ${dm(i.precisa_em)} · ${i.fornecedor ?? "sem fornecedor sugerido"}`
    );
  return L.join("\n");
}

export const dedupeComprador = (hoje: string) => `comprador:lista:${hoje}`;
export const dedupeListaPv = (pv: string) => `pcp:lista:${pv}`;

export type ListaPv = {
  pv: string;
  cliente: string | null;
  entrega: string | null;
  status: string;
  compras: Array<{ item: string; qtd: number; unidade: string; precisa_em: string | null; situacao: string; fornecedor: string | null }>;
  producao: Array<{ op: string; descricao: string | null; status: string; prazo: string | null }>;
  dedupe_key: string;
  texto: string;
};

/** PVs (confirmado / em produção) que já passaram pelo MRP e ainda não tiveram lista enviada (nenhum evento pcp:lista:<PV>). */
export async function listasPvPendentes(db: UntypedAdmin, tenant: string): Promise<ListaPv[]> {
  const { data: pvs, error } = await db
    .from("sales_orders")
    .select("id, order_number, client_name, expected_delivery, status")
    .eq("tenant_id", tenant)
    .eq("mrp_processed", true)
    .in("status", ["confirmed", "in_production"])
    .order("order_number", { ascending: false });
  if (error) throw new Error(error.message);
  const lista = (pvs ?? []) as Array<{ id: string; order_number: string; client_name: string | null; expected_delivery: string | null; status: string }>;
  if (!lista.length) return [];

  const { data: ev } = await db
    .from("eventos_hd")
    .select("dedupe_key")
    .eq("tenant_id", tenant)
    .in("dedupe_key", lista.map((p) => dedupeListaPv(p.order_number)));
  const enviados = new Set(((ev ?? []) as Array<{ dedupe_key: string }>).map((e) => e.dedupe_key));
  const pend = lista.filter((p) => !enviados.has(dedupeListaPv(p.order_number)));
  if (!pend.length) return [];

  const { data: itens } = await db
    .from("sales_order_items")
    .select("id, sales_order_id, production_order_id")
    .eq("tenant_id", tenant)
    .in("sales_order_id", pend.map((p) => p.id));
  const linhas = (itens ?? []) as Array<{ id: string; sales_order_id: string; production_order_id: string | null }>;
  const idsItem = linhas.map((l) => l.id);
  const idsOp = [...new Set(linhas.map((l) => l.production_order_id).filter((x): x is string => !!x))];

  type Pi = {
    id: string;
    description: string | null;
    quantity: number;
    unit: string | null;
    need_date: string | null;
    status: string;
    sales_order_item_id: string | null;
    production_order_id: string | null;
    suggested_supplier_id: string | null;
    purchase_order: { po_number: string | null; status: string | null; supplier_id: string | null } | null;
    product: { technical_code: string | null; preferred_supplier_id: string | null } | null;
  };
  let pis: Pi[] = [];
  if (idsItem.length) {
    const filtros = [`sales_order_item_id.in.(${idsItem.join(",")})`];
    if (idsOp.length) filtros.push(`production_order_id.in.(${idsOp.join(",")})`);
    const { data } = await db
      .from("purchase_order_items")
      .select(
        "id, description, quantity, unit, need_date, status, sales_order_item_id, production_order_id, suggested_supplier_id, purchase_order:purchase_orders(po_number, status, supplier_id), product:products(technical_code, preferred_supplier_id)"
      )
      .eq("tenant_id", tenant)
      .eq("is_suggestion", false)
      .or(filtros.join(","));
    pis = (data ?? []) as unknown as Pi[];
  }
  type Op = { id: string; order_number: string; description: string | null; status: string; production_deadline: string | null };
  let ops: Op[] = [];
  if (idsOp.length) {
    const { data } = await db
      .from("production_orders")
      .select("id, order_number, description, status, production_deadline")
      .eq("tenant_id", tenant)
      .in("id", idsOp);
    ops = (data ?? []) as Op[];
  }
  const forn = await nomesFornecedores(
    db,
    pis.map((p) => p.purchase_order?.supplier_id ?? p.suggested_supplier_id ?? p.product?.preferred_supplier_id ?? "")
  );

  return pend.map((p) => {
    const meusItens = new Set(linhas.filter((l) => l.sales_order_id === p.id).map((l) => l.id));
    const minhasOps = new Set(linhas.filter((l) => l.sales_order_id === p.id && l.production_order_id).map((l) => l.production_order_id!));
    const compras = pis
      .filter(
        (i) =>
          i.status !== "cancelled" &&
          i.status !== "dismissed" &&
          ((i.sales_order_item_id && meusItens.has(i.sales_order_item_id)) || (i.production_order_id && minhasOps.has(i.production_order_id)))
      )
      .map((i) => {
        const fid = i.purchase_order?.supplier_id ?? i.suggested_supplier_id ?? i.product?.preferred_supplier_id ?? "";
        return {
          item: `${i.product?.technical_code ?? ""} ${i.description ?? ""}`.trim().slice(0, 90),
          qtd: Number(i.quantity ?? 0),
          unidade: i.unit ?? "UN",
          precisa_em: i.need_date,
          situacao: i.purchase_order?.po_number ? `PC ${i.purchase_order.po_number} (${i.purchase_order.status ?? "?"})` : "requisição aberta",
          fornecedor: forn.get(fid) ?? null,
        };
      });
    const producao = ops
      .filter((o) => minhasOps.has(o.id))
      .map((o) => ({ op: o.order_number, descricao: o.description, status: o.status, prazo: o.production_deadline }));
    const L = [`PCP — lista do ${p.order_number} ${p.client_name ?? ""} (entrega ${dm(p.expected_delivery)})`];
    L.push(`COMPRAS (${compras.length}):`);
    if (!compras.length) L.push("  nada a comprar pelo MRP (tudo em estoque ou item sem ficha técnica — conferir)");
    compras.forEach((c, k) =>
      L.push(`  ${k + 1}. ${c.item} · ${num(c.qtd)} ${c.unidade} · precisa ${dm(c.precisa_em)} · ${c.situacao} · ${c.fornecedor ?? "sem fornecedor"}`)
    );
    L.push(`PRODUÇÃO (${producao.length} OP):`);
    if (!producao.length) L.push("  nenhuma OP gerada");
    for (const o of producao) L.push(`  ${o.op} · ${(o.descricao ?? "").slice(0, 80)} · ${o.status}${o.prazo ? ` · prazo ${dm(o.prazo)}` : ""}`);
    return {
      pv: p.order_number,
      cliente: p.client_name,
      entrega: p.expected_delivery,
      status: p.status,
      compras,
      producao,
      dedupe_key: dedupeListaPv(p.order_number),
      texto: L.join("\n"),
    };
  });
}

export type FalhaEntrega = { robo: string; motivo: string };

function agoraSp(agora: Date) {
  const s = agora.toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" }); // "AAAA-MM-DD HH:MM:SS"
  return { data: s.slice(0, 10), minutos: Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16)) };
}

/**
 * Robô que terminou "sucesso" sem entregar, havendo itens com ele = falha.
 * Comprador: há requisição aberta, é dia útil depois das 7h45 e não existe o evento da lista de hoje.
 * PCP: há PV com MRP rodado sem lista enviada depois das 7h45 de um dia útil.
 */
export async function falhasDeEntrega(db: UntypedAdmin, tenant: string, agora = new Date()): Promise<FalhaEntrega[]> {
  const { data: hoje, minutos } = agoraSp(agora);
  const dow = new Date(`${hoje}T12:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6 || minutos < 7 * 60 + 45) return [];
  const feriados = await lerFeriados(db).catch(() => new Set<string>());
  if (feriados.has(hoje)) return [];
  const out: FalhaEntrega[] = [];

  const { count } = await db
    .from("purchase_order_items")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", tenant)
    .eq("is_suggestion", false)
    .eq("status", "draft")
    .is("purchase_order_id", null);
  if ((count ?? 0) > 0) {
    const { data: ev } = await db.from("eventos_hd").select("id").eq("tenant_id", tenant).eq("dedupe_key", dedupeComprador(hoje)).limit(1);
    if (!(ev ?? []).length)
      out.push({ robo: "comprador", motivo: `${count} requisição(ões) aberta(s) e a lista de hoje (7h30) não foi entregue` });
  }

  const pend = await listasPvPendentes(db, tenant).catch(() => []);
  if (pend.length)
    out.push({ robo: "pcp", motivo: `${pend.length} PV com MRP rodado sem lista enviada: ${pend.map((p) => p.pv).join(", ")}` });
  return out;
}

export function textoFalhas(f: FalhaEntrega[]): string {
  if (!f.length) return "";
  return ["⚠ ROBÔ RODOU SEM ENTREGAR (falha)", ...f.map((x) => `  ${x.robo}: ${x.motivo}`)].join("\n");
}
