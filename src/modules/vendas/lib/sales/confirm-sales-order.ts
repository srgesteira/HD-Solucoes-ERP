import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { todayIsoSaoPaulo } from "@/shared/utils/date";
import {
  salesOrderRowToReceivablesInput,
  syncReceivablesForSalesOrder,
} from "@/modules/vendas/lib/sales/sales-receivables";
import {
  computeExpectedDeliveryFromConfirmation,
  resolveSalesOrderDeliveryLeadBusinessDays,
} from "@/modules/vendas/lib/sales/sales-order-delivery-schedule";
import { reserveFinishedGoodsForSalesOrder } from "@/modules/almoxarifado/lib/inventory-reservations";
import { processMrpForSalesOrder } from "@/modules/pcp/lib/mrp-service";

type Admin = SupabaseClient<Database>;

/**
 * Regra da Norma (Helder, 04/12/2026): PV efetivado = "confirmado" automaticamente, salvo se o Helder
 * disser o contrário; ao confirmar, o MRP roda sozinho (ação "production": OPs + requisições de compra,
 * sem PC por rastreio). Este módulo é a fonte única dos efeitos da confirmação — a tela (PUT do pedido),
 * a aprovação do orçamento, a criação manual e a rota dos robôs chamam daqui.
 */

const SELECT =
  "id, order_number, status, quote_id, order_date, expected_delivery, actual_delivery, total, freight_cost, client_name, client_document, payment_installments, payment_days_to_first_due, payment_days_between_installments, mrp_processed";

type Row = {
  id: string;
  order_number: string;
  status: string;
  quote_id: string | null;
  order_date: string | null;
  expected_delivery: string | null;
  actual_delivery: string | null;
  total: number | null;
  freight_cost: number | null;
  client_name: string | null;
  client_document: string | null;
  payment_installments: number | null;
  payment_days_to_first_due: number | null;
  payment_days_between_installments: number | null;
  mrp_processed: boolean | null;
};

async function lerPedido(admin: Admin, tenantId: string, id: string): Promise<Row | null> {
  const { data, error } = await asUntypedAdmin(admin)
    .from("sales_orders")
    .select(SELECT)
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as Row | null) ?? null;
}

/**
 * Efeitos da passagem para "confirmado" (o status já deve estar gravado):
 * recalcula a entrega (data da confirmação + prazo do orçamento) — salvo `manterEntrega` —,
 * sincroniza as contas a receber e empenha o acabado em estoque.
 * Devolve a entrega final. Falhas viram aviso (não desfazem a confirmação), como na tela.
 */
export async function aplicarEfeitosDaConfirmacao(
  admin: Admin,
  tenantId: string,
  id: string,
  userId: string,
  opts: { manterEntrega?: boolean } = {}
): Promise<{ expected_delivery: string | null; avisos: string[] }> {
  const avisos: string[] = [];
  const row = await lerPedido(admin, tenantId, id);
  if (!row) throw new Error("Pedido não encontrado.");
  let entrega = row.expected_delivery ? row.expected_delivery.slice(0, 10) : null;
  try {
    if (!opts.manterEntrega) {
      const leadDays = await resolveSalesOrderDeliveryLeadBusinessDays(admin, tenantId, {
        quote_id: row.quote_id,
        order_date: String(row.order_date ?? ""),
        expected_delivery: row.expected_delivery,
      });
      const nova = computeExpectedDeliveryFromConfirmation(todayIsoSaoPaulo(), leadDays);
      if (nova !== entrega) {
        const { error } = await admin
          .from("sales_orders")
          .update({ expected_delivery: nova })
          .eq("id", id)
          .eq("tenant_id", tenantId);
        if (error) throw new Error(error.message);
        entrega = nova;
      }
    }
    await syncReceivablesForSalesOrder(
      admin,
      tenantId,
      salesOrderRowToReceivablesInput({
        id: row.id,
        order_number: row.order_number,
        order_date: String(row.order_date ?? ""),
        expected_delivery: entrega,
        actual_delivery: row.actual_delivery,
        total: Number(row.total ?? 0),
        freight_cost: Number(row.freight_cost ?? 0),
        client_name: String(row.client_name ?? ""),
        client_document: row.client_document,
        payment_installments: row.payment_installments,
        payment_days_to_first_due: row.payment_days_to_first_due,
        payment_days_between_installments: row.payment_days_between_installments,
      })
    );
  } catch (e) {
    avisos.push("Falha ao recalcular entrega/previsão: " + (e instanceof Error ? e.message : String(e)));
  }
  try {
    await reserveFinishedGoodsForSalesOrder(admin, tenantId, id, userId);
  } catch (e) {
    avisos.push("Falha ao empenhar acabado: " + (e instanceof Error ? e.message : String(e)));
  }
  return { expected_delivery: entrega, avisos };
}

export type ResultadoMrp = {
  rodou: boolean;
  motivo?: string;
  linhas?: number;
  ops?: string[];
  requisicoes?: number;
  erro?: string;
};

/** MRP automático na confirmação (ação "production"). Se falhar, abre evento para o Comprador. */
export async function rodarMrpDaConfirmacao(admin: Admin, tenantId: string, id: string, userId: string): Promise<ResultadoMrp> {
  const row = await lerPedido(admin, tenantId, id);
  if (!row) return { rodou: false, motivo: "Pedido não encontrado." };
  if (row.mrp_processed) return { rodou: false, motivo: "MRP já rodado neste pedido." };
  try {
    // createTracePurchaseOrders = cria as REQUISIÇÕES rastreadas ao PV (não emite PC). O Helder quer OPs + requisições.
    const r = await processMrpForSalesOrder(admin, tenantId, userId, id, true, { createTracePurchaseOrders: true });
    const ops = [...new Set(r.lines.map((l) => l.production_order_id).filter((x): x is string => typeof x === "string" && !!x))];
    const reqs = new Set<string>();
    for (const l of r.lines) for (const p of l.purchase_orders) reqs.add(p.id);
    return { rodou: true, linhas: r.lines.length, ops, requisicoes: reqs.size };
  } catch (e) {
    const erro = e instanceof Error ? e.message : String(e);
    await asUntypedAdmin(admin)
      .from("eventos_hd")
      .insert({
        tenant_id: tenantId,
        robo: "comprador",
        tipo: "mrp_falhou",
        severidade: "critico",
        pv: row.order_number,
        resumo: `MRP automático falhou ao confirmar ${row.order_number}: ${erro.slice(0, 300)}`,
        dedupe_key: `mrp:falhou:${row.order_number}`,
        acao_necessaria: "Rodar o MRP do PV (POST /api/agent/comprador {acao:'planejar'}) ou avisar o Helder.",
        origem: "confirm-sales-order",
      })
      .then(
        () => undefined,
        () => undefined
      );
    return { rodou: false, erro };
  }
}

/**
 * Confirma um PV que está "pending" (efetivado): grava o status, aplica os efeitos e roda o MRP.
 * Usado na criação (orçamento aprovado / PV manual) e pela rota dos robôs.
 */
export async function confirmarPedidoEfetivado(
  admin: Admin,
  tenantId: string,
  id: string,
  userId: string,
  opts: { manterEntrega?: boolean; mrp?: boolean } = {}
): Promise<{ confirmado: boolean; motivo?: string; expected_delivery?: string | null; avisos: string[]; mrp?: ResultadoMrp }> {
  const row = await lerPedido(admin, tenantId, id);
  if (!row) return { confirmado: false, motivo: "Pedido não encontrado.", avisos: [] };
  if (row.status !== "pending") {
    return { confirmado: false, motivo: `Pedido está "${row.status}" (só confirma o que está pendente).`, avisos: [] };
  }
  const { error } = await admin
    .from("sales_orders")
    .update({ status: "confirmed" })
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .eq("status", "pending");
  if (error) throw new Error(error.message);
  const ef = await aplicarEfeitosDaConfirmacao(admin, tenantId, id, userId, { manterEntrega: opts.manterEntrega });
  const mrp = opts.mrp === false ? undefined : await rodarMrpDaConfirmacao(admin, tenantId, id, userId);
  return { confirmado: true, expected_delivery: ef.expected_delivery, avisos: ef.avisos, mrp };
}
