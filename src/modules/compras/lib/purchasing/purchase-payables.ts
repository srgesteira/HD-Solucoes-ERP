import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import {
  addDaysToISODate,
} from "@/modules/vendas/lib/sales/sales-flow";
import { resolveInstallmentAmounts } from "@/shared/utils/payment-installment-amounts";
import { paymentScheduleBaseDate } from "@/modules/vendas/lib/sales/sales-order-delivery-schedule";
import {
  computePurchaseOrderTotal,
  type PurchaseOrderExtraCosts,
} from "@/modules/compras/lib/purchasing/purchase-order-totals";

type Admin = SupabaseClient<Database>;

export type PurchaseOrderForPayables = PurchaseOrderExtraCosts & {
  id: string;
  po_number: string;
  order_date: string;
  expected_delivery?: string | null;
  actual_delivery?: string | null;
  supplier_id: string | null;
  payment_installments: number;
  payment_days_to_first_due: number;
  payment_days_between_installments: number;
  payment_installment_amounts?: number[] | null;
  is_suggestion?: boolean | null;
};

type PurchaseOrderPayableRow = {
  id: string;
  po_number: string;
  order_date: string;
  expected_delivery?: string | null;
  actual_delivery?: string | null;
  supplier_id: string | null;
  payment_installments?: number | null;
  payment_days_to_first_due?: number | null;
  payment_days_between_installments?: number | null;
  payment_installment_amounts?: number[] | null;
  subtotal?: number | null;
  discount?: number | null;
  tax?: number | null;
  total_ipi?: number | null;
  freight_cost?: number | null;
  insurance_cost?: number | null;
  other_costs?: number | null;
  total_tax_non_creditable?: number | null;
};

export function purchaseOrderRowToPayablesInput(
  row: PurchaseOrderPayableRow
): PurchaseOrderForPayables {
  return {
    id: row.id,
    po_number: row.po_number,
    order_date: row.order_date,
    expected_delivery: row.expected_delivery ?? null,
    actual_delivery: row.actual_delivery ?? null,
    supplier_id: row.supplier_id,
    payment_installments: row.payment_installments ?? 1,
    payment_days_to_first_due: row.payment_days_to_first_due ?? 30,
    payment_days_between_installments:
      row.payment_days_between_installments ?? 0,
    payment_installment_amounts: Array.isArray(row.payment_installment_amounts)
      ? row.payment_installment_amounts.map((v) => Number(v))
      : [],
    subtotal: row.subtotal,
    discount: row.discount,
    tax: row.tax,
    total_ipi: row.total_ipi,
    freight_cost: row.freight_cost,
    insurance_cost: row.insurance_cost,
    other_costs: row.other_costs,
    total_tax_non_creditable: row.total_tax_non_creditable,
    is_suggestion: null,
  };
}

export type GeneratePayablesResult = {
  created: number;
  skipped?: string;
  lockedSkipped?: number;
  warnings?: string[];
};

export type SyncPayablesResult = {
  updated: number;
  created: number;
  deleted: number;
  lockedSkipped: number;
  warnings: string[];
};

const PAYABLE_SOURCE_PO = "purchase_order";
const PO_STATUSES_WITH_PAYABLES = new Set([
  "confirmed",
  "partial",
  "received",
  "received_awaiting_nf",
]);

export function purchaseOrderPayableTotal(
  order: PurchaseOrderExtraCosts
): number {
  return computePurchaseOrderTotal(order);
}

function appendNote(existing: string | null, line: string): string {
  const base = (existing ?? "").trim();
  return base ? `${base}\n${line}` : line;
}

function formatNoteDate(): string {
  const d = new Date();
  const day = String(d.getDate()).padStart(2, "0");
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const year = d.getFullYear();
  return `${day}/${month}/${year}`;
}

export function buildPurchaseOrderPayableTargets(order: PurchaseOrderForPayables): {
  amounts: number[];
  dueDates: string[];
  descriptions: string[];
} {
  const total = purchaseOrderPayableTotal(order);
  const n = Math.max(1, Math.min(999, order.payment_installments ?? 1));
  const amounts =
    total > 0
      ? resolveInstallmentAmounts(total, n, order.payment_installment_amounts)
      : [];
  // Espelha vendas: actual_delivery → expected_delivery → order_date
  const baseDate = paymentScheduleBaseDate({
    actual_delivery: order.actual_delivery,
    expected_delivery: order.expected_delivery,
    order_date: order.order_date,
  });
  let due = addDaysToISODate(baseDate, order.payment_days_to_first_due ?? 30);
  const dueDates: string[] = [];
  const descriptions: string[] = [];

  for (let i = 0; i < n; i++) {
    if (i > 0) {
      due = addDaysToISODate(
        due,
        order.payment_days_between_installments ?? 0
      );
    }
    dueDates.push(due);
    descriptions.push(`Parcela ${i + 1}/${n} — PC ${order.po_number}`);
  }

  return { amounts, dueDates, descriptions };
}

/** Monta linhas de parcelas (valores + datas) para um pedido. */
export function buildPurchaseOrderPayableRows(
  tenantId: string,
  order: PurchaseOrderForPayables
): Database["public"]["Tables"]["accounts_payable"]["Insert"][] {
  const total = purchaseOrderPayableTotal(order);
  if (total <= 0) return [];

  const n = Math.max(1, Math.min(999, order.payment_installments ?? 1));
  const targets = buildPurchaseOrderPayableTargets(order);
  const rows: Database["public"]["Tables"]["accounts_payable"]["Insert"][] = [];

  for (let i = 0; i < n; i++) {
    const amt = targets.amounts[i] ?? 0;
    const due = targets.dueDates[i];
    if (!due) continue;
    rows.push({
      tenant_id: tenantId,
      purchase_order_id: order.id,
      source_kind: PAYABLE_SOURCE_PO,
      installment_index: i + 1,
      is_forecast: true,
      amount_locked: false,
      description: targets.descriptions[i] ?? `Parcela ${i + 1}/${n} — PC ${order.po_number}`,
      category: "Fornecedor",
      supplier_id: order.supplier_id,
      original_amount: amt,
      current_amount: amt,
      due_date: due,
      status: "pending",
      notes: null,
    });
  }

  return rows;
}

/** Gera parcelas se ainda não existirem títulos do PC. */
export async function generatePayablesForPurchaseOrder(
  admin: Admin,
  tenantId: string,
  order: PurchaseOrderForPayables
): Promise<GeneratePayablesResult> {
  if (order.is_suggestion) {
    return { created: 0, skipped: "purchase_order_is_suggestion" };
  }
  const total = purchaseOrderPayableTotal(order);
  if (total <= 0) {
    return { created: 0, skipped: "total_zero" };
  }

  const { count, error: cErr } = await admin
    .from("accounts_payable")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", tenantId)
    .eq("purchase_order_id", order.id);

  if (cErr) return { created: 0, skipped: cErr.message };
  if ((count ?? 0) > 0) {
    return { created: 0, skipped: "already_exists" };
  }

  const rows = buildPurchaseOrderPayableRows(tenantId, order);
  if (!rows.length) return { created: 0, skipped: "no_rows" };

  const { error } = await admin.from("accounts_payable").insert(rows);
  if (error) return { created: 0, skipped: error.message };
  return { created: rows.length };
}

type PayableRow = {
  id: string;
  installment_index: number | null;
  original_amount: number;
  current_amount: number;
  status: string;
  amount_locked: boolean;
  due_date: string | null;
  is_forecast: boolean;
};

function payableRowIsMutable(row: PayableRow): boolean {
  const orig = Number(row.original_amount ?? 0);
  const cur = Number(row.current_amount ?? 0);
  const hasPayment = Math.abs(cur - orig) > 0.001;
  return (
    !row.amount_locked && row.status === "pending" && !hasPayment
  );
}

/**
 * Pseudo-status usado só para cálculo de AP: PC recebido mas ainda sem NF
 * (nf_status = 'aguardando'). As parcelas continuam como PREVISÃO.
 */
export const PO_PAYABLES_STATUS_AWAITING_NF = "received_awaiting_nf";

/** Status a passar para o reconcile de AP, considerando o estágio da NF. */
export function payablesStatusForPurchaseOrder(
  status: string,
  nfStatus: string | null | undefined
): string {
  if (status === "received" && nfStatus === "aguardando") {
    return PO_PAYABLES_STATUS_AWAITING_NF;
  }
  return status;
}

function isForecastForPurchaseOrderStatus(status: string): boolean {
  return status !== "received";
}

/**
 * Alinha AP ao PC: atualiza parcelas mutáveis, cria faltantes e remove excedentes
 * quando o número de parcelas ou valores/prazos mudam.
 */
export async function reconcilePayablesForPurchaseOrder(
  admin: Admin,
  tenantId: string,
  order: PurchaseOrderForPayables,
  poStatus: string
): Promise<SyncPayablesResult> {
  const empty: SyncPayablesResult = {
    updated: 0,
    created: 0,
    deleted: 0,
    lockedSkipped: 0,
    warnings: [],
  };

  if (order.is_suggestion) return empty;

  const total = purchaseOrderPayableTotal(order);
  if (total <= 0) return empty;

  const warnings: string[] = [];
  const targets = buildPurchaseOrderPayableTargets(order);
  const n = targets.amounts.length;
  const isForecast = isForecastForPurchaseOrderStatus(poStatus);

  const { data: existing, error: loadErr } = await admin
    .from("accounts_payable")
    .select(
      "id, installment_index, original_amount, current_amount, status, amount_locked, due_date, is_forecast"
    )
    .eq("tenant_id", tenantId)
    .eq("purchase_order_id", order.id)
    .eq("source_kind", PAYABLE_SOURCE_PO)
    .order("installment_index", { ascending: true });

  if (loadErr) {
    return { ...empty, warnings: [loadErr.message] };
  }

  const byIndex = new Map<number, PayableRow>();
  for (const row of existing ?? []) {
    const idx = row.installment_index ?? 0;
    if (idx > 0 && !byIndex.has(idx)) {
      byIndex.set(idx, row as PayableRow);
    }
  }

  let updated = 0;
  let created = 0;
  let deleted = 0;
  let lockedSkipped = 0;

  for (let i = 0; i < n; i++) {
    const installment = i + 1;
    const newAmt = targets.amounts[i] ?? 0;
    const newDue = targets.dueDates[i];
    const newDesc =
      targets.descriptions[i] ??
      `Parcela ${installment}/${n} — PC ${order.po_number}`;
    if (!newDue) continue;

    const row = byIndex.get(installment);
    if (!row) {
      const { error } = await admin.from("accounts_payable").insert({
        tenant_id: tenantId,
        purchase_order_id: order.id,
        source_kind: PAYABLE_SOURCE_PO,
        installment_index: installment,
        is_forecast: isForecast,
        amount_locked: false,
        description: newDesc,
        category: "Fornecedor",
        supplier_id: order.supplier_id,
        original_amount: newAmt,
        current_amount: newAmt,
        due_date: newDue,
        status: "pending",
        notes: null,
      });
      if (error) {
        warnings.push(`Criar parcela ${installment}: ${error.message}`);
      } else {
        created += 1;
      }
      continue;
    }

    if (!payableRowIsMutable(row)) {
      lockedSkipped += 1;
      const orig = Number(row.original_amount ?? 0);
      const dueChanged =
        row.due_date && newDue !== String(row.due_date).slice(0, 10);
      if (
        Math.abs(newAmt - orig) > 0.001 ||
        dueChanged ||
        row.is_forecast !== isForecast
      ) {
        warnings.push(
          `Parcela ${installment} (${row.status}) não recalculada — requer decisão manual.`
        );
      }
      continue;
    }

    const orig = Number(row.original_amount ?? 0);
    const dueChanged =
      row.due_date && newDue !== String(row.due_date).slice(0, 10);
    const amtChanged = Math.abs(newAmt - orig) > 0.001;
    const forecastChanged = row.is_forecast !== isForecast;

    if (!amtChanged && !dueChanged && !forecastChanged) continue;

    const patch: Database["public"]["Tables"]["accounts_payable"]["Update"] = {
      description: newDesc,
      supplier_id: order.supplier_id,
      is_forecast: isForecast,
    };
    if (amtChanged) {
      patch.original_amount = newAmt;
      patch.current_amount = newAmt;
    }
    if (dueChanged) patch.due_date = newDue;

    const { error } = await admin
      .from("accounts_payable")
      .update(patch)
      .eq("id", row.id)
      .eq("tenant_id", tenantId);

    if (error) {
      warnings.push(`Parcela ${installment}: ${error.message}`);
    } else {
      updated += 1;
    }
  }

  for (const row of existing ?? []) {
    const idx = row.installment_index ?? 0;
    if (idx <= 0 || idx <= n) continue;

    if (!payableRowIsMutable(row as PayableRow)) {
      lockedSkipped += 1;
      warnings.push(
        `Parcela ${idx} excedente (${row.status}) não removida — requer decisão manual.`
      );
      continue;
    }

    const { error } = await admin
      .from("accounts_payable")
      .delete()
      .eq("id", row.id)
      .eq("tenant_id", tenantId);

    if (error) {
      warnings.push(`Remover parcela ${idx}: ${error.message}`);
    } else {
      deleted += 1;
    }
  }

  return { updated, created, deleted, lockedSkipped, warnings };
}

/** @deprecated Use reconcilePayablesForPurchaseOrder — mantido como alias. */
export async function syncPayablesForPurchaseOrder(
  admin: Admin,
  tenantId: string,
  order: PurchaseOrderForPayables,
  poStatus: string
): Promise<SyncPayablesResult> {
  return reconcilePayablesForPurchaseOrder(admin, tenantId, order, poStatus);
}

export function shouldManagePayablesForStatus(status: string): boolean {
  return PO_STATUSES_WITH_PAYABLES.has(status);
}

export async function ensurePayablesForPurchaseOrder(
  admin: Admin,
  tenantId: string,
  order: PurchaseOrderForPayables,
  ctx: { previousStatus: string; currentStatus: string }
): Promise<{
  generate?: GeneratePayablesResult;
  sync?: SyncPayablesResult;
}> {
  const { previousStatus, currentStatus } = ctx;
  if (!shouldManagePayablesForStatus(currentStatus)) {
    return {};
  }

  const enteringPayableStatus =
    !shouldManagePayablesForStatus(previousStatus) &&
    shouldManagePayablesForStatus(currentStatus);

  if (enteringPayableStatus) {
    const generate = await generatePayablesForPurchaseOrder(
      admin,
      tenantId,
      order
    );
    if ((generate.created ?? 0) > 0) {
      return { generate };
    }
    const sync = await reconcilePayablesForPurchaseOrder(
      admin,
      tenantId,
      order,
      currentStatus
    );
    return { generate, sync };
  }

  if (shouldManagePayablesForStatus(previousStatus)) {
    const sync = await reconcilePayablesForPurchaseOrder(
      admin,
      tenantId,
      order,
      currentStatus
    );
    return { sync };
  }

  return {};
}

/** Sincroniza AP quando total, prazos ou data do pedido mudam (qualquer status). */
export async function ensurePayablesSyncedForPurchaseOrder(
  admin: Admin,
  tenantId: string,
  order: PurchaseOrderForPayables,
  poStatus: string,
  changedFields: {
    total?: boolean;
    payment_installments?: boolean;
    payment_days_to_first_due?: boolean;
    payment_days_between_installments?: boolean;
    payment_installment_amounts?: boolean;
    order_date?: boolean;
    expected_delivery?: boolean;
    actual_delivery?: boolean;
    supplier_id?: boolean;
  }
): Promise<SyncPayablesResult | undefined> {
  const shouldSync =
    changedFields.total ||
    changedFields.payment_installments ||
    changedFields.payment_days_to_first_due ||
    changedFields.payment_days_between_installments ||
    changedFields.payment_installment_amounts ||
    changedFields.order_date ||
    changedFields.expected_delivery ||
    changedFields.actual_delivery ||
    changedFields.supplier_id;

  if (!shouldSync) return undefined;

  const { count, error } = await admin
    .from("accounts_payable")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", tenantId)
    .eq("purchase_order_id", order.id);

  if (error || (count ?? 0) === 0) return undefined;

  return reconcilePayablesForPurchaseOrder(admin, tenantId, order, poStatus);
}

export function formatManualAdjustmentNote(
  previousAmount: number,
  newAmount: number
): string {
  const fmt = (n: number) =>
    new Intl.NumberFormat("pt-BR", {
      style: "currency",
      currency: "BRL",
    }).format(n);
  return `Ajuste manual: ${fmt(previousAmount)} → ${fmt(newAmount)} em ${formatNoteDate()}.`;
}

export { appendNote };

export type PayableRecalcDryRunRow = {
  payable_id: string;
  purchase_order_id: string;
  po_number: string;
  installment_index: number | null;
  description: string;
  status: string;
  amount_locked: boolean;
  old_original_amount: number;
  old_current_amount: number;
  new_amount: number;
  po_total: number;
};

export type PayableRecalcSkippedRow = {
  payable_id: string;
  po_number: string;
  installment_index: number | null;
  status: string;
  amount_locked: boolean;
  original_amount: number;
  current_amount: number;
  reason: string;
};

export type PayableRecalcDryRunResult = {
  would_update: PayableRecalcDryRunRow[];
  skipped: PayableRecalcSkippedRow[];
};

/** Lista candidatos ao recálculo em massa (dry run — não altera dados). */
export async function listPayablesRecalcDryRun(
  admin: Admin,
  tenantId: string
): Promise<PayableRecalcDryRunResult> {
  const would_update: PayableRecalcDryRunRow[] = [];
  const skipped: PayableRecalcSkippedRow[] = [];

  let payables:
    | {
        id: string;
        purchase_order_id: string | null;
        installment_index: number | null;
        description: string;
        status: string;
        amount_locked?: boolean;
        original_amount: number;
        current_amount: number;
      }[]
    | null = null;

  const selectWithLock =
    "id, purchase_order_id, installment_index, description, status, amount_locked, original_amount, current_amount";
  const { data: withLock, error: errLock } = await admin
    .from("accounts_payable")
    .select(selectWithLock)
    .eq("tenant_id", tenantId)
    .not("purchase_order_id", "is", null);

  if (errLock?.code === "42703") {
    const { data: withoutLock, error: errPlain } = await admin
      .from("accounts_payable")
      .select(
        "id, purchase_order_id, installment_index, description, status, original_amount, current_amount"
      )
      .eq("tenant_id", tenantId)
      .not("purchase_order_id", "is", null);
    if (errPlain) {
      return { would_update, skipped };
    }
    payables = (withoutLock ?? []).map((row) => ({
      ...row,
      amount_locked: false,
    }));
  } else if (errLock) {
    return { would_update, skipped };
  } else {
    payables = withLock;
  }

  if (!payables?.length) {
    return { would_update, skipped };
  }

  const poIds = [
    ...new Set(
      payables
        .map((p) => p.purchase_order_id)
        .filter((id): id is string => Boolean(id))
    ),
  ];

  const { data: orders, error: poErr } = await admin
    .from("purchase_orders")
    .select(
      "id, po_number, order_date, expected_delivery, actual_delivery, supplier_id, subtotal, discount, tax, total_ipi, freight_cost, insurance_cost, other_costs, total_tax_non_creditable, payment_installments, payment_days_to_first_due, payment_days_between_installments, payment_installment_amounts, is_suggestion"
    )
    .eq("tenant_id", tenantId)
    .in("id", poIds);

  if (poErr || !orders?.length) {
    return { would_update, skipped };
  }

  const realOrders = (orders ?? []).filter((o) => o.is_suggestion !== true);
  const poById = new Map(realOrders.map((o) => [o.id, o]));

  const targetByPo = new Map<string, number[]>();
  for (const po of realOrders) {
    const input = purchaseOrderRowToPayablesInput(po);
    const total = purchaseOrderPayableTotal(input);
    const n = Math.max(1, Math.min(999, input.payment_installments ?? 1));
    targetByPo.set(
      po.id,
      resolveInstallmentAmounts(total, n, input.payment_installment_amounts)
    );
  }

  for (const row of payables) {
    const poId = row.purchase_order_id;
    if (!poId) continue;
    const po = poById.get(poId);
    const poNumber = po?.po_number ?? poId;
    const orig = Number(row.original_amount ?? 0);
    const cur = Number(row.current_amount ?? 0);
    const hasPayment = Math.abs(cur - orig) > 0.001;
    const targets = targetByPo.get(poId);
    const idx = (row.installment_index ?? 1) - 1;
    const newAmt = targets?.[idx];
    const poTotal = po
      ? purchaseOrderPayableTotal(purchaseOrderRowToPayablesInput(po))
      : 0;

    const baseSkip = {
      payable_id: row.id,
      po_number: poNumber,
      installment_index: row.installment_index,
      status: row.status,
      amount_locked: Boolean(row.amount_locked),
      original_amount: orig,
      current_amount: cur,
    };

    if (row.amount_locked) {
      skipped.push({
        ...baseSkip,
        reason: "amount_locked",
      });
      continue;
    }
    if (row.status !== "pending") {
      skipped.push({
        ...baseSkip,
        reason: `status_${row.status}`,
      });
      continue;
    }
    if (hasPayment) {
      skipped.push({
        ...baseSkip,
        reason: "partial_payment",
      });
      continue;
    }
    if (newAmt === undefined) {
      skipped.push({
        ...baseSkip,
        reason: "installment_index_out_of_range",
      });
      continue;
    }
    if (Math.abs(newAmt - orig) < 0.001) {
      continue;
    }

    would_update.push({
      payable_id: row.id,
      purchase_order_id: poId,
      po_number: poNumber,
      installment_index: row.installment_index,
      description: row.description,
      status: row.status,
      amount_locked: false,
      old_original_amount: orig,
      old_current_amount: cur,
      new_amount: newAmt,
      po_total: poTotal,
    });
  }

  return { would_update, skipped };
}

/** Aplica recálculo em massa (apenas linhas elegíveis). Usar só após aprovação explícita. */
export async function applyPayablesRecalc(
  admin: Admin,
  tenantId: string
): Promise<{ updated: number; errors: string[] }> {
  const dry = await listPayablesRecalcDryRun(admin, tenantId);
  let updated = 0;
  const errors: string[] = [];

  for (const row of dry.would_update) {
    const { error } = await admin
      .from("accounts_payable")
      .update({
        original_amount: row.new_amount,
        current_amount: row.new_amount,
      })
      .eq("id", row.payable_id)
      .eq("tenant_id", tenantId)
      .eq("status", "pending")
      .eq("amount_locked", false);

    if (error) {
      errors.push(`${row.po_number} #${row.installment_index}: ${error.message}`);
    } else {
      updated += 1;
    }
  }

  return { updated, errors };
}

/** Títulos provisórios → definitivos (só flag). Preferir `effectivatePurchaseOrderPayables`. */
export async function confirmProvisionalPayablesForPurchaseOrder(
  admin: Admin,
  tenantId: string,
  purchaseOrderId: string
): Promise<{ updated: number }> {
  const { data, error } = await admin
    .from("accounts_payable")
    .update({ is_forecast: false })
    .eq("tenant_id", tenantId)
    .eq("purchase_order_id", purchaseOrderId)
    .eq("status", "pending")
    .select("id");

  if (error) throw new Error(error.message);
  return { updated: (data ?? []).length };
}

function dayOnlyIso(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const s = iso.trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

export type EffectivatePurchaseOrderPayablesOptions = {
  /**
   * Data da NF (marco fiscal). Tem prioridade sobre actual_delivery
   * como data-base do vencimento.
   */
  invoiceIssueDate?: string | null;
  /** Prazo real da conciliação; se omitido, usa payment_days_* do PC. */
  payment_days_to_first_due?: number;
  payment_days_between_installments?: number;
  payment_installments?: number;
};

export type EffectivatePurchaseOrderPayablesResult = {
  baseDate: string;
  sync: SyncPayablesResult;
  confirmed: number;
};

/**
 * Único caminho permitido previsão → real para AP de compra.
 * Pré-requisito: `actual_delivery` (ou `invoiceIssueDate`) já persistido / informado
 * — data de entrada do material. Nunca calcular com só expected_delivery.
 *
 * Vencimento = data-base + prazo (override NF ou padrão do PC).
 * Sempre regrava due_date e is_forecast = false.
 */
export async function effectivatePurchaseOrderPayables(
  admin: Admin,
  tenantId: string,
  purchaseOrderId: string,
  options?: EffectivatePurchaseOrderPayablesOptions
): Promise<EffectivatePurchaseOrderPayablesResult> {
  const { data: po, error } = await admin
    .from("purchase_orders")
    .select(
      "id, po_number, order_date, expected_delivery, actual_delivery, supplier_id, is_suggestion, subtotal, discount, tax, total_ipi, freight_cost, insurance_cost, other_costs, total_tax_non_creditable, payment_installments, payment_days_to_first_due, payment_days_between_installments"
    )
    .eq("id", purchaseOrderId)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (!po) throw new Error("Pedido de compra não encontrado para efectivar pagáveis.");

  const baseDate =
    dayOnlyIso(options?.invoiceIssueDate) ??
    dayOnlyIso(po.actual_delivery);

  if (!baseDate) {
    throw new Error(
      "Sem data de entrada do material (NF ou recebimento). Grave actual_delivery antes de efectivar."
    );
  }

  const order = purchaseOrderRowToPayablesInput({
    ...po,
    // Força paymentScheduleBaseDate a usar a data de entrada, não a prevista.
    actual_delivery: baseDate,
    expected_delivery: po.expected_delivery,
    payment_installments:
      options?.payment_installments ?? po.payment_installments,
    payment_days_to_first_due:
      options?.payment_days_to_first_due ?? po.payment_days_to_first_due,
    payment_days_between_installments:
      options?.payment_days_between_installments ??
      po.payment_days_between_installments,
  });

  // Garante linhas (ainda como previsão se recém-criadas) e depois alinha a received.
  const generated = await generatePayablesForPurchaseOrder(
    admin,
    tenantId,
    order
  );
  if (
    generated.created === 0 &&
    generated.skipped &&
    ![
      "purchase_order_is_suggestion",
      "total_zero",
      "already_exists",
      "no_rows",
    ].includes(generated.skipped)
  ) {
    throw new Error("Falha ao gerar pagáveis: " + generated.skipped);
  }

  const sync = await reconcilePayablesForPurchaseOrder(
    admin,
    tenantId,
    order,
    "received"
  );

  const confirmed = await confirmProvisionalPayablesForPurchaseOrder(
    admin,
    tenantId,
    purchaseOrderId
  );

  return {
    baseDate,
    sync,
    confirmed: confirmed.updated,
  };
}

const PO_PAYABLES_SELECT =
  "id, po_number, order_date, expected_delivery, actual_delivery, supplier_id, is_suggestion, subtotal, discount, tax, total_ipi, freight_cost, insurance_cost, other_costs, total_tax_non_creditable, payment_installments, payment_days_to_first_due, payment_days_between_installments";

/**
 * Estágio 1 — "Recebido, aguardando NF": garante as parcelas do PC como PREVISÃO,
 * com vencimento estimado a partir da chegada física (actual_delivery) + prazo do PC.
 * Não confirma nada: a conta só vira real quando a NF for lançada.
 */
export async function keepPurchaseOrderPayablesAsForecast(
  admin: Admin,
  tenantId: string,
  purchaseOrderId: string
): Promise<SyncPayablesResult> {
  const { data: po, error } = await admin
    .from("purchase_orders")
    .select(PO_PAYABLES_SELECT)
    .eq("id", purchaseOrderId)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!po) throw new Error("Pedido de compra não encontrado.");

  const order = purchaseOrderRowToPayablesInput(po);
  await generatePayablesForPurchaseOrder(admin, tenantId, order);
  const sync = await reconcilePayablesForPurchaseOrder(
    admin,
    tenantId,
    order,
    PO_PAYABLES_STATUS_AWAITING_NF
  );
  // Rótulo visível no caixa / contas a pagar.
  await admin
    .from("accounts_payable")
    .update({ notes: "Aguardando NF do fornecedor (previsão)" })
    .eq("tenant_id", tenantId)
    .eq("purchase_order_id", purchaseOrderId)
    .eq("status", "pending")
    .eq("is_forecast", true);
  return sync;
}

export type PurchaseOrderInvoiceInput = {
  nf_numero: string;
  /** AAAA-MM-DD — data de emissão da NF (base do vencimento). */
  nf_data: string;
  nf_valor?: number | null;
  /** Prazo da NF em dias a partir da emissão (se omitido, usa o do PC). */
  payment_days_to_first_due?: number;
  payment_days_between_installments?: number;
  payment_installments?: number;
  /** Parcelas exatas da fatura da NF (prevalecem sobre o prazo). */
  parcelas?: Array<{ vencimento: string; valor: number }>;
};

export type PurchaseOrderInvoiceResult = {
  baseDate: string;
  confirmed: number;
  parcelasAplicadas: number;
  warnings: string[];
};

/**
 * Estágio 2 — "Faturado, NF lançada": grava a NF no PC e transforma a previsão
 * em conta real com o vencimento da NF. Com `parcelas`, usa exatamente os
 * vencimentos/valores da fatura; sem elas, emissão + prazo.
 */
export async function registerPurchaseOrderInvoice(
  admin: Admin,
  tenantId: string,
  purchaseOrderId: string,
  input: PurchaseOrderInvoiceInput
): Promise<PurchaseOrderInvoiceResult> {
  const warnings: string[] = [];
  const nfData = dayOnlyIso(input.nf_data);
  if (!nfData) throw new Error("nf_data inválida (AAAA-MM-DD).");

  const { data: po, error } = await admin
    .from("purchase_orders")
    .select((PO_PAYABLES_SELECT + ", total, status, notes") as typeof PO_PAYABLES_SELECT)
    .eq("id", purchaseOrderId)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!po) throw new Error("Pedido de compra não encontrado.");
  const row = po as unknown as { total: number | null; status: string; notes: string | null; po_number: string };

  const totalPc = purchaseOrderPayableTotal(purchaseOrderRowToPayablesInput(po));
  if (input.nf_valor != null && Math.abs(Number(input.nf_valor) - totalPc) > 0.01) {
    warnings.push(
      `Valor da NF (R$ ${Number(input.nf_valor).toFixed(2)}) diferente do PC (R$ ${totalPc.toFixed(2)}).`
    );
  }

  const patch: Record<string, unknown> = {
    nf_status: "lancada",
    nf_numero: input.nf_numero,
    nf_data: nfData,
    nf_valor: input.nf_valor ?? null,
    nf_lancada_em: new Date().toISOString(),
  };
  if (input.payment_days_to_first_due !== undefined) patch.payment_days_to_first_due = input.payment_days_to_first_due;
  if (input.payment_days_between_installments !== undefined)
    patch.payment_days_between_installments = input.payment_days_between_installments;
  if (input.payment_installments !== undefined) patch.payment_installments = input.payment_installments;
  if (warnings.length) {
    const prev = row.notes?.trim() ?? "";
    const note = `[NF ${input.nf_numero}] ${warnings.join(" ")}`;
    patch.notes = (prev ? `${prev}\n${note}` : note).slice(0, 8000);
  }
  const { error: upErr } = await admin
    .from("purchase_orders")
    .update(patch as never)
    .eq("id", purchaseOrderId)
    .eq("tenant_id", tenantId);
  if (upErr) throw new Error(upErr.message);

  // Vencimentos a partir da NF (prazo do PC ou o informado).
  const eff = await effectivatePurchaseOrderPayables(admin, tenantId, purchaseOrderId, {
    invoiceIssueDate: nfData,
    payment_days_to_first_due: input.payment_days_to_first_due,
    payment_days_between_installments: input.payment_days_between_installments,
    payment_installments: input.payment_installments,
  });
  warnings.push(...eff.sync.warnings);

  // Parcelas exatas da fatura: sobrescrevem vencimento/valor das parcelas pendentes.
  let parcelasAplicadas = 0;
  if (input.parcelas?.length) {
    const { data: aps, error: apErr } = await admin
      .from("accounts_payable")
      .select("id, installment_index, status, original_amount, current_amount, amount_locked")
      .eq("tenant_id", tenantId)
      .eq("purchase_order_id", purchaseOrderId)
      .eq("source_kind", PAYABLE_SOURCE_PO)
      .order("installment_index", { ascending: true });
    if (apErr) throw new Error(apErr.message);
    const rows = aps ?? [];
    const n = input.parcelas.length;
    for (let i = 0; i < n; i++) {
      const p = input.parcelas[i]!;
      const venc = dayOnlyIso(p.vencimento);
      if (!venc) {
        warnings.push(`Parcela ${i + 1}: vencimento inválido.`);
        continue;
      }
      const r = rows.find((x) => (x.installment_index ?? 0) === i + 1);
      const valor = Math.round(Number(p.valor) * 100) / 100;
      const desc = `Parcela ${i + 1}/${n} — PC ${row.po_number} — NF ${input.nf_numero}`;
      if (!r) {
        const { error: insErr } = await admin.from("accounts_payable").insert({
          tenant_id: tenantId,
          purchase_order_id: purchaseOrderId,
          source_kind: PAYABLE_SOURCE_PO,
          installment_index: i + 1,
          is_forecast: false,
          amount_locked: false,
          description: desc,
          category: "Fornecedor",
          supplier_id: po.supplier_id,
          original_amount: valor,
          current_amount: valor,
          due_date: venc,
          status: "pending",
          notes: null,
        });
        if (insErr) warnings.push(`Criar parcela ${i + 1}: ${insErr.message}`);
        else parcelasAplicadas += 1;
        continue;
      }
      if (r.status !== "pending" || Math.abs(Number(r.current_amount) - Number(r.original_amount)) > 0.001) {
        warnings.push(`Parcela ${i + 1} já tem pagamento — não alterada.`);
        continue;
      }
      const { error: e2 } = await admin
        .from("accounts_payable")
        .update({
          due_date: venc,
          original_amount: valor,
          current_amount: valor,
          description: desc,
          is_forecast: false,
          amount_locked: true,
          notes: null,
        })
        .eq("id", r.id)
        .eq("tenant_id", tenantId);
      if (e2) warnings.push(`Parcela ${i + 1}: ${e2.message}`);
      else parcelasAplicadas += 1;
    }
    for (const r of rows) {
      const idx = r.installment_index ?? 0;
      if (idx > n && r.status === "pending" && Math.abs(Number(r.current_amount) - Number(r.original_amount)) <= 0.001) {
        await admin.from("accounts_payable").delete().eq("id", r.id).eq("tenant_id", tenantId);
      }
    }
  } else {
    // Sem parcelas explícitas: só limpa o rótulo de previsão.
    await admin
      .from("accounts_payable")
      .update({ notes: null })
      .eq("tenant_id", tenantId)
      .eq("purchase_order_id", purchaseOrderId)
      .eq("status", "pending")
      .eq("notes", "Aguardando NF do fornecedor (previsão)");
  }

  return { baseDate: eff.baseDate, confirmed: eff.confirmed, parcelasAplicadas, warnings };
}
