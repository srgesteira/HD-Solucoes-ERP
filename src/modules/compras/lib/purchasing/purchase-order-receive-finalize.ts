import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import {
  applyPurchaseOrderReceive,
  type ReceivePurchaseOrderResult,
} from "@/modules/compras/lib/purchasing/purchase-order-receive";
import {
  effectivatePurchaseOrderPayables,
  keepPurchaseOrderPayablesAsForecast,
} from "@/modules/compras/lib/purchasing/purchase-payables";
import { todayIsoSaoPaulo } from "@/shared/utils/date";
import {
  schedulePurchaseCostPropagation,
  type CostPropagationMode,
} from "@/modules/compras/lib/purchasing/purchase-cost-propagation";

type Admin = SupabaseClient<Database>;

export type FinalizePurchaseOrderReceiveOptions = {
  /**
   * Data da NF (quando há nota). Persistida como actual_delivery e usada
   * como data-base do vencimento. Sem NF → usa a data do recebimento físico.
   */
  invoiceIssueDate?: string;
  /** Alias aceite: mesma semântica que invoiceIssueDate (legado receive/NF). */
  actualDelivery?: string;
  /** Prazo real informado na conciliação da NF. */
  payment_days_to_first_due?: number;
  payment_days_between_installments?: number;
  payment_installments?: number;
  /**
   * Estágio 1 (07/12): material chegou SEM nota. Dá entrada no estoque, marca
   * nf_status = 'aguardando' e mantém as contas a pagar como PREVISÃO.
   */
  awaitingInvoice?: boolean;
  /** Data da chegada física (AAAA-MM-DD). Base da previsão quando aguardando NF. */
  materialArrivalDate?: string;
  /** Número/valor da NF, quando o recebimento já vem com nota. */
  invoiceNumber?: string | null;
  invoiceAmount?: number | null;
};

export type FinalizePurchaseOrderReceiveResult = {
  order: Database["public"]["Tables"]["purchase_orders"]["Row"] | null;
  receive: ReceivePurchaseOrderResult;
  payablesConfirmed: number;
  payablesBaseDate: string;
  /** Cascata de custo nas composições: roda depois da resposta (after_response). */
  costPropagation: CostPropagationMode;
};

function dayOnly(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const s = iso.trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/**
 * Handler único de recebimento de PC: estoque → grava data real → efectivar AP → (depois) cascata de custo.
 * Ordem importa: actual_delivery (NF ou recebimento) fica persistida ANTES
 * de effectivatePurchaseOrderPayables calcular o vencimento.
 *
 * Idempotente: o estoque entra por delta (quantidade − já recebida). Se um recebimento anterior
 * caiu no meio (ex.: 504 com estoque lançado e PC ainda 'confirmed'), reenviar completa
 * status/NF/conta a pagar sem duplicar estoque.
 */
export async function finalizePurchaseOrderReceive(
  admin: Admin,
  tenantId: string,
  orderId: string,
  options?: FinalizePurchaseOrderReceiveOptions
): Promise<FinalizePurchaseOrderReceiveResult> {
  const receive = await applyPurchaseOrderReceive(admin, tenantId, orderId, {
    deferCostPropagation: true,
  });
  // Agendada já (roda depois da resposta), mesmo que algo abaixo falhe: o custo já mudou no catálogo.
  const costPropagation = await schedulePurchaseCostPropagation(
    admin,
    tenantId,
    receive.costPropagationProductIds,
    `recebimento PC ${orderId}`
  );

  const invoiceIssueDate =
    dayOnly(options?.invoiceIssueDate) ?? dayOnly(options?.actualDelivery);
  const arrival = dayOnly(options?.materialArrivalDate);
  const awaiting = options?.awaitingInvoice === true && !invoiceIssueDate;
  const materialEntryDate = awaiting
    ? arrival ?? todayIsoSaoPaulo()
    : invoiceIssueDate ?? arrival ?? todayIsoSaoPaulo();

  const paymentPatch: Database["public"]["Tables"]["purchase_orders"]["Update"] =
    {
      status: "received",
      actual_delivery: materialEntryDate,
    };
  const nfPatch: Record<string, unknown> = awaiting
    ? { nf_status: "aguardando" }
    : invoiceIssueDate
      ? {
          nf_status: "lancada",
          nf_data: invoiceIssueDate,
          nf_numero: options?.invoiceNumber ?? null,
          nf_valor: options?.invoiceAmount ?? null,
          nf_lancada_em: new Date().toISOString(),
        }
      : {};
  if (arrival) nfPatch.data_chegada_fisica = arrival;
  Object.assign(paymentPatch as Record<string, unknown>, nfPatch);

  if (options?.payment_days_to_first_due !== undefined) {
    paymentPatch.payment_days_to_first_due = options.payment_days_to_first_due;
  }
  if (options?.payment_days_between_installments !== undefined) {
    paymentPatch.payment_days_between_installments =
      options.payment_days_between_installments;
  }
  if (options?.payment_installments !== undefined) {
    paymentPatch.payment_installments = options.payment_installments;
  }

  const { data, error } = await admin
    .from("purchase_orders")
    .update(paymentPatch)
    .eq("id", orderId)
    .eq("tenant_id", tenantId)
    .select()
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!data) throw new Error("Pedido não encontrado após recebimento.");

  if (awaiting) {
    await keepPurchaseOrderPayablesAsForecast(admin, tenantId, orderId);
    return {
      order: data,
      receive,
      payablesConfirmed: 0,
      payablesBaseDate: materialEntryDate,
      costPropagation,
    };
  }

  const effectivated = await effectivatePurchaseOrderPayables(
    admin,
    tenantId,
    orderId,
    {
      invoiceIssueDate: invoiceIssueDate,
      payment_days_to_first_due: options?.payment_days_to_first_due,
      payment_days_between_installments:
        options?.payment_days_between_installments,
      payment_installments: options?.payment_installments,
    }
  );

  return {
    order: data,
    receive,
    payablesConfirmed: effectivated.confirmed,
    payablesBaseDate: effectivated.baseDate,
    costPropagation,
  };
}
