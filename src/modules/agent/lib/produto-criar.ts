import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import { isCompleteClassificationSuffix } from "@/modules/engenharia/lib/products/prefix-classification";
import { productTypeFromPrefixCode } from "@/modules/engenharia/lib/products/product-type-from-prefix";
import { productNatureFromPrefixCode } from "@/modules/engenharia/lib/products/mrp-product-nature";
import {
  confidentialPricingErrorMessage,
  findConfidentialPricingText,
} from "@/modules/vendas/lib/sales/quote-confidential-guard";

/**
 * Cadastro de PRODUTO ACABADO (type "finished") pela HD Central, para usar em orçamento.
 * A classificação (prefixo/família/subfamília/material/acabamento) é copiada de um produto
 * acabado existente (`familia_de`, ex. HD1-L1I00-001); o código técnico HD1-xxxxx-NNN sai do
 * mesmo gatilho da tela (auto_generate_technical_code: próximo NNN da mesma classificação).
 * Sem custo nem preço: cost_price/selling_price = 0; custo, fator, markup e margem são recusados.
 */

type Admin = SupabaseClient<Database>;
type Erro = { erro: string; status: number };
const erro = (m: string, status = 400): Erro => ({ erro: m, status });

const PROIBIDOS = [
  "custo",
  "cost",
  "cost_price",
  "preco_custo",
  "preco_de_custo",
  "custo_unitario",
  "fator",
  "markup",
  "markup_percent",
  "margem",
  "selling_price",
  "preco",
  "preco_venda",
];

const txt = (v: unknown): string | null => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s || null;
};

export type ProdutoCriado = { id: string; codigo: string | null; nome: string; criado: boolean };

export async function criarProdutoAcabado(
  admin: Admin,
  tenantId: string,
  b: Record<string, unknown>
): Promise<ProdutoCriado | Erro> {
  for (const k of Object.keys(b)) {
    if (PROIBIDOS.includes(k.toLowerCase())) {
      return erro(`campo "${k}" não é aceito: o cadastro pelo robô não leva custo, preço, fator nem markup.`);
    }
  }
  const nome = txt(b.nome);
  if (!nome) return erro("Informe nome.");
  if (nome.length > 300) return erro("nome muito longo (máx. 300).");
  const descricao = txt(b.descricao_tecnica);
  const descCurta = txt(b.descricao);
  const hits = findConfidentialPricingText({
    notes: null,
    items: [
      { line_number: 1, description: nome },
      { line_number: 2, description: descCurta },
      { line_number: 3, description: descricao },
    ],
  });
  if (hits.length) {
    return erro(
      confidentialPricingErrorMessage(hits).replace(/item 1/g, "nome").replace(/item 2/g, "descricao").replace(/item 3/g, "descricao_tecnica"),
      422
    );
  }
  const unidade = (txt(b.unidade) ?? "PC").toUpperCase();
  const codigo = txt(b.codigo)?.toUpperCase() ?? null;

  // Mesmo nome exato → devolve o existente.
  const { data: mesmoNome } = await admin
    .from("products")
    .select("id, code, technical_code, name")
    .eq("tenant_id", tenantId)
    .eq("name", nome)
    .limit(1)
    .maybeSingle();
  if (mesmoNome) {
    return {
      id: mesmoNome.id,
      codigo: mesmoNome.technical_code || mesmoNome.code || null,
      nome: mesmoNome.name,
      criado: false,
    };
  }

  if (codigo) {
    const { data: mesmoCodigo } = await admin
      .from("products")
      .select("id, name")
      .eq("tenant_id", tenantId)
      .eq("technical_code", codigo)
      .limit(1)
      .maybeSingle();
    if (mesmoCodigo) {
      return erro(`Já existe o código ${codigo} («${mesmoCodigo.name}»). Omita codigo para gerar o próximo.`, 409);
    }
  }

  // Classificação: copiada do produto de referência.
  const ref = txt(b.familia_de) ?? (codigo ? codigo.replace(/-\d{3}$/, "") : null);
  if (!ref) {
    return erro('Informe familia_de (código de um produto acabado da mesma família, ex. "HD1-L1I00-001").');
  }
  const { data: modelos, error: eRef } = await admin
    .from("products")
    .select("id, technical_code, type, ncm, prefix_id, family_id, subfamily_id, material_id, finish_id")
    .eq("tenant_id", tenantId)
    .ilike("technical_code", /-\d{3}$/.test(ref) ? ref : `${ref}-%`)
    .order("technical_code", { ascending: true })
    .limit(1);
  if (eRef) return erro("Erro ao ler o produto de referência: " + eRef.message, 500);
  const modelo = modelos?.[0];
  if (!modelo) return erro(`Produto de referência «${ref}» não encontrado.`, 404);
  if (!modelo.prefix_id || !modelo.family_id || !modelo.subfamily_id || !modelo.material_id || !modelo.finish_id) {
    return erro(`O produto ${modelo.technical_code} não tem classificação completa.`, 422);
  }
  const { data: pf } = await admin
    .from("product_prefixes")
    .select("code")
    .eq("id", modelo.prefix_id)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  const prefixo = pf?.code ?? "";
  if (!isCompleteClassificationSuffix(prefixo) || productTypeFromPrefixCode(prefixo) !== "finished") {
    return erro(`${modelo.technical_code} não é produto acabado (prefixo ${prefixo || "?"}).`, 422);
  }
  if (codigo && !codigo.startsWith(String(modelo.technical_code).replace(/-\d{3}$/, "") + "-")) {
    return erro(`codigo ${codigo} não bate com a classificação de ${modelo.technical_code}.`);
  }

  const { data, error } = await admin
    .from("products")
    .insert({
      tenant_id: tenantId,
      code: null,
      technical_code: codigo ?? "",
      name: nome,
      description: descCurta,
      technical_description: descricao,
      ncm: txt(b.ncm) ?? modelo.ncm ?? null,
      unit: unidade,
      type: "finished",
      cost_price: 0,
      selling_price: 0,
      is_active: true,
      use_custom_bdi: false,
      prefix_id: modelo.prefix_id,
      family_id: modelo.family_id,
      subfamily_id: modelo.subfamily_id,
      material_id: modelo.material_id,
      finish_id: modelo.finish_id,
      product_nature: productNatureFromPrefixCode(prefixo),
      default_is_external_labor: false,
      default_work_center_id: null,
      default_labor_cost: null,
    })
    .select("id, technical_code, code, name")
    .single();
  if (error?.code === "23505") return erro("Já existe um produto com este código técnico.", 409);
  if (error || !data) return erro("Erro ao criar produto: " + (error?.message ?? "sem retorno"), 500);
  return { id: data.id, codigo: data.technical_code || data.code || null, nome: data.name, criado: true };
}
