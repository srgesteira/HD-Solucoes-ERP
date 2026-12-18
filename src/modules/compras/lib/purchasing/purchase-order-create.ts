import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import { supabaseErrorToHttp } from "@/modules/core/lib/http";
import { nextPurchaseOrderNumber } from "@/modules/compras/lib/purchasing/purchase-order-number";
import { computePurchaseOrderTotal } from "@/modules/compras/lib/purchasing/purchase-order-totals";
import {
  syncPurchaseOrderItems,
  type PurchaseOrderLineInput,
} from "@/modules/compras/lib/purchasing/purchase-order-edit";
import { purchaseOrderItemsPayloadSchema } from "@/shared/contracts/purchase-order.schema";
import { lineSubtotal, roundMoney } from "@/modules/compras/lib/purchasing/purchase-order-item-taxes";
import { assertLineTaxesUnchangedOutsideFaturamento } from "@/shared/auth/field-permissions";

type Admin = SupabaseClient<Database>;

type Fail = { ok: false; status: number; message: string };

/**
 * Valida e normaliza os itens do PC (mesma regra da tela: schema, base de imposto,
 * trava de impostos fora do faturamento). Usado pela tela (POST /api/purchasing/orders)
 * e pela rota do robô (criar PC de estoque).
 */
export function purchaseOrderLinesFromPayload(
  items: unknown
): { ok: true; lines: PurchaseOrderLineInput[] } | Fail {
  const zItems = purchaseOrderItemsPayloadSchema.safeParse(items);
  if (!zItems.success) {
    return {
      ok: false,
      status: 400,
      message: zItems.error.issues[0]?.message ?? "Itens inválidos",
    };
  }
  const lines: PurchaseOrderLineInput[] = zItems.data.map((row) => {
    const sub = lineSubtotal(row.quantity, row.unit_price);
    const tax_base =
      row.tax_base !== undefined
        ? roundMoney(row.tax_base)
        : roundMoney(sub + row.ipi_value);
    return {
      product_id: row.product_id,
      description: row.description,
      show_product_description: row.show_product_description,
      quantity: row.quantity,
      unit: row.unit,
      unit_price: row.unit_price,
      icms_rate: row.icms_rate,
      icms_value: row.icms_value,
      ipi_rate: row.ipi_rate,
      ipi_value: row.ipi_value,
      tax_base,
      usage_type: row.usage_type ?? null,
      item_notes: row.item_notes ?? null,
    };
  });
  const taxGate = assertLineTaxesUnchangedOutsideFaturamento(
    "purchase_order_items",
    "compras",
    lines,
    new Map()
  );
  if (!taxGate.ok) return { ok: false, status: taxGate.status, message: taxGate.message };
  return { ok: true, lines };
}

export type CreatePurchaseOrderInput = {
  po_number?: string | null;
  supplier_id: string | null;
  order_date: string;
  expected_delivery: string | null;
  etapa: string | null;
  notes: string | null;
  requested_by: string | null;
  discount: number;
  tax: number;
  freight_cost: number;
  insurance_cost: number;
  other_costs: number;
  total_tax_non_creditable: number;
  payment_installments: number;
  payment_days_to_first_due: number;
  payment_days_between_installments: number;
  payment_installment_amounts: number[];
  /** null = PC sem itens (a tela permite criar o cabeçalho e lançar os itens depois). */
  lines: PurchaseOrderLineInput[] | null;
};

export type CreatePurchaseOrderResult =
  | { ok: true; id: string; po_number: string; subtotal: number; total: number }
  | Fail;

/**
 * Cria o PC em rascunho (número automático se não vier), grava os itens e os totais.
 * Regra única da criação de PC — a tela e o robô passam por aqui.
 */
export async function createPurchaseOrder(
  admin: Admin,
  tenantId: string,
  input: CreatePurchaseOrderInput
): Promise<CreatePurchaseOrderResult> {
  const po_number =
    (input.po_number ?? "").trim() ||
    (await nextPurchaseOrderNumber(admin, tenantId, input.order_date));

  if (input.supplier_id) {
    const { data: sup } = await admin
      .from("suppliers")
      .select("id")
      .eq("id", input.supplier_id)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (!sup) return { ok: false, status: 400, message: "Fornecedor inválido" };
  }

  const { data: inserted, error } = await admin
    .from("purchase_orders")
    .insert({
      tenant_id: tenantId,
      po_number,
      supplier_id: input.supplier_id,
      order_date: input.order_date,
      expected_delivery: input.expected_delivery,
      etapa: input.etapa,
      notes: input.notes,
      status: "draft",
      requested_by: input.requested_by,
      discount: input.discount,
      tax: input.tax,
      freight_cost: input.freight_cost,
      insurance_cost: input.insurance_cost,
      other_costs: input.other_costs,
      total_tax_non_creditable: input.total_tax_non_creditable,
      payment_installments: input.payment_installments,
      payment_days_to_first_due: input.payment_days_to_first_due,
      payment_days_between_installments: input.payment_days_between_installments,
      payment_installment_amounts: input.payment_installment_amounts,
      subtotal: 0,
      total: 0,
    })
    .select("id")
    .single();

  if (error?.code === "23505") {
    return { ok: false, status: 409, message: "Número de pedido já existe" };
  }
  if (error || !inserted) {
    return {
      ok: false,
      status: error ? supabaseErrorToHttp(error.code) : 500,
      message: "Erro ao criar pedido de compra: " + (error?.message ?? "sem retorno"),
    };
  }

  const orderId = inserted.id;
  let subtotal = 0;
  let total_icms = 0;
  let total_ipi = 0;
  let total_tax_base = 0;

  if (input.lines) {
    const sync = await syncPurchaseOrderItems(admin, tenantId, orderId, input.lines);
    if (!sync.ok) {
      await admin.from("purchase_orders").delete().eq("id", orderId);
      return { ok: false, status: 400, message: sync.message };
    }
    subtotal = sync.subtotal;
    total_icms = sync.total_icms;
    total_ipi = sync.total_ipi;
    total_tax_base = sync.total_tax_base;
  }

  const total = computePurchaseOrderTotal({
    subtotal,
    discount: input.discount,
    tax: input.tax,
    total_icms,
    total_ipi,
    freight_cost: input.freight_cost,
    insurance_cost: input.insurance_cost,
    other_costs: input.other_costs,
    total_tax_non_creditable: input.total_tax_non_creditable,
  });

  const { error: totalsErr } = await admin
    .from("purchase_orders")
    .update({ subtotal, total_icms, total_ipi, total_tax_base, total })
    .eq("id", orderId)
    .eq("tenant_id", tenantId);

  if (totalsErr) {
    return {
      ok: false,
      status: 500,
      message: "Pedido criado, mas falhou ao actualizar totais: " + totalsErr.message,
    };
  }

  return { ok: true, id: orderId, po_number, subtotal, total };
}
