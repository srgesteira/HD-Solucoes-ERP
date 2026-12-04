import { NextRequest } from "next/server";
import { createServerSupabaseClient } from "@/shared/db/supabase/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { apiError, apiOk, supabaseErrorToHttp } from "@/modules/core/lib/http";
import { assertMenuModuleAccess } from "@/modules/core/lib/module-access";
import {
  currentUserCanModule,
  getCurrentTenantId,
  isCurrentUserTenantAdmin,
} from "@/modules/core/lib/tenant";
import { SALES_ORDER_STATUSES, type SalesOrderUpdate } from "@/modules/core/types/sales.types";
import {
  coerceSalesOrderInt,
  parseExpectedDeliveryForUpdate,
  parsePaymentDaysBetween,
} from "@/shared/contracts/sales-order.schema";
import { paymentDueFieldsFromBody } from "@/shared/utils/payment-due";
import { installmentAmountsFromBody } from "@/shared/utils/payment-installment-amounts";
import {
  assertUpdateAllowedWhenProductionStarted,
  bodyWantsSalesOrderContentEdit,
  getSalesOrderEditGuard,
  applySalesOrderItemQuantities,
  replaceSalesOrderItemsFromLines,
  resolveCustomerForSalesOrderUpdate,
} from "@/modules/vendas/lib/sales/sales-order-edit";
import {
  buildItemChangeLogEntries,
  buildScalarChangeLogs,
  fetchSalesOrderItemsSnapshot,
  insertSalesOrderLogsBestEffort,
  type SalesOrderItemSnapshot,
} from "@/modules/vendas/lib/sales/sales-order-change-log";
import { assertLineTaxesUnchangedOutsideFaturamento } from "@/shared/auth/field-permissions";
import { parseSaleLines } from "@/modules/vendas/lib/sales/sales-flow";
import { recalculateSalesOrderHeaderTotals } from "@/modules/vendas/lib/sales/sales-order-totals";
import {
  ensureReceivablesSyncedForSalesOrder,
  effectivateSalesOrderReceivables,
  salesOrderRowToReceivablesInput,
  syncReceivablesForSalesOrder,
} from "@/modules/vendas/lib/sales/sales-receivables";
import {
  computeExpectedDeliveryFromConfirmation,
  resolveSalesOrderDeliveryLeadBusinessDays,
} from "@/modules/vendas/lib/sales/sales-order-delivery-schedule";
import {
  hardDeleteSalesOrder,
  salesOrderHasAssociatedOrderItems,
} from "@/modules/vendas/lib/sales/delete-sales-order";
import {
  releaseSalesOrderFinishedGoodsReservations,
  reserveFinishedGoodsForSalesOrder,
} from "@/modules/almoxarifado/lib/inventory-reservations";
import { parseSalesOrderDeliveryAddressBody } from "@/modules/vendas/lib/sales/sales-order-delivery-address";
import { todayIsoSaoPaulo } from "@/shared/utils/date";
import { rodarMrpDaConfirmacao } from "@/modules/vendas/lib/sales/confirm-sales-order";
import { dismissRequisitionsForSalesOrder } from "@/modules/compras/lib/purchasing/requisition-auto-dismiss";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const SO_SET = new Set<string>(SALES_ORDER_STATUSES);

const ORDER_DETAIL_SELECT = `
  *,
  items:sales_order_items(
    *,
    product:products!sales_order_items_product_id_fkey(*)
  ),
  quote:quotes!sales_orders_quote_id_fkey(
    *,
    customer:customers(id, name, document, email, phone, address)
  ),
  production_order:production_orders!sales_orders_production_order_id_fkey(*),
  nfes(*)
`.trim();

type SalesOrderDetailRow = {
  id: string;
  mrp_processed: boolean | null;
  production_order_id: string | null;
  [key: string]: unknown;
};

function asSalesOrderDetail(raw: unknown): SalesOrderDetailRow | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string") return null;
  return row as SalesOrderDetailRow;
}

export async function GET(_request: NextRequest, { params }: Params) {
  const { id } = await params;

  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError("Não autenticado", 401);
  const access = await assertMenuModuleAccess("vendas");
  if (!access.ok) return access.response;

  const tenantId = await getCurrentTenantId();
  if (!tenantId) return apiError("Tenant não encontrado", 403);

  const admin = createSupabaseAdminClient();
  const { data, error } = await admin
    .from("sales_orders")
    .select(ORDER_DETAIL_SELECT)
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  if (error) {
    return apiError(
      "Erro ao buscar pedido de venda: " + error.message,
      supabaseErrorToHttp(error.code)
    );
  }
  const detail = asSalesOrderDetail(data);
  if (!detail) return apiError("Pedido não encontrado", 404);

  const edit_guard = await getSalesOrderEditGuard(admin, tenantId, {
    id: detail.id,
    mrp_processed: detail.mrp_processed === true,
    production_order_id:
      typeof detail.production_order_id === "string"
        ? detail.production_order_id
        : null,
    status: typeof detail.status === "string" ? detail.status : null,
  });

  return apiOk({ data: { ...detail, edit_guard } });
}

export async function PUT(request: NextRequest, { params }: Params) {
  const { id } = await params;

  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError("Não autenticado", 401);

  const tenantId = await getCurrentTenantId();
  if (!tenantId) return apiError("Tenant não encontrado", 403);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError("Body inválido", 400);
  }

  if (!body || typeof body !== "object") return apiError("Body inválido", 400);
  const b = body as Record<string, unknown>;

  const isAdmin = await isCurrentUserTenantAdmin();
  const canSales = await currentUserCanModule("sales");
  const canPcp =
    isAdmin ||
    (await currentUserCanModule("mrp")) ||
    (await currentUserCanModule("production"));

  const wantsCommercial =
    b.expected_delivery !== undefined ||
    b.payment_installments !== undefined ||
    b.payment_days_to_first_due !== undefined ||
    b.payment_days_between_installments !== undefined ||
    b.payment_due_mode !== undefined ||
    b.payment_fixed_due_dates !== undefined ||
    b.payment_installment_amounts !== undefined;

  const wantsPcp = b.pcp_deadline !== undefined;
  const wantsProductionLink = b.production_order_id !== undefined;

  if (wantsCommercial && !isAdmin && !canSales) {
    return apiError("Sem permissão para alterar dados comerciais", 403);
  }
  if ((wantsPcp || wantsProductionLink) && !canPcp) {
    return apiError("Sem permissão para alterar planejamento interno", 403);
  }

  if (bodyWantsSalesOrderContentEdit(b) && !isAdmin && !canSales) {
    return apiError("Sem permissão para alterar pedidos de venda", 403);
  }

  const admin = createSupabaseAdminClient();

  const { data: existingRow, error: loadErr } = await admin
    .from("sales_orders")
    .select("*")
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  if (loadErr) {
    return apiError(
      "Erro ao carregar pedido: " + loadErr.message,
      supabaseErrorToHttp(loadErr.code)
    );
  }
  if (!existingRow) return apiError("Pedido não encontrado", 404);

  const existing = existingRow as Record<string, unknown>;

  if (existing.status === "cancelled") {
    return apiError("Pedido cancelado não pode ser alterado", 409);
  }

  const editGuard = await getSalesOrderEditGuard(admin, tenantId, {
    id: String(existing.id),
    mrp_processed: existing.mrp_processed === true,
    production_order_id:
      typeof existing.production_order_id === "string"
        ? existing.production_order_id
        : null,
    status: typeof existing.status === "string" ? existing.status : null,
  });

  const updateData: SalesOrderUpdate = {};
  let customerResolved = false;

  if (b.order_number !== undefined) {
    const n = typeof b.order_number === "string" ? b.order_number.trim() : "";
    if (!n) return apiError("Número do pedido inválido", 400);
    updateData.order_number = n;
  }
  if (b.client_name !== undefined) {
    const n =
      typeof b.client_name === "string" ? b.client_name.trim() : "";
    if (!n) return apiError("Nome do cliente inválido", 400);
    updateData.client_name = n;
  }
  if (b.client_document !== undefined) {
    updateData.client_document =
      b.client_document === null
        ? null
        : String(b.client_document).trim() || null;
  }
  if (b.client_email !== undefined) {
    updateData.client_email =
      b.client_email === null ? null : String(b.client_email).trim() || null;
  }
  if (b.client_phone !== undefined) {
    updateData.client_phone =
      b.client_phone === null ? null : String(b.client_phone).trim() || null;
  }
  if (b.client_address !== undefined) {
    updateData.client_address =
      b.client_address === null
        ? null
        : String(b.client_address).trim() || null;
  }
  if (b.order_date !== undefined) {
    if (b.order_date === null) return apiError("order_date não pode ser nulo", 400);
    updateData.order_date = String(b.order_date).slice(0, 10);
  }
  if (b.expected_delivery !== undefined) {
    const expectedParsed = parseExpectedDeliveryForUpdate(
      b.expected_delivery
    );
    if (!expectedParsed.ok) {
      return apiError(expectedParsed.message, 400);
    }
    updateData.expected_delivery = expectedParsed.value;
  }
  if (b.pcp_deadline !== undefined) {
    updateData.pcp_deadline =
      b.pcp_deadline === null
        ? null
        : String(b.pcp_deadline).slice(0, 10);
  }
  if (b.actual_delivery !== undefined) {
    updateData.actual_delivery =
      b.actual_delivery === null
        ? null
        : String(b.actual_delivery).slice(0, 10);
  }
  if (b.notes !== undefined) {
    updateData.notes =
      b.notes === null ? null : String(b.notes).trim() || null;
  }
  if (b.customer_po_number !== undefined) {
    const raw =
      b.customer_po_number === null
        ? ""
        : String(b.customer_po_number).trim();
    if (!raw) {
      return apiError("Informe o n.º do pedido de compra do cliente.", 400);
    }
    if (raw.length > 60) {
      return apiError("Pedido de compra do cliente: máximo 60 caracteres.", 400);
    }
    updateData.customer_po_number = raw;
  }
  const deliveryParsed = parseSalesOrderDeliveryAddressBody(b);
  if (!deliveryParsed.ok) {
    return apiError(deliveryParsed.message, 400);
  }
  if (!deliveryParsed.skip) {
    Object.assign(updateData, deliveryParsed.value);
  }
  if (b.quote_id !== undefined) {
    if (b.quote_id === null) updateData.quote_id = null;
    else {
      const qid = String(b.quote_id);
      const { data: q } = await admin
        .from("quotes")
        .select("id")
        .eq("id", qid)
        .eq("tenant_id", tenantId)
        .maybeSingle();
      if (!q) return apiError("Orçamento inválido", 400);
      updateData.quote_id = qid;
    }
  }
  if (b.production_order_id !== undefined) {
    if (b.production_order_id === null) updateData.production_order_id = null;
    else {
      const pid = String(b.production_order_id);
      const { data: po } = await admin
        .from("production_orders")
        .select("id")
        .eq("id", pid)
        .eq("tenant_id", tenantId)
        .maybeSingle();
      if (!po) return apiError("Ordem de produção inválida", 400);
      updateData.production_order_id = pid;
    }
  }
  if (b.discount !== undefined) {
    const v =
      typeof b.discount === "number"
        ? b.discount
        : parseFloat(String(b.discount));
    if (!Number.isFinite(v) || v < 0) return apiError("Desconto inválido", 400);
    updateData.discount = v;
  }
  if (b.tax !== undefined) {
    const v =
      typeof b.tax === "number" ? b.tax : parseFloat(String(b.tax));
    if (!Number.isFinite(v) || v < 0) return apiError("Imposto inválido", 400);
    updateData.tax = v;
  }
  if (b.subtotal !== undefined) {
    const v =
      typeof b.subtotal === "number"
        ? b.subtotal
        : parseFloat(String(b.subtotal));
    if (!Number.isFinite(v) || v < 0) return apiError("Subtotal inválido", 400);
    updateData.subtotal = v;
  }
  if (b.total !== undefined) {
    const v =
      typeof b.total === "number" ? b.total : parseFloat(String(b.total));
    if (!Number.isFinite(v) || v < 0) return apiError("Total inválido", 400);
    updateData.total = v;
  }
  if (b.status !== undefined) {
    const st = String(b.status);
    if (!SO_SET.has(st)) return apiError("Status inválido", 400);
    if (st === "cancelled" && editGuard.warehouse_supplied) {
      return apiError(
        "Almoxarifado já liberou material para fabricação — o pedido não pode ser cancelado.",
        400
      );
    }
    updateData.status = st;
  }

  if (b.customer_id !== undefined) {
    if (!isAdmin && !canSales) {
      return apiError("Sem permissão para alterar dados comerciais", 403);
    }
    const cid =
      b.customer_id === null ? "" : String(b.customer_id).trim();
    if (!cid) return apiError("Cliente é obrigatório", 400);
    const cust = await resolveCustomerForSalesOrderUpdate(
      admin,
      tenantId,
      cid
    );
    if (!cust.ok) return apiError(cust.message, 400);
    updateData.client_name = cust.client_name;
    updateData.client_document = cust.client_document;
    updateData.client_email = cust.client_email;
    updateData.client_phone = cust.client_phone;
    updateData.client_address = cust.client_address;
    customerResolved = true;
  }

  if (b.payment_installments !== undefined && b.payment_installments !== null) {
    const v = coerceSalesOrderInt(b.payment_installments, 0);
    if (v < 1) return apiError("payment_installments inválido", 400);
    updateData.payment_installments = v;
  }
  if (
    b.payment_days_to_first_due !== undefined &&
    b.payment_days_to_first_due !== null
  ) {
    const v = coerceSalesOrderInt(b.payment_days_to_first_due, -1);
    if (v < 0) return apiError("payment_days_to_first_due inválido", 400);
    updateData.payment_days_to_first_due = v;
  }
  if (b.payment_days_between_installments !== undefined) {
    updateData.payment_days_between_installments = parsePaymentDaysBetween(
      b.payment_days_between_installments
    );
  }
  {
    const nextInstallments =
      updateData.payment_installments ??
      (typeof existing.payment_installments === "number"
        ? existing.payment_installments
        : 1);
    const dueParsed = paymentDueFieldsFromBody(b, Number(nextInstallments));
    if (!dueParsed.ok) return apiError(dueParsed.message, 400);
    if (dueParsed.payment_due_mode !== undefined) {
      updateData.payment_due_mode = dueParsed.payment_due_mode;
    }
    if (dueParsed.payment_fixed_due_dates !== undefined) {
      updateData.payment_fixed_due_dates = dueParsed.payment_fixed_due_dates;
    }
    const amountsParsed = installmentAmountsFromBody(
      b,
      Number(nextInstallments)
    );
    if (!amountsParsed.ok) return apiError(amountsParsed.message, 400);
    if (amountsParsed.payment_installment_amounts !== undefined) {
      updateData.payment_installment_amounts =
        amountsParsed.payment_installment_amounts;
    }
  }

  let itemsReplaced = false;
  let quantityOnly = false;
  let oldItemsSnapshot: SalesOrderItemSnapshot[] | null = null;
  let newItemsSnapshot: SalesOrderItemSnapshot[] | null = null;

  if (b.items !== undefined) {
    if (!isAdmin && !canSales) {
      return apiError("Sem permissão para alterar itens do pedido", 403);
    }
    const parsedLines = parseSaleLines(b.items);
    if (!parsedLines.ok) return apiError(parsedLines.message, 400);

    if (!editGuard.can_edit_items && !editGuard.can_edit_quantities) {
      return apiError(
        editGuard.has_invoice
          ? "Pedido já faturado. Não é possível alterar a quantidade."
          : existing.mrp_processed === true
            ? "Pedido já processado pelo MRP. Não é possível alterar os itens."
            : "Produção já iniciada. Não é possível alterar os itens.",
        409
      );
    }

    if (!editGuard.can_edit_items && editGuard.can_edit_quantities) {
      oldItemsSnapshot = await fetchSalesOrderItemsSnapshot(
        admin,
        tenantId,
        id
      );
      const qtyResult = await applySalesOrderItemQuantities(
        admin,
        tenantId,
        id,
        parsedLines.lines,
        {
          userId: user.id,
          orderStatus:
            typeof existing.status === "string" ? existing.status : null,
        }
      );
      if (qtyResult.error) return apiError(qtyResult.error, 409);
      if (qtyResult.changed) {
        itemsReplaced = true;
        quantityOnly = true;
        newItemsSnapshot = parsedLines.lines.map((l) => ({
          product_id: l.product_id ?? null,
          description: l.description,
          quantity: l.quantity,
          unit_price: l.unit_price,
          unit: l.unit ?? "UN",
        }));
      }
    } else {

    const { data: existingTaxRows } = await admin
      .from("sales_order_items")
      .select("id, icms_rate, icms_value, ipi_rate, ipi_value, tax_base")
      .eq("sales_order_id", id)
      .eq("tenant_id", tenantId);
    const existingTaxById = new Map(
      (existingTaxRows ?? []).map((row) => [
        row.id as string,
        {
          id: row.id as string,
          icms_rate: Number(row.icms_rate ?? 0),
          icms_value: Number(row.icms_value ?? 0),
          ipi_rate: Number(row.ipi_rate ?? 0),
          ipi_value: Number(row.ipi_value ?? 0),
          tax_base: Number(row.tax_base ?? 0),
        },
      ])
    );
    const taxGate = assertLineTaxesUnchangedOutsideFaturamento(
      "sales_order_items",
      "vendas",
      parsedLines.lines,
      existingTaxById
    );
    if (!taxGate.ok) return apiError(taxGate.message, taxGate.status);

    oldItemsSnapshot = await fetchSalesOrderItemsSnapshot(
      admin,
      tenantId,
      id
    );
    newItemsSnapshot = parsedLines.lines.map((l) => ({
      product_id: l.product_id ?? null,
      description: l.description,
      quantity: l.quantity,
      unit_price: l.unit_price,
      unit: l.unit ?? "UN",
    }));

    const itemsProductionCheck = assertUpdateAllowedWhenProductionStarted(
      {},
      { itemsReplaced: true, customerResolved: false },
      editGuard.production_started
    );
    if (!itemsProductionCheck.ok) {
      return apiError(itemsProductionCheck.message, 409);
    }

    const itemErr = await replaceSalesOrderItemsFromLines(
      admin,
      tenantId,
      id,
      parsedLines.lines
    );
    if (itemErr.error) return apiError(itemErr.error, 400);
    itemsReplaced = true;
    }
  }

  const finalProductionCheck = assertUpdateAllowedWhenProductionStarted(
    updateData,
    { itemsReplaced: itemsReplaced && !quantityOnly, customerResolved },
    editGuard.production_started
  );
  if (!finalProductionCheck.ok) {
    return apiError(finalProductionCheck.message, 409);
  }

  if (Object.keys(updateData).length === 0 && !itemsReplaced) {
    return apiError("Nenhum campo para atualizar", 400);
  }

  const scalarLogs = buildScalarChangeLogs(existing, updateData).map((e) => ({
    ...e,
    tenant_id: tenantId,
    sales_order_id: id,
    changed_by: user.id,
  }));

  const itemLogEntries =
    itemsReplaced && oldItemsSnapshot && newItemsSnapshot
      ? buildItemChangeLogEntries(oldItemsSnapshot, newItemsSnapshot)
      : [];

  const logEntries = [
    ...scalarLogs.map(({ field_name, old_value, new_value, notes }) => ({
      field_name,
      old_value,
      new_value,
      notes,
    })),
    ...itemLogEntries,
  ];

  if (Object.keys(updateData).length > 0) {
    const { data, error } = await admin
      .from("sales_orders")
      .update(updateData)
      .eq("id", id)
      .eq("tenant_id", tenantId)
      .select("*")
      .maybeSingle();

    if (error?.code === "23505") {
      return apiError("Número do pedido já existe", 409);
    }
    if (error) {
      return apiError(
        "Erro ao atualizar pedido: " + error.message,
        supabaseErrorToHttp(error.code)
      );
    }
    if (!data) return apiError("Pedido não encontrado", 404);
  }

  // Troca de cliente/faturamento no pedido: as contas a receber do pedido passam
  // a mostrar o novo cliente (antes ficavam com o nome antigo no extrato).
  if (updateData.client_name !== undefined || updateData.client_document !== undefined) {
    const recvUpdate: { client_name?: string; client_document?: string | null } = {};
    if (updateData.client_name !== undefined) recvUpdate.client_name = updateData.client_name as string;
    if (updateData.client_document !== undefined)
      recvUpdate.client_document = (updateData.client_document as string | null) ?? null;
    await admin
      .from("receivables")
      .update(recvUpdate)
      .eq("tenant_id", tenantId)
      .eq("sales_order_id", id)
      .neq("status", "cancelled");
  }

  if (updateData.discount !== undefined || itemsReplaced) {
    const totals = await recalculateSalesOrderHeaderTotals(admin, tenantId, id);
    if (totals.error) return apiError(totals.error, 500);
  }

  if (logEntries.length) {
    await insertSalesOrderLogsBestEffort(
      admin,
      tenantId,
      id,
      user.id,
      logEntries
    );
  }

  if (updateData.pcp_deadline !== undefined) {
    const pcpVal = updateData.pcp_deadline as string | null;
    await admin
      .from("sales_order_items")
      .update({ pcp_deadline: pcpVal })
      .eq("sales_order_id", id)
      .eq("tenant_id", tenantId);

    const { data: soiRows } = await admin
      .from("sales_order_items")
      .select("id")
      .eq("sales_order_id", id)
      .eq("tenant_id", tenantId);
    const soiIds = (soiRows ?? []).map((r) => r.id);
    if (soiIds.length) {
      await admin
        .from("order_items")
        .update({ pcp_deadline: pcpVal })
        .eq("tenant_id", tenantId)
        .in("sales_order_item_id", soiIds);
    }
  }

  const { data: detail, error: dErr } = await admin
    .from("sales_orders")
    .select(ORDER_DETAIL_SELECT)
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  const detailRow = asSalesOrderDetail(detail);
  if (dErr || !detailRow) return apiOk({ data: detail });

  const prevStatus = String(existing.status ?? "");
  let newStatus = String(detailRow.status ?? prevStatus);

  if (newStatus === "confirmed" && prevStatus !== "confirmed") {
    try {
      const leadDays = await resolveSalesOrderDeliveryLeadBusinessDays(
        admin,
        tenantId,
        {
          quote_id:
            typeof detailRow.quote_id === "string" ? detailRow.quote_id : null,
          order_date: String(detailRow.order_date ?? ""),
          expected_delivery:
            typeof detailRow.expected_delivery === "string"
              ? detailRow.expected_delivery
              : null,
        }
      );
      const confirmDate = todayIsoSaoPaulo();
      const nextDelivery = computeExpectedDeliveryFromConfirmation(
        confirmDate,
        leadDays
      );
      const prevDelivery =
        typeof detailRow.expected_delivery === "string"
          ? detailRow.expected_delivery.slice(0, 10)
          : null;
      if (nextDelivery !== prevDelivery) {
        const { error: delErr } = await admin
          .from("sales_orders")
          .update({ expected_delivery: nextDelivery })
          .eq("id", id)
          .eq("tenant_id", tenantId);
        if (delErr) throw new Error(delErr.message);
        (detailRow as { expected_delivery?: string | null }).expected_delivery =
          nextDelivery;
        updateData.expected_delivery = nextDelivery;
      }

      await syncReceivablesForSalesOrder(
        admin,
        tenantId,
        salesOrderRowToReceivablesInput({
          id: detailRow.id,
          order_number: String(detailRow.order_number ?? ""),
          order_date: String(detailRow.order_date ?? ""),
          expected_delivery:
            typeof detailRow.expected_delivery === "string"
              ? detailRow.expected_delivery
              : null,
          actual_delivery:
            typeof detailRow.actual_delivery === "string"
              ? detailRow.actual_delivery
              : null,
          total: Number(detailRow.total ?? 0),
          freight_cost:
            typeof detailRow.freight_cost === "number"
              ? detailRow.freight_cost
              : Number(detailRow.freight_cost ?? 0),
          client_name: String(detailRow.client_name ?? ""),
          client_document:
            typeof detailRow.client_document === "string"
              ? detailRow.client_document
              : null,
          payment_installments:
            typeof detailRow.payment_installments === "number"
              ? detailRow.payment_installments
              : null,
          payment_days_to_first_due:
            typeof detailRow.payment_days_to_first_due === "number"
              ? detailRow.payment_days_to_first_due
              : null,
          payment_days_between_installments:
            typeof detailRow.payment_days_between_installments === "number"
              ? detailRow.payment_days_between_installments
              : null,
        })
      );
    } catch (confirmSchedErr) {
      console.warn(
        "[sales-order] Falha ao recalcular entrega/previsão na confirmação:",
        confirmSchedErr instanceof Error
          ? confirmSchedErr.message
          : confirmSchedErr
      );
    }

    try {
      await reserveFinishedGoodsForSalesOrder(admin, tenantId, id, user.id);
    } catch (resErr) {
      console.warn(
        "[sales-order] Falha ao empenhar acabado:",
        resErr instanceof Error ? resErr.message : resErr
      );
    }

    // Norma (04/12/2026): ao confirmar, o MRP roda sozinho (OPs + requisições). Falha → evento ao Comprador.
    const mrpAuto = await rodarMrpDaConfirmacao(admin, tenantId, id, user.id);
    if (mrpAuto.erro) console.warn("[sales-order] MRP automático falhou:", mrpAuto.erro);
  }

  try {
    const recvSync = await ensureReceivablesSyncedForSalesOrder(
      admin,
      tenantId,
      salesOrderRowToReceivablesInput({
        id: detailRow.id,
        order_number: String(detailRow.order_number ?? ""),
        order_date: String(detailRow.order_date ?? ""),
        expected_delivery:
          typeof detailRow.expected_delivery === "string"
            ? detailRow.expected_delivery
            : null,
        actual_delivery:
          typeof detailRow.actual_delivery === "string"
            ? detailRow.actual_delivery
            : null,
        total: Number(detailRow.total ?? 0),
        client_name: String(detailRow.client_name ?? ""),
        client_document:
          typeof detailRow.client_document === "string"
            ? detailRow.client_document
            : null,
        payment_installments:
          typeof detailRow.payment_installments === "number"
            ? detailRow.payment_installments
            : null,
        payment_days_to_first_due:
          typeof detailRow.payment_days_to_first_due === "number"
            ? detailRow.payment_days_to_first_due
            : null,
        payment_days_between_installments:
          typeof detailRow.payment_days_between_installments === "number"
            ? detailRow.payment_days_between_installments
            : null,
        payment_due_mode:
          typeof detailRow.payment_due_mode === "string"
            ? detailRow.payment_due_mode
            : null,
        payment_fixed_due_dates: Array.isArray(detailRow.payment_fixed_due_dates)
          ? (detailRow.payment_fixed_due_dates as string[])
          : null,
        payment_installment_amounts: Array.isArray(
          detailRow.payment_installment_amounts
        )
          ? (detailRow.payment_installment_amounts as number[]).map((v) =>
              Number(v)
            )
          : null,
        freight_cost:
          typeof detailRow.freight_cost === "number"
            ? detailRow.freight_cost
            : Number(detailRow.freight_cost ?? 0),
      }),
      {
        total: updateData.total !== undefined || itemsReplaced,
        payment_installments: updateData.payment_installments !== undefined,
        payment_days_to_first_due:
          updateData.payment_days_to_first_due !== undefined,
        payment_days_between_installments:
          updateData.payment_days_between_installments !== undefined,
        payment_due_mode: updateData.payment_due_mode !== undefined,
        payment_fixed_due_dates:
          updateData.payment_fixed_due_dates !== undefined,
        payment_installment_amounts:
          updateData.payment_installment_amounts !== undefined,
        freight_cost: updateData.freight_cost !== undefined,
        order_date: updateData.order_date !== undefined,
        expected_delivery: updateData.expected_delivery !== undefined,
        actual_delivery: updateData.actual_delivery !== undefined,
      }
    );
    if (recvSync?.warnings.length) {
      console.warn("[sales-order] sync receivables:", recvSync.warnings.join(" "));
    }
  } catch (syncErr) {
    console.warn(
      "[sales-order] Falha ao sincronizar recebíveis:",
      syncErr instanceof Error ? syncErr.message : syncErr
    );
  }

  newStatus = String(detailRow.status ?? prevStatus);
  if (newStatus === "delivered" && prevStatus !== "delivered") {
    try {
      const deliveryDate =
        typeof detailRow.actual_delivery === "string"
          ? detailRow.actual_delivery
          : todayIsoSaoPaulo();
      if (
        typeof detailRow.actual_delivery !== "string" ||
        !detailRow.actual_delivery
      ) {
        await admin
          .from("sales_orders")
          .update({ actual_delivery: deliveryDate.slice(0, 10) })
          .eq("id", id)
          .eq("tenant_id", tenantId);
      }
      await effectivateSalesOrderReceivables(admin, tenantId, id, {
        billingOrDeliveryDate: deliveryDate,
      });
    } catch (recvErr) {
      console.warn(
        "[sales-order] Falha ao confirmar recebíveis na entrega:",
        recvErr instanceof Error ? recvErr.message : recvErr
      );
    }
  }
  if (newStatus === "cancelled" && prevStatus !== "cancelled") {
    // Pedido cancelado não pode deixar previsão de recebimento para trás.
    const { error: cancelRecvErr } = await admin
      .from("receivables")
      .update({ status: "cancelled" })
      .eq("tenant_id", tenantId)
      .eq("sales_order_id", id)
      .eq("status", "pending")
      .eq("paid_amount", 0);
    if (cancelRecvErr) {
      console.warn(
        "[sales-order] Falha ao cancelar recebíveis do pedido cancelado:",
        cancelRecvErr.message
      );
    }
    // Requisições de compra em rascunho do pedido cancelado ficam órfãs.
    await dismissRequisitionsForSalesOrder(admin, tenantId, id);
  }
  if (
    (newStatus === "cancelled" || newStatus === "shipped") &&
    prevStatus !== newStatus
  ) {
    try {
      await releaseSalesOrderFinishedGoodsReservations(admin, {
        tenantId,
        salesOrderId: id,
        releaseReason:
          newStatus === "cancelled"
            ? "sales_order_cancelled"
            : "sales_order_shipped",
        userId: user.id,
        userEmail: user.email ?? null,
      });
    } catch (relErr) {
      console.warn(
        "[sales-order] Falha ao liberar empenho:",
        relErr instanceof Error ? relErr.message : relErr
      );
    }
  }

  const { data: freshDetail } = await admin
    .from("sales_orders")
    .select(ORDER_DETAIL_SELECT)
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  const responseRow = asSalesOrderDetail(freshDetail) ?? detailRow;

  const guard = await getSalesOrderEditGuard(admin, tenantId, {
    id: responseRow.id,
    mrp_processed: responseRow.mrp_processed === true,
    production_order_id:
      typeof responseRow.production_order_id === "string"
        ? responseRow.production_order_id
        : null,
    status: typeof responseRow.status === "string" ? responseRow.status : null,
  });
  return apiOk({ data: { ...responseRow, edit_guard: guard } });
}

export async function DELETE(_request: NextRequest, { params }: Params) {
  const { id } = await params;

  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return apiError("Não autenticado", 401);
  const access = await assertMenuModuleAccess("vendas");
  if (!access.ok) return access.response;

  const tenantId = await getCurrentTenantId();
  if (!tenantId) return apiError("Tenant não encontrado", 403);

  if (!(await isCurrentUserTenantAdmin())) {
    return apiError("Acesso negado", 403);
  }

  const admin = createSupabaseAdminClient();

  const { data: order, error: fetchErr } = await admin
    .from("sales_orders")
    .select("id")
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  if (fetchErr) {
    return apiError(
      "Erro ao buscar pedido: " + fetchErr.message,
      supabaseErrorToHttp(fetchErr.code)
    );
  }
  if (!order) return apiError("Pedido não encontrado", 404);

  try {
    const hasProduction = await salesOrderHasAssociatedOrderItems(
      admin,
      tenantId,
      id
    );
    if (hasProduction) {
      return apiError(
        "Este pedido possui produção associada (itens de ordem de produção) e não pode ser excluído. Remova o planeamento em PCP antes de tentar novamente.",
        409
      );
    }

    await hardDeleteSalesOrder(admin, tenantId, id);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Erro ao excluir pedido";
    return apiError(msg, 500);
  }

  return apiOk({ success: true });
}

// MRP automático na confirmação (Norma 04/12/2026) pode levar mais que o padrão.
export const maxDuration = 120;
