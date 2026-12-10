import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import {
  insertQuoteItemsFromLines,
  nextQuoteNumber,
  replaceQuoteItemsFromLines,
} from "@/modules/vendas/lib/sales/sales-flow";
import {
  refreshQuoteHeaderTotals,
  resolveQuoteItemsFromPayload,
} from "@/modules/vendas/lib/sales/quote-items-resolve";
import { fetchCustomerForTenant } from "@/modules/vendas/lib/sales/quote-customer";
import { parseQuoteHeaderFromBody, quoteHeaderToInsert } from "@/modules/vendas/lib/sales/quote-payload";
import { quoteStatusAllowsContentEdit } from "@/modules/vendas/lib/sales/quote-access";
import {
  confidentialPricingErrorMessage,
  findConfidentialPricingText,
} from "@/modules/vendas/lib/sales/quote-confidential-guard";

/**
 * Criação/edição de orçamento pela HD Central (chave dos robôs).
 * Mesma lógica da tela (POST /api/sales/quotes): número ORC-AAAA-NNNN, itens com produto acabado,
 * totais recalculados, status "draft". Só preço de venda: custo/fator/markup vindos do robô são
 * recusados, e textos que citam fator/custo/margem também (regra do Helder).
 */

type Admin = SupabaseClient<Database>;
type Erro = { erro: string; status: number };
const erro = (m: string, status = 400): Erro => ({ erro: m, status });
export const ehErro = (x: unknown): x is Erro => !!x && typeof x === "object" && "erro" in x;

/** Campos que o robô não pode mandar: o orçamento só leva preço de venda. */
const CAMPOS_PROIBIDOS = [
  "markup_percent",
  "markup",
  "fator",
  "custo",
  "cost",
  "cost_price",
  "custo_unitario",
  "margem",
];

function proibidos(o: Record<string, unknown>, onde: string): string | null {
  for (const k of Object.keys(o)) {
    if (CAMPOS_PROIBIDOS.includes(k.toLowerCase())) {
      return `${onde}: campo "${k}" não é aceito — o orçamento só leva preço de venda (custo e fator nunca vão ao cliente).`;
    }
  }
  return null;
}

const txt = (v: unknown): string | null => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s || null;
};
const soDigitos = (v: unknown) => String(v ?? "").replace(/\D/g, "");

type ClienteIn = {
  nome?: unknown;
  cnpj?: unknown;
  contato?: unknown;
  telefone?: unknown;
  email?: unknown;
  cidade?: unknown;
  uf?: unknown;
};

/** Acha o cliente por id, CNPJ/CPF, telefone ou nome; se não houver, cria o cadastro mínimo. */
export async function resolverCliente(
  admin: Admin,
  tenantId: string,
  b: Record<string, unknown>
): Promise<{ id: string; nome: string; criado: boolean; email: string | null } | Erro> {
  const cid = txt(b.cliente_id);
  if (cid) {
    const c = await fetchCustomerForTenant(admin, tenantId, cid);
    if (!c) return erro("cliente_id inválido ou inativo");
    return { id: c.id, nome: c.name, criado: false, email: c.email };
  }
  const c = (b.cliente && typeof b.cliente === "object" ? b.cliente : null) as ClienteIn | null;
  if (!c) return erro("Informe cliente_id ou cliente:{nome,...}");
  const nome = txt(c.nome);
  const doc = soDigitos(c.cnpj);
  const fone = soDigitos(c.telefone);

  const { data: todos, error } = await admin
    .from("customers")
    .select("id, name, document, phone, email, is_active")
    .eq("tenant_id", tenantId)
    .limit(5000);
  if (error) return erro("Erro ao buscar clientes: " + error.message, 500);
  const ativos = (todos ?? []).filter((x) => x.is_active !== false);
  const norm = (s: string) =>
    s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
  const achado =
    (doc.length >= 11 && ativos.find((x) => soDigitos(x.document) === doc)) ||
    (fone.length >= 10 && ativos.find((x) => soDigitos(x.phone).endsWith(fone.slice(-10)))) ||
    (nome && ativos.find((x) => norm(x.name) === norm(nome))) ||
    null;
  if (achado) return { id: achado.id, nome: achado.name, criado: false, email: achado.email ?? null };

  if (!nome) return erro("Cliente não encontrado: para cadastrar, informe cliente.nome");
  const cidade = txt(c.cidade);
  const uf = txt(c.uf);
  const contato = txt(c.contato);
  const { data: novo, error: insErr } = await admin
    .from("customers")
    .insert({
      tenant_id: tenantId,
      name: nome,
      document: doc || null,
      email: txt(c.email),
      phone: txt(c.telefone),
      address: cidade || uf ? [cidade, uf].filter(Boolean).join(" - ") : null,
      is_active: true,
      notes: ["Cadastro mínimo criado pela HD Central (orçamento)", contato ? `Contato: ${contato}` : null]
        .filter(Boolean)
        .join(" · "),
    })
    .select("id, name, email")
    .single();
  if (insErr?.code === "23505") return erro("Já existe um cliente com este nome (inativo?) — informe cliente_id.", 409);
  if (insErr || !novo) return erro("Erro ao cadastrar cliente: " + (insErr?.message ?? "?"), 500);
  return { id: novo.id, nome: novo.name, criado: true, email: novo.email ?? null };
}

/** Itens do robô → payload da tela. Exige produto acabado (produto_id ou produto_codigo). */
async function itensParaPayload(
  admin: Admin,
  tenantId: string,
  itens: unknown
): Promise<Array<Record<string, unknown>> | Erro> {
  if (!Array.isArray(itens) || !itens.length) return erro("Informe itens:[{descricao, quantidade, preco_unitario, produto_id|produto_codigo}]");
  const out: Array<Record<string, unknown>> = [];
  for (const [i, raw] of itens.entries()) {
    if (!raw || typeof raw !== "object") return erro(`Item ${i + 1}: formato inválido`);
    const r = raw as Record<string, unknown>;
    const p = proibidos(r, `Item ${i + 1}`);
    if (p) return erro(p);
    let produto = txt(r.produto_id);
    const codigo = txt(r.produto_codigo);
    if (!produto && codigo) {
      const { data } = await admin
        .from("products")
        .select("id")
        .eq("tenant_id", tenantId)
        .or(`code.eq.${codigo},technical_code.eq.${codigo}`)
        .limit(2);
      if (!data?.length) return erro(`Item ${i + 1}: produto "${codigo}" não encontrado`);
      if (data.length > 1) return erro(`Item ${i + 1}: código "${codigo}" ambíguo — use produto_id`);
      produto = data[0]!.id;
    }
    if (!produto) return erro(`Item ${i + 1}: informe produto_id ou produto_codigo (produto acabado; ver GET ?produtos=texto)`);
    const preco = r.preco_unitario;
    if (preco === undefined || preco === null || preco === "") return erro(`Item ${i + 1}: preco_unitario é obrigatório (preço de venda)`);
    out.push({
      product_id: produto,
      quantity: r.quantidade,
      unit_price: preco,
      ...(txt(r.unidade) ? { unit: txt(r.unidade) } : {}),
      ...(txt(r.descricao) ? { description: txt(r.descricao) } : {}),
      ...(txt(r.observacao) ? { client_notes: txt(r.observacao) } : {}),
      ...(r.mostrar_descricao_produto === true ? { show_product_description: true } : {}),
      ...(txt(r.uso) ? { usage_type: txt(r.uso) } : {}),
    });
  }
  return out;
}

function guardaTextos(notes: string | null, itens: Array<Record<string, unknown>>): Erro | null {
  const hits = findConfidentialPricingText({
    notes,
    items: itens.map((it, idx) => ({
      description: (it.description as string) ?? null,
      client_notes: (it.client_notes as string) ?? null,
      line_number: idx + 1,
    })),
  });
  return hits.length ? erro(confidentialPricingErrorMessage(hits), 422) : null;
}

export async function criarOrcamento(admin: Admin, tenantId: string, b: Record<string, unknown>) {
  const p = proibidos(b, "Orçamento");
  if (p) return erro(p);
  const cli = await resolverCliente(admin, tenantId, b);
  if (ehErro(cli)) return cli;
  const itensPayload = await itensParaPayload(admin, tenantId, b.itens);
  if (ehErro(itensPayload)) return itensPayload;
  const notes = txt(b.observacoes);
  const g = guardaTextos(notes, itensPayload);
  if (g) return g;

  const resolved = await resolveQuoteItemsFromPayload(admin, tenantId, itensPayload);
  if (!resolved.ok) return erro(resolved.message);

  const corpo: Record<string, unknown> = {
    customer_id: cli.id,
    client_email: txt(b.email_cliente) ?? cli.email ?? null,
    notes,
    ...(b.validade_dias !== undefined ? { validity_days: b.validade_dias } : {}),
    ...(b.prazo_entrega_dias_uteis !== undefined ? { delivery_business_days: b.prazo_entrega_dias_uteis } : {}),
    ...(b.prazo_entrega !== undefined ? { delivery_business_days: b.prazo_entrega } : {}),
    ...(txt(b.condicao_pagamento) ? { payment_terms: txt(b.condicao_pagamento) } : {}),
    ...(txt(b.frete) ? { shipping_type: txt(b.frete) } : {}),
    ...(b.valor_frete !== undefined ? { freight_cost: b.valor_frete } : {}),
  };
  const header = parseQuoteHeaderFromBody(corpo, cli.nome);
  if (!header.ok) return erro(header.message);

  const quote_number = await nextQuoteNumber(admin, tenantId);
  const insertRow = quoteHeaderToInsert(header.data, {
    tenant_id: tenantId,
    quote_number,
    status: "draft",
    created_by: null,
  });
  const { data: row, error } = await admin.from("quotes").insert(insertRow).select("id, quote_number").single();
  if (error?.code === "23505") return erro("Número do orçamento já existe — tente de novo", 409);
  if (error || !row) return erro("Erro ao criar orçamento: " + (error?.message ?? "?"), 500);

  const ins = await insertQuoteItemsFromLines(admin, tenantId, row.id, resolved.lines);
  if (ins.error) {
    await admin.from("quotes").delete().eq("id", row.id).eq("tenant_id", tenantId);
    return erro("Erro ao gravar itens: " + ins.error, 500);
  }
  await refreshQuoteHeaderTotals(admin, row.id, tenantId);
  const { data: full } = await admin.from("quotes").select("total, status, valid_until").eq("id", row.id).maybeSingle();
  return {
    id: row.id,
    numero: row.quote_number,
    status: full?.status ?? "draft",
    total: full?.total ?? null,
    validade: full?.valid_until ?? null,
    cliente: { id: cli.id, nome: cli.nome, criado: cli.criado },
    itens: resolved.lines.length,
  };
}

/** Substitui itens e/ou observações de um orçamento em rascunho/revisão. */
export async function editarOrcamento(
  admin: Admin,
  tenantId: string,
  quote: { id: string; status?: string | null; notes?: string | null; quote_number?: string | null },
  b: Record<string, unknown>
) {
  const p = proibidos(b, "Orçamento");
  if (p) return erro(p);
  if (!quoteStatusAllowsContentEdit(String(quote.status ?? ""))) {
    return erro(`Orçamento em "${quote.status}": só rascunho/revisão pode ser editado.`, 409);
  }
  const notes = b.observacoes !== undefined ? txt(b.observacoes) : (quote.notes ?? null);
  let itensPayload: Array<Record<string, unknown>> = [];
  if (b.itens !== undefined) {
    const r = await itensParaPayload(admin, tenantId, b.itens);
    if (ehErro(r)) return r;
    itensPayload = r;
  }
  const g = guardaTextos(notes, itensPayload);
  if (g) return g;
  if (b.observacoes !== undefined) {
    const { error } = await admin.from("quotes").update({ notes }).eq("id", quote.id).eq("tenant_id", tenantId);
    if (error) return erro("Erro ao gravar observações: " + error.message, 500);
  }
  if (itensPayload.length) {
    const resolved = await resolveQuoteItemsFromPayload(admin, tenantId, itensPayload);
    if (!resolved.ok) return erro(resolved.message);
    const rep = await replaceQuoteItemsFromLines(admin, tenantId, quote.id, resolved.lines);
    if (rep.error) return erro("Erro ao atualizar itens: " + rep.error, 500);
    await refreshQuoteHeaderTotals(admin, quote.id, tenantId);
  }
  const { data: full } = await admin.from("quotes").select("total, status").eq("id", quote.id).maybeSingle();
  return { id: quote.id, numero: quote.quote_number ?? null, status: full?.status ?? null, total: full?.total ?? null };
}

/** Busca de produtos acabados (sem custo) para montar os itens. */
export async function buscarProdutos(admin: Admin, tenantId: string, texto: string) {
  const t = texto.replace(/[,%()]/g, " ").trim();
  if (!t) return erro("Informe produtos=<texto>");
  const { data, error } = await admin
    .from("products")
    .select("id, code, technical_code, name, unit, type")
    .eq("tenant_id", tenantId)
    .or(`name.ilike.%${t}%,code.ilike.%${t}%,technical_code.ilike.%${t}%`)
    .limit(30);
  if (error) return erro("Erro ao buscar produtos: " + error.message, 500);
  return {
    produtos: (data ?? []).map((p) => ({
      id: p.id,
      codigo: p.technical_code || p.code || null,
      nome: p.name,
      unidade: p.unit,
      tipo: p.type,
    })),
  };
}

/** Busca de clientes (id, nome, documento, e-mail, telefone). */
export async function buscarClientes(admin: Admin, tenantId: string, texto: string) {
  const t = texto.replace(/[,%()]/g, " ").trim();
  if (!t) return erro("Informe clientes=<texto>");
  const { data, error } = await admin
    .from("customers")
    .select("id, name, document, email, phone, is_active")
    .eq("tenant_id", tenantId)
    .or(`name.ilike.%${t}%,document.ilike.%${t}%,email.ilike.%${t}%,phone.ilike.%${t}%`)
    .limit(30);
  if (error) return erro("Erro ao buscar clientes: " + error.message, 500);
  return {
    clientes: (data ?? []).map((c) => ({
      id: c.id,
      nome: c.name,
      documento: c.document,
      email: c.email,
      telefone: c.phone,
      ativo: c.is_active !== false,
    })),
  };
}
