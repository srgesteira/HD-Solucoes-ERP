import { after } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import { propagateComponentCostChanges } from "@/modules/engenharia/lib/products/propagate-component-cost";

type Admin = SupabaseClient<Database>;

export type CostPropagationMode = "none" | "after_response" | "inline";

/**
 * Cascata do custo de compra nas composições, fora do caminho crítico do recebimento.
 *
 * 18/12/2026 (PC 73, parafusos M6): a cascata passava de 300 s e o 504 cortava o recebimento
 * antes de gravar status/NF/conta a pagar. Agora o recebimento grava tudo e a cascata roda
 * depois da resposta (`after` do Next — na Vercel vira waitUntil, dentro do maxDuration da rota).
 * Fora de uma requisição (script/teste), `after` não existe: roda na hora.
 */
export async function schedulePurchaseCostPropagation(
  admin: Admin,
  tenantId: string,
  productIds: string[],
  label: string
): Promise<CostPropagationMode> {
  const ids = [...new Set(productIds.filter(Boolean))];
  if (!ids.length) return "none";

  const run = async () => {
    const t0 = Date.now();
    try {
      const r = await propagateComponentCostChanges(admin, tenantId, ids);
      console.info(
        `[custo] ${label}: ${ids.length} componente(s), ${r.parentsProcessed} composição(ões) recalculada(s) em ${Math.round((Date.now() - t0) / 1000)} s`
      );
    } catch (err) {
      console.error(`[custo] ${label}: falha na cascata de custo`, err);
    }
  };

  try {
    after(run);
    return "after_response";
  } catch {
    await run();
    return "inline";
  }
}
