import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { recordProductPriceHistory } from "@/modules/engenharia/lib/products/product-price-history";
import {
  roundBomCost,
  syncBomMaterialUnitCostsForParent,
} from "@/modules/engenharia/lib/products/bom-unit-cost-sync";

type Admin = SupabaseClient<Database>;

/**
 * Recalcula custo de produção a partir da BOM: sincroniza unit_cost dos materiais
 * com cost_price actual e actualiza products.cost_price do pai (via histórico production_cost).
 */
export async function recalculateProductCost(
  admin: Admin,
  tenantId: string,
  productId: string,
  options?: {
    /**
     * cost_price do pai antes do recálculo. Se o custo novo for igual, não grava
     * histórico (evita encher o histórico e milhares de escritas na cascata).
     */
    previousCost?: number;
  }
): Promise<number> {
  await syncBomMaterialUnitCostsForParent(admin, tenantId, productId);

  const { data: components, error } = await admin
    .from("product_components")
    .select("quantity, unit_cost, is_labor, component_product_id")
    .eq("parent_product_id", productId)
    .eq("tenant_id", tenantId);

  if (error) throw new Error(error.message);

  const list = components ?? [];
  if (!list.length) {
    return 0;
  }

  const totalCost = list.reduce((sum, comp) => {
    const q = Number(comp.quantity ?? 0);
    return sum + q * roundBomCost(Number(comp.unit_cost ?? 0));
  }, 0);

  // Embalagem (04/12/2026): % sobre o custo dos materiais (sem mão de obra); é só valor, não consome estoque.
  const { data: pai } = await asUntypedAdmin(admin)
    .from("products")
    .select("embalagem_pct")
    .eq("id", productId)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  const embalagemPct = Number((pai as { embalagem_pct?: number | null } | null)?.embalagem_pct ?? 0);
  const materiais = list
    .filter((comp) => !comp.is_labor)
    .reduce((sum, comp) => sum + Number(comp.quantity ?? 0) * roundBomCost(Number(comp.unit_cost ?? 0)), 0);
  const embalagem = embalagemPct > 0 ? (materiais * embalagemPct) / 100 : 0;

  const rounded = roundBomCost(totalCost + embalagem);

  if (
    options?.previousCost !== undefined &&
    roundBomCost(Number(options.previousCost)) === rounded
  ) {
    return rounded;
  }

  await recordProductPriceHistory(admin, tenantId, productId, {
    priceType: "production_cost",
    value: rounded,
    notes: "Recalculado a partir da estrutura (BOM)",
  });

  return rounded;
}
