import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import { roundBomCost } from "@/modules/engenharia/lib/products/bom-unit-cost-sync";
import { recalculateProductCost } from "@/modules/engenharia/lib/products/recalculate-product-cost";

type Admin = SupabaseClient<Database>;

const DEFAULT_MAX_DEPTH = 32;

export type PropagateComponentCostResult = {
  /** Linhas de BOM (material) com unit_cost sincronizado ao componente inicial. */
  initialLinesUpdated: number;
  /** Produtos pai que tiveram BOM recalculada na cascata. */
  parentsProcessed: number;
  /** Pais ignorados por ciclo ou profundidade máxima. */
  parentsSkipped: number;
};

async function syncComponentLinesUnitCost(
  admin: Admin,
  tenantId: string,
  componentProductId: string,
  unitCost: number
): Promise<number> {
  const { data, error } = await admin
    .from("product_components")
    .update({ unit_cost: unitCost })
    .eq("tenant_id", tenantId)
    .eq("component_product_id", componentProductId)
    // Material sempre; MO de catálogo (ex.: pintura terceirizada) também —
    // só fica de fora a MO interna calculada por centro de trabalho.
    .or("is_labor.eq.false,work_center_id.is.null")
    .select("id");

  if (error) throw new Error(error.message);
  return (data ?? []).length;
}

const IN_CHUNK = 100;
const PARALLEL = 6;

/** Arestas componente → pai para um lote de componentes (uma consulta por 100 ids). */
async function loadParentEdges(
  admin: Admin,
  tenantId: string,
  componentIds: string[]
): Promise<Array<{ child: string; parent: string }>> {
  const out: Array<{ child: string; parent: string }> = [];
  for (let k = 0; k < componentIds.length; k += IN_CHUNK) {
    const { data, error } = await admin
      .from("product_components")
      .select("component_product_id, parent_product_id")
      .eq("tenant_id", tenantId)
      .in("component_product_id", componentIds.slice(k, k + IN_CHUNK));
    if (error) throw new Error(error.message);
    for (const r of data ?? []) {
      const child = r.component_product_id;
      const parent = r.parent_product_id;
      if (typeof child === "string" && child && typeof parent === "string" && parent) {
        out.push({ child, parent });
      }
    }
  }
  return out;
}

/**
 * Quando o cost_price de um componente muda: sincroniza linhas de BOM e recalcula pais em cascata.
 * Não altera sales_order_items nem quote_items.
 */
export async function propagateComponentCostChange(
  admin: Admin,
  tenantId: string,
  componentProductId: string,
  options?: { maxDepth?: number }
): Promise<PropagateComponentCostResult> {
  return propagateComponentCostChanges(admin, tenantId, [componentProductId], options);
}

/**
 * Cascata de custo para VÁRIOS componentes de uma vez (ex.: todos os itens de um PC recebido).
 * 18/12/2026: o recebimento do PC 73 (parafusos M6 usados em muitas composições) passou de 300 s.
 * Antes cada componente refazia a cascata inteira e um pai podia ser recalculado várias vezes
 * (a cada mudança de um filho). Agora: descobre todos os ancestrais afetados, recalcula cada um
 * UMA vez, em ordem topológica (filhos antes dos pais); histórico só grava quando o custo muda.
 */
export async function propagateComponentCostChanges(
  admin: Admin,
  tenantId: string,
  componentProductIds: string[],
  options?: { maxDepth?: number }
): Promise<PropagateComponentCostResult> {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const initial = [...new Set(componentProductIds.filter((id) => typeof id === "string" && id))];
  if (!initial.length) {
    return { initialLinesUpdated: 0, parentsProcessed: 0, parentsSkipped: 0 };
  }

  // 1) Linhas de BOM que usam os componentes iniciais recebem o custo atual deles.
  const existing = new Set<string>();
  let initialLinesUpdated = 0;
  for (let k = 0; k < initial.length; k += IN_CHUNK) {
    const { data, error } = await admin
      .from("products")
      .select("id, cost_price")
      .eq("tenant_id", tenantId)
      .in("id", initial.slice(k, k + IN_CHUNK));
    if (error) throw new Error(error.message);
    for (const p of data ?? []) {
      existing.add(p.id);
      initialLinesUpdated += await syncComponentLinesUnitCost(
        admin,
        tenantId,
        p.id,
        roundBomCost(Number(p.cost_price ?? 0))
      );
    }
  }
  const roots = initial.filter((id) => existing.has(id));
  if (!roots.length) {
    return { initialLinesUpdated, parentsProcessed: 0, parentsSkipped: 0 };
  }

  // 2) Ancestrais afetados (por nível, até maxDepth) e arestas filho → pai entre eles.
  const parentsOf = new Map<string, Set<string>>();
  const childrenOf = new Map<string, Set<string>>();
  const affected = new Set<string>();
  const seen = new Set<string>(roots);
  let frontier = roots;
  let parentsSkipped = 0;
  for (let depth = 0; frontier.length > 0; depth += 1) {
    const edges = await loadParentEdges(admin, tenantId, frontier);
    const next: string[] = [];
    for (const { child, parent } of edges) {
      if (depth >= maxDepth) {
        parentsSkipped += 1;
        continue;
      }
      if (!parentsOf.has(child)) parentsOf.set(child, new Set());
      parentsOf.get(child)!.add(parent);
      if (!childrenOf.has(parent)) childrenOf.set(parent, new Set());
      childrenOf.get(parent)!.add(child);
      affected.add(parent);
      if (!seen.has(parent)) {
        seen.add(parent);
        next.push(parent);
      }
    }
    frontier = next;
  }

  // 3) Ordem topológica dentro dos afetados: um pai só depois de todos os filhos afetados.
  const pending = new Map<string, number>();
  for (const node of affected) {
    let n = 0;
    for (const c of childrenOf.get(node) ?? []) if (affected.has(c)) n += 1;
    pending.set(node, n);
  }
  const done = new Set<string>();
  const ready: string[] = [...affected].filter((n) => pending.get(n) === 0);
  let parentsProcessed = 0;

  const processNode = async (node: string) => {
    done.add(node);
    // Recalcula todo ancestral (mesmo se o filho não mudou): uma cascata anterior cortada
    // no meio (timeout) pode ter deixado avós desatualizados — reenviar tem de consertar.
    const { data: before, error: beforeErr } = await admin
      .from("products")
      .select("cost_price")
      .eq("id", node)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (beforeErr) throw new Error(beforeErr.message);
    const oldCost = roundBomCost(Number(before?.cost_price ?? 0));

    const newCost = roundBomCost(
      await recalculateProductCost(admin, tenantId, node, { previousCost: oldCost })
    );
    parentsProcessed += 1;
    await syncComponentLinesUnitCost(admin, tenantId, node, newCost);
  };

  const release = (node: string) => {
    for (const p of parentsOf.get(node) ?? []) {
      if (!affected.has(p) || done.has(p)) continue;
      const left = (pending.get(p) ?? 0) - 1;
      pending.set(p, left);
      if (left === 0) ready.push(p);
    }
  };

  // Os prontos são independentes entre si (todos os filhos já recalculados): processa em lotes paralelos.
  while (ready.length > 0) {
    const lote = [...new Set(ready.splice(0, PARALLEL))].filter((n) => !done.has(n));
    await Promise.all(lote.map((n) => processNode(n)));
    for (const n of lote) release(n);
  }
  // Ciclo na estrutura (não deveria existir): recalcula o que sobrou uma vez, sem loop.
  for (const node of affected) {
    if (done.has(node)) continue;
    await processNode(node);
  }

  return { initialLinesUpdated, parentsProcessed, parentsSkipped };
}
