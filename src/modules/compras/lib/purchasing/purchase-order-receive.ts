import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import { applyInventoryInbound } from "@/modules/almoxarifado/lib/inventory-inbound";
import { INVENTORY_ORIGIN } from "@/modules/almoxarifado/lib/inventory-origins";
import { recordProductPriceHistory } from "@/modules/engenharia/lib/products/product-price-history";
import { propagateComponentCostChanges } from "@/modules/engenharia/lib/products/propagate-component-cost";
import { computeLandedUnitCost } from "@/modules/compras/lib/purchasing/landed-unit-cost";
import { num } from "@/modules/compras/lib/purchasing/purchase-order-totals";

function round4(n: number): number {
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

type Admin = SupabaseClient<Database>;

type PoItem = {
  id: string;
  product_id: string | null;
  quantity: number;
  total_price: number;
  ipi_value: number;
  received_quantity: number;
};

type PoRow = {
  id: string;
  status: string;
  subtotal: number;
  freight_cost: number;
  insurance_cost: number;
  other_costs: number;
  total_tax_non_creditable: number;
};

export type ReceivePurchaseOrderResult = {
  itemsUpdated: number;
  productsCostUpdated: number;
  inventoryMovements: number;
  /**
   * Produtos cujo custo precisa propagar nas composições. Com `deferCostPropagation`,
   * quem chamou agenda a cascata (ver schedulePurchaseCostPropagation).
   */
  costPropagationProductIds: string[];
};

export type ApplyPurchaseOrderReceiveOptions = {
  /**
   * 18/12/2026: não roda a cascata de custo aqui. O recebimento grava status/NF/conta a pagar
   * primeiro e a cascata roda depois da resposta (ela passava de 300 s com parafusos M6).
   */
  deferCostPropagation?: boolean;
};

/** O último custo de compra do produto já é o deste recebimento (mesmo PC e mesmo valor)? */
async function hasReceivePriceHistory(
  admin: Admin,
  tenantId: string,
  productId: string,
  orderId: string,
  value: number
): Promise<boolean> {
  const { data, error } = await admin
    .from("product_price_history")
    .select("value, notes")
    .eq("tenant_id", tenantId)
    .eq("product_id", productId)
    .eq("price_type", "purchase")
    .eq("position", 1)
    .limit(1);
  if (error) return false;
  const last = data?.[0];
  if (!last) return false;
  return (
    String(last.notes ?? "").includes(orderId) &&
    Math.abs(Number(last.value) - value) < 0.00005
  );
}

/**
 * Custo pousado no recebimento:
 * subtotal da linha + IPI da linha + fatia rateada de frete/seguro/outros/imp. não creditáveis.
 * ICMS não entra (embutido no preço; evita duplicar).
 */
export async function applyPurchaseOrderReceive(
  admin: Admin,
  tenantId: string,
  orderId: string,
  options?: ApplyPurchaseOrderReceiveOptions
): Promise<ReceivePurchaseOrderResult> {
  const { data: order, error: orderErr } = await admin
    .from("purchase_orders")
    .select(
      "id, status, subtotal, freight_cost, insurance_cost, other_costs, total_tax_non_creditable"
    )
    .eq("id", orderId)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  if (orderErr) throw new Error(orderErr.message);
  if (!order) throw new Error("Pedido não encontrado");

  const { data: items, error: itemsErr } = await admin
    .from("purchase_order_items")
    .select("id, product_id, quantity, total_price, ipi_value, received_quantity")
    .eq("purchase_order_id", orderId)
    .eq("tenant_id", tenantId);

  if (itemsErr) throw new Error(itemsErr.message);

  const rows = (items ?? []) as PoItem[];
  const orderSubtotal =
    num(order.subtotal) > 0
      ? num(order.subtotal)
      : rows.reduce((s, it) => s + num(it.total_price), 0);

  const orderExtras = {
    freight_cost: order.freight_cost,
    insurance_cost: order.insurance_cost,
    other_costs: order.other_costs,
    total_tax_non_creditable: order.total_tax_non_creditable,
  };

  let productsCostUpdated = 0;
  let inventoryMovements = 0;
  const propagatedProductIds = new Set<string>();

  for (const item of rows) {
    const qty = num(item.quantity);
    if (qty <= 0) continue;

    const prevReceived = num(item.received_quantity);
    const newReceived = qty;
    const delta = round4(newReceived - prevReceived);

    const newUnitCost = computeLandedUnitCost(
      {
        quantity: qty,
        totalPrice: num(item.total_price),
        ipiValue: num(item.ipi_value),
      },
      orderSubtotal,
      orderExtras
    );

    await admin
      .from("purchase_order_items")
      .update({
        received_quantity: newReceived,
      })
      .eq("id", item.id)
      .eq("tenant_id", tenantId);

    if (delta > 0.0001 && item.product_id) {
      const invRes = await applyInventoryInbound(
        admin,
        tenantId,
        item.product_id,
        delta,
        {
          reason: `Recebimento PC (${orderId})`,
          referenceId: item.id,
          origin: INVENTORY_ORIGIN.PURCHASE_RECEIVE,
        }
      );
      if (invRes.error) throw new Error(invRes.error);
      inventoryMovements += 1;
    }

    // Reenvio de um recebimento que caiu no meio (item já recebido, delta 0): o estoque não entra
    // de novo (delta) e o histórico de preço deste PC não é duplicado — só garante a cascata de custo.
    const alreadyPriced =
      delta <= 0.0001 && item.product_id
        ? await hasReceivePriceHistory(admin, tenantId, item.product_id, orderId, newUnitCost)
        : false;
    if (item.product_id && !alreadyPriced) {
      await recordProductPriceHistory(admin, tenantId, item.product_id, {
        priceType: "purchase",
        value: newUnitCost,
        notes: `Recebimento pedido de compra (${orderId}) — custo com IPI e despesas rateadas`,
      });
      productsCostUpdated += 1;
    }
    if (item.product_id) propagatedProductIds.add(item.product_id);
  }

  const costPropagationProductIds = [...propagatedProductIds];
  if (!options?.deferCostPropagation && costPropagationProductIds.length) {
    await propagateComponentCostChanges(admin, tenantId, costPropagationProductIds);
  }

  return {
    itemsUpdated: rows.length,
    productsCostUpdated,
    inventoryMovements,
    costPropagationProductIds,
  };
}

/** Exposto para testes e scripts de backfill. */
export function previewLandedUnitCostForItem(
  item: Pick<PoItem, "quantity" | "total_price" | "ipi_value">,
  order: Pick<
    PoRow,
    | "subtotal"
    | "freight_cost"
    | "insurance_cost"
    | "other_costs"
    | "total_tax_non_creditable"
  >,
  itemsSubtotal?: number
): number {
  const orderSubtotal =
    num(order.subtotal) > 0
      ? num(order.subtotal)
      : num(itemsSubtotal ?? 0);
  return computeLandedUnitCost(
    {
      quantity: num(item.quantity),
      totalPrice: num(item.total_price),
      ipiValue: num(item.ipi_value),
    },
    orderSubtotal,
    {
      freight_cost: order.freight_cost,
      insurance_cost: order.insurance_cost,
      other_costs: order.other_costs,
      total_tax_non_creditable: order.total_tax_non_creditable,
    }
  );
}

/** Alias do plano de consolidação — custo + entrada por delta no recebimento. */
export { applyPurchaseOrderReceive as applyPurchaseInboundCost };
export {
  finalizePurchaseOrderReceive,
  type FinalizePurchaseOrderReceiveResult,
} from "./purchase-order-receive-finalize";
