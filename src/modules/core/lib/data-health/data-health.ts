import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";

/**
 * §13 do documento funcional: Saúde do dado.
 *
 * Regras determinísticas que varrem o cadastro à procura de lacunas
 * críticas — dados incompletos que vão quebrar fiscal, MRP, financeiro
 * ou faturamento. A correção é humana; o sistema aponta e leva ao campo,
 * nunca preenche dado crítico sozinho.
 */

export type DataHealthSeverity = "blocker" | "warning" | "info";

export type DataHealthAffectedItem = {
  id: string;
  label: string;
  href: string;
};

export type DataHealthIssue = {
  /** Identificador estável da regra (para badges, telemetria, dedup). */
  rule_id: string;
  /** Módulo dono do problema (Engenharia, Compras, Faturamento, Vendas, etc). */
  module: string;
  /** Severidade derivada da regra. */
  severity: DataHealthSeverity;
  /** Título curto. */
  title: string;
  /** Descrição do impacto operacional ("vai falhar quando…"). */
  impact: string;
  /** Quantidade de registos afetados. */
  count: number;
  /** Caminho da página que resolve o problema (fallback genérico). */
  href: string;
  /** Registos concretos — para o utilizador saber o quê corrigir. */
  items: DataHealthAffectedItem[];
};

type Admin = SupabaseClient<Database>;

const AFFECTED_ITEM_LIMIT = 25;

function productLabel(row: {
  technical_code?: string | null;
  name?: string | null;
}): string {
  const code = row.technical_code?.trim();
  const name = row.name?.trim() || "—";
  return code ? `${code} — ${name}` : name;
}

function productEditHref(
  id: string,
  tab?: "basics" | "documents" | "composition"
): string {
  const base = `/products/${id}/edit`;
  return tab ? `${base}?tab=${tab}` : base;
}

async function countOrZero(
  promise: PromiseLike<{ count: number | null; error: unknown }>
): Promise<number> {
  try {
    const { count, error } = await promise;
    if (error) return 0;
    return count ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Varre regras de saúde no banco do tenant. Cada regra é uma query
 * `count: exact, head: true` — barata e segura.
 */
export async function loadDataHealthIssues(
  admin: Admin,
  tenantId: string
): Promise<DataHealthIssue[]> {
  const issues: DataHealthIssue[] = [];

  // ENGENHARIA / FATURAMENTO ---------------------------------------------
  // Produtos liberados para venda sem NCM → quebram a aplicação fiscal.
  const { data: productsNoNcmRows, count: productsNoNcmCount } = await admin
    .from("products")
    .select("id, technical_code, name", { count: "exact" })
    .eq("tenant_id", tenantId)
    .eq("released_for_sale", true)
    .or("ncm.is.null,ncm.eq.")
    .limit(AFFECTED_ITEM_LIMIT);

  const productsNoNcm = productsNoNcmCount ?? 0;
  if (productsNoNcm > 0) {
    const items = (productsNoNcmRows ?? []).map((p) => ({
      id: p.id,
      label: productLabel(p),
      href: productEditHref(p.id, "basics"),
    }));
    issues.push({
      rule_id: "products_released_without_ncm",
      module: "Engenharia · Faturamento",
      severity: "blocker",
      title: "Produtos liberados sem NCM",
      impact:
        "O motor fiscal não consegue casar regra por NCM — esses produtos não podem ser faturados.",
      count: productsNoNcm,
      href: items[0]?.href ?? "/products",
      items,
    });
  }

  // ENGENHARIA -----------------------------------------------------------
  // Produtos HD (fabricados) liberados sem custo calculado → margem mente.
  const productsZeroCost = await countOrZero(
    admin
      .from("products")
      .select("*", { count: "exact", head: true })
      .eq("tenant_id", tenantId)
      .eq("released_for_sale", true)
      .eq("type", "finished")
      .or("cost_price.is.null,cost_price.eq.0")
  );
  if (productsZeroCost > 0) {
    const { data: zeroCostRows } = await admin
      .from("products")
      .select("id, technical_code, name")
      .eq("tenant_id", tenantId)
      .eq("released_for_sale", true)
      .eq("type", "finished")
      .or("cost_price.is.null,cost_price.eq.0")
      .limit(AFFECTED_ITEM_LIMIT);
    const items = (zeroCostRows ?? []).map((p) => ({
      id: p.id,
      label: productLabel(p),
      href: productEditHref(p.id, "composition"),
    }));
    issues.push({
      rule_id: "products_released_without_cost",
      module: "Engenharia",
      severity: "warning",
      title: "Produtos acabados liberados com custo zero",
      impact:
        "Margem nos orçamentos fica falsa. Confirmar BOM ou custo manual.",
      count: productsZeroCost,
      href: items[0]?.href ?? "/products",
      items,
    });
  }

  // VENDAS / FATURAMENTO -------------------------------------------------
  // Cliente sem documento (CNPJ/CPF) → impede emissão de NF.
  const customersNoDoc = await countOrZero(
    admin
      .from("customers")
      .select("*", { count: "exact", head: true })
      .eq("tenant_id", tenantId)
      .eq("is_active", true)
      // Lead/contato da prospecção não é cliente: só quem compra precisa de CNPJ/endereço para NF.
      .eq("crm_stage" as never, "cliente")
      .or("document.is.null,document.eq.")
  );
  if (customersNoDoc > 0) {
    const { data: rows } = await admin
      .from("customers")
      .select("id, name, document")
      .eq("tenant_id", tenantId)
      .eq("is_active", true)
      .eq("crm_stage" as never, "cliente")
      .or("document.is.null,document.eq.")
      .limit(AFFECTED_ITEM_LIMIT);
    const items = (rows ?? []).map((c) => ({
      id: c.id,
      label: c.name?.trim() || "Cliente sem nome",
      href: `/customers/${c.id}`,
    }));
    issues.push({
      rule_id: "customers_without_document",
      module: "Vendas · Faturamento",
      severity: "blocker",
      title: "Clientes (que compram) sem CNPJ/CPF",
      impact: "Não é possível emitir NF-e/NFS-e para o cliente sem documento.",
      count: customersNoDoc,
      href: "/customers",
      items,
    });
  }

  // Cliente sem endereço (UF) → motor fiscal não calcula corretamente.
  const customersNoAddress = await countOrZero(
    admin
      .from("customers")
      .select("*", { count: "exact", head: true })
      .eq("tenant_id", tenantId)
      .eq("is_active", true)
      // Lead/contato da prospecção não é cliente: só quem compra precisa de CNPJ/endereço para NF.
      .eq("crm_stage" as never, "cliente")
      .or("address_state.is.null,address_state.eq.")
  );
  if (customersNoAddress > 0) {
    const { data: rows } = await admin
      .from("customers")
      .select("id, name")
      .eq("tenant_id", tenantId)
      .eq("is_active", true)
      .eq("crm_stage" as never, "cliente")
      .or("address_state.is.null,address_state.eq.")
      .limit(AFFECTED_ITEM_LIMIT);
    const items = (rows ?? []).map((c) => ({
      id: c.id,
      label: c.name?.trim() || "Cliente sem nome",
      href: `/customers/${c.id}`,
    }));
    issues.push({
      rule_id: "customers_without_address",
      module: "Vendas · Faturamento",
      severity: "warning",
      title: "Clientes sem UF cadastrada",
      impact:
        "Sem UF de destino, o motor fiscal degrada para regra coringa — alíquota pode sair errada.",
      count: customersNoAddress,
      href: "/customers",
      items,
    });
  }

  // COMPRAS --------------------------------------------------------------
  // Fornecedor ativo sem CNPJ → impede registar NF de compra.
  const suppliersNoDoc = await countOrZero(
    admin
      .from("suppliers")
      .select("*", { count: "exact", head: true })
      .eq("tenant_id", tenantId)
      .eq("is_active", true)
      .or("document.is.null,document.eq.")
  );
  if (suppliersNoDoc > 0) {
    const { data: rows } = await admin
      .from("suppliers")
      .select("id, name")
      .eq("tenant_id", tenantId)
      .eq("is_active", true)
      .or("document.is.null,document.eq.")
      .limit(AFFECTED_ITEM_LIMIT);
    const items = (rows ?? []).map((s) => ({
      id: s.id,
      label: s.name?.trim() || "Fornecedor sem nome",
      href: `/purchasing/suppliers/${s.id}/edit`,
    }));
    issues.push({
      rule_id: "suppliers_without_document",
      module: "Compras",
      severity: "blocker",
      title: "Fornecedores ativos sem CNPJ",
      impact: "Não é possível conciliar NF de compra sem CNPJ do emitente.",
      count: suppliersNoDoc,
      href: items[0]?.href ?? "/purchasing/suppliers",
      items,
    });
  }

  // FATURAMENTO ----------------------------------------------------------
  // Empresa sem CNPJ ou regime configurado.
  try {
    const { data: company } = await admin
      .from("company_settings")
      .select("cnpj, tax_regime, address_state")
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (!company?.cnpj || String(company.cnpj).trim().length === 0) {
      issues.push({
        rule_id: "company_without_cnpj",
        module: "Faturamento",
        severity: "blocker",
        title: "Empresa sem CNPJ",
        impact:
          "Toda a emissão fiscal exige CNPJ da emitente. Cadastre antes de emitir nota.",
        count: 1,
        href: "/settings/company",
        items: [
          {
            id: "company-cnpj",
            label: "Configurações da empresa",
            href: "/settings/company",
          },
        ],
      });
    }
    if (!company?.tax_regime || String(company.tax_regime).trim().length === 0) {
      issues.push({
        rule_id: "company_without_tax_regime",
        module: "Faturamento",
        severity: "warning",
        title: "Regime tributário não definido",
        impact:
          "Sem o regime, o motor fiscal não filtra regras específicas (Simples vs Real vs Presumido).",
        count: 1,
        href: "/settings/company",
        items: [
          {
            id: "company-tax-regime",
            label: "Configurações da empresa",
            href: "/settings/company",
          },
        ],
      });
    }
    if (
      !company?.address_state ||
      String(company.address_state).trim().length === 0
    ) {
      issues.push({
        rule_id: "company_without_state",
        module: "Faturamento",
        severity: "blocker",
        title: "Empresa sem UF de origem",
        impact:
          "O motor fiscal precisa da UF de origem para resolver operações interestaduais.",
        count: 1,
        href: "/settings/company",
        items: [
          {
            id: "company-state",
            label: "Configurações da empresa",
            href: "/settings/company",
          },
        ],
      });
    }
  } catch {
    /* ignora — empresa pode ainda não estar cadastrada (onboarding) */
  }

  const ordersNoDeadline = await countOrZero(
    admin
      .from("sales_orders")
      .select("*", { count: "exact", head: true })
      .eq("tenant_id", tenantId)
      .in("status", ["confirmed", "in_production"])
      .is("expected_delivery_date", null)
  );
  if (ordersNoDeadline > 0) {
    const { data: orderRows } = await admin
      .from("sales_orders")
      .select("id, order_number")
      .eq("tenant_id", tenantId)
      .in("status", ["confirmed", "in_production"])
      .is("expected_delivery_date", null)
      .limit(AFFECTED_ITEM_LIMIT);
    const items = (orderRows ?? []).map((o) => ({
      id: o.id,
      label: o.order_number?.trim() || o.id,
      href: `/sales/orders/${o.id}/edit`,
    }));
    issues.push({
      rule_id: "sales_orders_without_expected_delivery",
      module: "PCP",
      severity: "warning",
      title: "Pedidos sem prazo de entrega",
      impact:
        "Sem prazo, o cronograma não consegue ranquear urgência de produção.",
      count: ordersNoDeadline,
      href: items[0]?.href ?? "/logistics/pcp",
      items,
    });
  }

  return issues;
}
