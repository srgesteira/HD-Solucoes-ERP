import { authenticateAgent, comLogDoRobo } from "@/modules/agent/lib/governance";
import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { getCurrentTenantId, isCurrentUserTenantAdmin } from "@/modules/core/lib/tenant";
import {
  buildPayableMovementDescription,
  buildReceivableMovementDescription,
} from "@/modules/finance/lib/financial-movements";
import { todayIsoSaoPaulo } from "@/shared/utils/date";
import { lerFeriados } from "@/modules/agent/lib/feriados";
import { criarCalendario } from "@/modules/agent/lib/relogio";
import { exigirAprovacao } from "@/modules/agent/lib/approvals";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * /api/agent/robos — rotas dos robôs do n8n (Cobrador, Financeiro).
 * Autorização: Bearer AGENT_API_KEY, ou sessão de administrador (para testes).
 *
 * GET  ?acao=pagar-hoje
 *   → contas a pagar reais (sem previsão) em aberto com vencimento até hoje.
 * GET  ?acao=receber-vencidas   (regra do relógio, 05/12/2026)
 *   → contas a receber reais em aberto já vencidas (D+1 em diante), com o nível:
 *     "rascunho" (1–6 d.u. de atraso: HD Central prepara a cobrança no fio da NF, envio com OK do Helder)
 *     "helder"   (7+ d.u.: o Helder decide — ligar, protestar, renegociar).
 *
 * POST { acao: "conciliar", conta?: "C6", dry_run?: boolean,
 *        linhas: [{ data: "AAAA-MM-DD", valor: -123.45, descricao: "PIX ..." }] }
 *   → valor negativo = saída (procura conta a pagar), positivo = entrada (conta a receber).
 *   → só dá baixa quando existe UM único título em aberto com o mesmo valor
 *     (diferença < R$ 0,01) e vencimento entre 10 dias antes e 5 dias depois da data.
 *   → devolve { baixados, sem_par, ambiguos }. Nada é criado; o que não bate fica para o Claude.
 *
 * POST { acao: "lancar_pagar", fornecedor_cnpj?, fornecedor_nome?, descricao, valor, vencimento: "AAAA-MM-DD",
 *        linha_digitavel?, documento?, categoria?, origem?, dry_run?, aprovacao_id? }   (Helder, 08/12/2026)
 *   → boleto/fatura que chegou por e-mail vira conta a pagar REAL (não paga nada).
 *   → fornecedor tem que estar cadastrado (CNPJ ou nome); desconhecido ou CNPJ diferente → 409, fica com o Helder.
 *   → linha digitável (47 dígitos) é conferida: valor e vencimento embutidos têm que bater, senão 409.
 *   → mesma conta (fornecedor + valor, vencimento a até 10 dias, inclusive a do PC) → { ja_existe }, nada é criado.
 *   → fornecedor com histórico de contas: lança direto (matriz: financeiro.lancar_previsao, baixo).
 *     Primeira conta do fornecedor: passa por /aprovacoes (financeiro.lancar_pagar_novo, alto).
 */

type Admin = ReturnType<typeof createSupabaseAdminClient>;

async function resolveTenant(request: NextRequest, admin: Admin): Promise<string | NextResponse> {
  void admin;
  // 05/12/2026: chave legada (com ou sem "Bearer") ou token próprio do robô (hdr_), como nas outras rotas.
  if ((request.headers.get("authorization") ?? "").trim()) {
    const a = await authenticateAgent(request, "robos", { skipWindow: true, skipRateLimit: true });
    return a.ok ? a.tenantId : a.response;
  }
  if (!(await isCurrentUserTenantAdmin())) return apiError("Não autorizado", 401);
  return (await getCurrentTenantId()) ?? apiError("Tenant não encontrado", 403);
}

const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const money = (n: unknown) => Math.round(Number(n ?? 0) * 100) / 100;

async function getHandler(request: NextRequest) {
  const admin = createSupabaseAdminClient();
  const tenant = await resolveTenant(request, admin);
  if (typeof tenant !== "string") return tenant;

  const acao = request.nextUrl.searchParams.get("acao");
  if (acao === "receber-vencidas") return receberVencidas(admin, tenant);
  if (acao !== "pagar-hoje") return apiError("acao inválida (use pagar-hoje ou receber-vencidas)", 400);

  const today = todayIsoSaoPaulo();
  const { data, error } = await admin
    .from("accounts_payable")
    .select("id, description, current_amount, due_date, status")
    .eq("tenant_id", tenant)
    .eq("is_forecast", false)
    .in("status", ["pending", "overdue"])
    .lte("due_date", today)
    .order("due_date", { ascending: true });
  if (error) return apiError("Erro ao ler contas a pagar: " + error.message, 500);

  // Boletos que o Helder combinou de emitir até hoje (nota "Boleto: emitir em AAAA-MM-DD" na conta a receber).
  const { data: recs } = await admin
    .from("receivables")
    .select("id, client_name, description, current_amount, due_date, notes")
    .eq("tenant_id", tenant)
    .eq("is_forecast", false)
    .in("status", ["pending", "partial", "overdue"])
    .ilike("notes", "%Boleto: emitir em%");
  const boletos = (recs ?? [])
    .map((r) => ({ r, quando: /Boleto: emitir em (\d{4}-\d{2}-\d{2})/.exec(String(r.notes ?? ""))?.[1] ?? "" }))
    .filter((x) => x.quando && x.quando <= today)
    .map(({ r, quando }) => ({
      id: r.id,
      cliente: r.client_name,
      descricao: r.description,
      valor: money(r.current_amount),
      vencimento: r.due_date,
      emitir_em: quando,
    }));

  return apiOk({
    hoje: today,
    boletos,
    itens: (data ?? []).map((p) => ({
      id: p.id,
      descricao: p.description,
      valor: money(p.current_amount),
      vencimento: p.due_date,
      atrasado: String(p.due_date) < today,
    })),
  });
}

async function receberVencidas(admin: Admin, tenant: string) {
  const today = todayIsoSaoPaulo();
  const db = asUntypedAdmin(admin);
  const cal = criarCalendario(await lerFeriados(db));
  const { data, error } = await admin
    .from("receivables")
    .select("id, client_name, document_number, description, current_amount, due_date, status, sales_order_id")
    .eq("tenant_id", tenant)
    .eq("is_forecast", false)
    .in("status", ["pending", "partial", "overdue"])
    .lt("due_date", today)
    .order("due_date", { ascending: true });
  if (error) return apiError("Erro ao ler contas a receber: " + error.message, 500);
  const itens = (data ?? []).map((r) => {
    const atraso = cal.uteisEntre(String(r.due_date), today);
    return {
      id: r.id,
      cliente: r.client_name,
      documento: r.document_number,
      descricao: r.description,
      valor: money(r.current_amount),
      vencimento: r.due_date,
      atraso_uteis: atraso,
      nivel: atraso >= 7 ? "helder" : "rascunho",
      dedupe_key: `cobrador:receber:${r.id}:${atraso >= 7 ? "helder" : "rascunho"}`,
    };
  });
  return apiOk({ hoje: today, total: itens.length, valor: money(itens.reduce((s, x) => s + x.valor, 0)), itens });
}

type Linha = { data: string; valor: number; descricao?: string };

/**
 * Linha digitável de boleto bancário (47 dígitos): campo 5 = fator de vencimento (4) + valor (10).
 * Fator: ciclo novo da FEBRABAN, 1000 = 22/02/2025 (vale até 2049). Fator 0 = sem vencimento.
 */
function lerLinhaDigitavel(linha: string): { valor: number; vencimento: string | null } | null {
  const d = linha.replace(/\D/g, "");
  if (d.length !== 47) return null;
  const fator = Number(d.slice(33, 37));
  const valor = Number(d.slice(37, 47)) / 100;
  const vencimento =
    fator >= 1000 ? new Date(Date.UTC(2025, 1, 22) + (fator - 1000) * 86_400_000).toISOString().slice(0, 10) : null;
  return { valor, vencimento };
}

const soDigitos = (s: unknown) => String(s ?? "").replace(/\D/g, "");

async function lancarPagar(request: NextRequest, admin: Admin, tenant: string, b: Record<string, unknown>) {
  const db = asUntypedAdmin(admin);
  const valor = money(b.valor);
  const venc = String(b.vencimento ?? "").trim();
  const descricao = String(b.descricao ?? "").trim().slice(0, 500);
  if (!(valor > 0)) return apiError("Informe valor (> 0).", 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(venc)) return apiError("Informe vencimento: AAAA-MM-DD.", 400);
  if (!descricao) return apiError("Informe descricao.", 400);

  // 1) Conferência da linha digitável (protege contra boleto adulterado ou leitura errada do PDF).
  const linha = String(b.linha_digitavel ?? "").trim();
  if (linha) {
    const l = lerLinhaDigitavel(linha);
    if (!l) return apiError("linha_digitavel inválida (boleto bancário tem 47 dígitos).", 400);
    if (l.valor > 0 && Math.abs(l.valor - valor) >= 0.01)
      return apiError(`Valor do boleto (R$ ${l.valor.toFixed(2)}) não bate com o informado (R$ ${valor.toFixed(2)}). Não lancei.`, 409);
    if (l.vencimento && l.vencimento !== venc)
      return apiError(`Vencimento do boleto (${l.vencimento}) não bate com o informado (${venc}). Não lancei.`, 409);
  }

  // 2) Fornecedor: só cadastrado. Desconhecido ou CNPJ divergente → Helder (pode ser boleto falso).
  const cnpj = soDigitos(b.fornecedor_cnpj);
  const nome = String(b.fornecedor_nome ?? "").trim().slice(0, 120);
  if (!cnpj && !nome) return apiError("Informe fornecedor_cnpj ou fornecedor_nome.", 400);
  const { data: fs, error: ef } = await db.from("suppliers").select("id, name, document").eq("tenant_id", tenant).eq("is_active", true);
  if (ef) return apiError(ef.message, 500);
  const lista = (fs ?? []) as Array<{ id: string; name: string; document: string | null }>;
  const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
  let forn = cnpj ? lista.find((f) => soDigitos(f.document) === cnpj) : undefined;
  if (!forn && nome) {
    const n = norm(nome);
    forn = lista.find((f) => norm(f.name) === n) ?? lista.find((f) => norm(f.name).startsWith(n) || n.startsWith(norm(f.name)));
  }
  // Fornecedor desconhecido: com CNPJ + nome vai para /aprovacoes; aprovado, o ERP cadastra e lança.
  const SEM_ID = "00000000-0000-0000-0000-000000000000";
  const cadastrarNovo = !forn;
  if (!forn) {
    if (cnpj.length !== 14 || !nome)
      return apiError(`Fornecedor ${nome || cnpj} não está cadastrado. Para cadastrar com OK do Helder, informe fornecedor_cnpj (14 dígitos) e fornecedor_nome.`, 409, { fornecedor_desconhecido: true });
    forn = { id: SEM_ID, name: nome, document: cnpj };
  }
  if (cnpj && soDigitos(forn.document) && soDigitos(forn.document) !== cnpj)
    return apiError(`CNPJ do boleto (${cnpj}) é diferente do cadastro de ${forn.name}. Não lancei.`, 409, { cnpj_divergente: true });

  // 3) Duplicado: mesmo fornecedor + valor com vencimento até 10 dias de distância
  //    (pega também a conta que já nasceu do PC, inclusive a previsão, com vencimento estimado).
  const { data: dups } = await db
    .from("accounts_payable")
    .select("id, description, due_date, original_amount, current_amount, status, is_forecast, purchase_order_id")
    .eq("tenant_id", tenant)
    .eq("supplier_id", forn.id)
    .gte("due_date", addDays(venc, -10))
    .lte("due_date", addDays(venc, 10))
    .neq("status", "cancelled");
  const igual = ((dups ?? []) as Array<{ original_amount: number; current_amount: number }>).find(
    (d) => Math.abs(Number(d.original_amount) - valor) < 0.01 || Math.abs(Number(d.current_amount) - valor) < 0.01
  );
  if (igual) return apiOk({ ja_existe: true, conta: igual });

  // 4) Categoria: a informada, senão a última usada para o fornecedor.
  const { data: ult } = await db
    .from("accounts_payable")
    .select("category")
    .eq("tenant_id", tenant)
    .eq("supplier_id", forn.id)
    .order("created_at", { ascending: false })
    .limit(1);
  const anterior = ((ult ?? []) as Array<{ category: string | null }>)[0];
  const categoria = String(b.categoria ?? "").trim().slice(0, 200) || anterior?.category || "Despesas administrativas";

  const hoje = todayIsoSaoPaulo();
  const documento = String(b.documento ?? "").trim().slice(0, 120);
  const origem = String(b.origem ?? "").trim().slice(0, 200);
  const notes = [
    `Lançado pelo robô Financeiro em ${hoje}.`,
    documento ? `Documento: ${documento}` : "",
    linha ? `Linha digitável: ${linha}` : "",
    origem ? `Origem: ${origem}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const conta = { fornecedor: forn.name, descricao, categoria, valor, vencimento: venc, fornecedor_novo: !anterior, cadastrar_fornecedor: cadastrarNovo };

  if (b.dry_run === true) return apiOk({ dry_run: true, lancaria: conta, notes });

  // 5) Primeira conta do fornecedor → OK do Helder pela fila.
  if (!anterior) {
    const aprov = await exigirAprovacao(request, tenant, "financeiro", b.aprovacao_id, {
      acao: "financeiro.lancar_pagar_novo",
      chave: `pagar:${cadastrarNovo ? `novo:${cnpj}` : forn.id}:${venc}:${valor.toFixed(2)}`,
      resumo: `Conta a pagar (1ª deste fornecedor${cadastrarNovo ? `, NÃO cadastrado — CNPJ ${cnpj}` : ""}) — ${forn.name} · R$ ${valor.toFixed(2)} · vence ${venc} · ${descricao}`.slice(0, 300),
      dados: { ...conta, documento, origem },
      origem: origem || null,
    });
    if (!aprov.ok) return aprov.response;
  }

  if (cadastrarNovo) {
    const doc = cnpj.replace(/^(d{2})(d{3})(d{3})(d{4})(d{2})$/, "$1.$2.$3/$4-$5");
    const base = norm(nome).replace(/ /g, "-").slice(0, 20) || "FORN";
    let novoId: string | null = null;
    for (let i = 0; i < 5 && !novoId; i++) {
      const { data: novo, error: en } = await db
        .from("suppliers")
        .insert({ tenant_id: tenant, code: i ? `${base}-${i + 1}` : base, name: nome, document: doc, is_active: true, notes: `Cadastrado pelo robô Financeiro (boleto aprovado pelo Helder em ${hoje}).` })
        .select("id")
        .single();
      if (novo) novoId = (novo as { id: string }).id;
      else if (en?.code !== "23505") return apiError("Erro ao cadastrar fornecedor: " + (en?.message ?? ""), 500);
    }
    if (!novoId) return apiError("Não consegui gerar código para o fornecedor.", 500);
    forn = { ...forn, id: novoId };
  }

  const { data, error } = await admin
    .from("accounts_payable")
    .insert({
      tenant_id: tenant,
      description: descricao,
      category: categoria,
      supplier_id: forn.id,
      original_amount: valor,
      current_amount: valor,
      due_date: venc,
      notes,
      status: "pending",
      source_kind: "manual",
      amount_locked: false,
    })
    .select("id, description, category, due_date, original_amount, status")
    .single();
  if (error) return apiError("Erro ao lançar: " + error.message, 500);
  return apiOk({ lancado: true, conta: data, fornecedor: forn.name }, 201);
}

async function postHandler(request: NextRequest) {
  const admin = createSupabaseAdminClient();
  const tenant = await resolveTenant(request, admin);
  if (typeof tenant !== "string") return tenant;

  let body: { acao?: string; conta?: string; dry_run?: boolean; linhas?: Linha[] };
  try {
    body = await request.json();
  } catch {
    return apiError("JSON inválido", 400);
  }
  if (body.acao === "boleto") {
    // { acao:"boleto", pv:"PV-2026-0011" | "11", emitir_em?: "AAAA-MM-DD", emitido?: true }
    const b = body as unknown as { pv?: string; emitir_em?: string; emitido?: boolean };
    const num = String(b.pv ?? "").match(/(\d+)\D*$/)?.[1] ?? "";
    if (!num) return apiError("Informe pv.", 400);
    const { data: sos } = await admin.from("sales_orders").select("id, order_number").eq("tenant_id", tenant).ilike("order_number", `%${num.replace(/^0+/, "") || "0"}`);
    const so = (sos ?? []).find((s) => Number(String(s.order_number).split("-").pop()) === Number(num));
    if (!so) return apiError(`PV ${b.pv} não encontrado.`, 404);
    const { data: recs, error: er } = await admin
      .from("receivables")
      .select("id, notes")
      .eq("tenant_id", tenant)
      .eq("sales_order_id", so.id)
      .eq("is_forecast", false)
      .in("status", ["pending", "partial", "overdue"]);
    if (er) return apiError(er.message, 500);
    const hoje = todayIsoSaoPaulo();
    const linha = b.emitido
      ? `Boleto: emitido em ${hoje}`
      : /^\d{4}-\d{2}-\d{2}$/.test(String(b.emitir_em ?? ""))
        ? `Boleto: emitir em ${b.emitir_em}`
        : null;
    if (!linha) return apiError("Informe emitir_em (AAAA-MM-DD) ou emitido:true.", 400);
    for (const r of recs ?? []) {
      const base = String(r.notes ?? "")
        .split("\n")
        .filter((l) => !/^Boleto: /.test(l.trim()))
        .join("\n")
        .trim();
      await admin.from("receivables").update({ notes: (base ? base + "\n" : "") + linha }).eq("id", r.id).eq("tenant_id", tenant);
    }
    return apiOk({ pv: so.order_number, parcelas: (recs ?? []).length, nota: linha });
  }

  if (body.acao === "lancar_pagar") return lancarPagar(request, admin, tenant, body as unknown as Record<string, unknown>);

  if (body.acao !== "conciliar") return apiError("acao inválida (use conciliar, boleto ou lancar_pagar)", 400);
  const linhas = Array.isArray(body.linhas) ? body.linhas : [];
  if (!linhas.length) return apiError("linhas vazias", 400);
  if (linhas.length > 500) return apiError("no máximo 500 linhas por vez", 400);

  const dry = body.dry_run === true;
  const conta = String(body.conta ?? "").slice(0, 20);
  const rpc = asUntypedAdmin(admin);

  const baixados: unknown[] = [];
  const sem_par: unknown[] = [];
  const ambiguos: unknown[] = [];
  const usados = new Set<string>();
  const ja_conciliados: unknown[] = [];

  // Movimentos já lançados no ERP no período do extrato (para não perguntar de novo o que já foi baixado).
  const datas = linhas.map((l) => String(l?.data ?? "").slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  type Mov = { id: string; direction: string; amount: number; movement_date: string; description: string };
  let movs: Mov[] = [];
  if (datas.length) {
    const { data: mv } = await rpc
      .from("financial_movements")
      .select("id, direction, amount, movement_date, description")
      .eq("tenant_id", tenant)
      .gte("movement_date", addDays(datas[0], -5))
      .lte("movement_date", addDays(datas[datas.length - 1], 5));
    movs = (mv ?? []) as Mov[];
  }
  const movUsados = new Set<string>();
  const dist = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;
  const jaLancado = (data: string, valor: number): string | null => {
    const dir = valor < 0 ? "out" : "in";
    const abs = Math.abs(valor);
    const um = movs
      .filter((m) => !movUsados.has(m.id) && m.direction === dir && Math.abs(money(m.amount) - abs) < 0.01 && dist(m.movement_date, data) <= 5)
      .sort((a, b) => dist(a.movement_date, data) - dist(b.movement_date, data))[0];
    if (um) {
      movUsados.add(um.id);
      return um.description;
    }
    // Boletos/créditos do mesmo dia somados num lançamento só do banco.
    for (const delta of [0, 1, -1]) {
      const dia = addDays(data, delta);
      const doDia = movs.filter((m) => !movUsados.has(m.id) && m.direction === dir && m.movement_date === dia);
      if (doDia.length > 1 && Math.abs(money(doDia.reduce((s, m) => s + Number(m.amount), 0)) - abs) < 0.01) {
        doDia.forEach((m) => movUsados.add(m.id));
        return doDia.map((m) => m.description).join(" + ").slice(0, 200);
      }
    }
    return null;
  };

  for (const l of linhas) {
    const data = String(l?.data ?? "").slice(0, 10);
    const valor = money(l?.valor);
    const descricao = String(l?.descricao ?? "").slice(0, 120);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || !valor) {
      sem_par.push({ data, valor, descricao, motivo: "linha inválida" });
      continue;
    }
    const abs = Math.abs(valor);
    const de = addDays(data, -10);
    const ate = addDays(data, 5);

    if (valor < 0) {
      const { data: cands, error } = await admin
        .from("accounts_payable")
        .select("id, description, current_amount, due_date, purchase_order_id")
        .eq("tenant_id", tenant)
        .eq("is_forecast", false)
        .in("status", ["pending", "overdue"])
        .gte("due_date", de)
        .lte("due_date", ate);
      if (error) return apiError("Erro ao ler contas a pagar: " + error.message, 500);
      const iguais = (cands ?? []).filter(
        (c) => !usados.has(c.id) && Math.abs(money(c.current_amount) - abs) < 0.01
      );
      if (iguais.length === 0) {
        const ja = jaLancado(data, valor);
        if (ja) ja_conciliados.push({ data, valor, descricao, no_erp: ja });
        else sem_par.push({ data, valor, descricao });
        continue;
      }
      if (iguais.length > 1) {
        ambiguos.push({ data, valor, descricao, titulos: iguais.map((c) => c.description) });
        continue;
      }
      const t = iguais[0];
      usados.add(t.id);
      if (!dry) {
        const { error: e } = await rpc.rpc("fn_settle_payable", {
          p_tenant_id: tenant,
          p_payable_id: t.id,
          p_amount: abs,
          p_payment_date: data,
          p_description: buildPayableMovementDescription(String(t.description ?? "")),
          p_reference_id: t.purchase_order_id,
          p_created_by: null,
        });
        if (e) {
          sem_par.push({ data, valor, descricao, motivo: "erro na baixa: " + e.message });
          continue;
        }
        await admin
          .from("accounts_payable")
          .update({ payment_date: data })
          .eq("id", t.id)
          .eq("tenant_id", tenant)
          .eq("status", "paid");
      }
      baixados.push({ tipo: "pagar", data, valor, extrato: descricao, titulo: t.description, conta });
    } else {
      const { data: cands, error } = await admin
        .from("receivables")
        .select("id, description, client_name, current_amount, paid_amount, due_date, sales_order_id")
        .eq("tenant_id", tenant)
        .eq("is_forecast", false)
        .in("status", ["pending", "partial", "overdue"])
        .gte("due_date", de)
        .lte("due_date", ate);
      if (error) return apiError("Erro ao ler contas a receber: " + error.message, 500);
      const iguais = (cands ?? []).filter(
        (c) =>
          !usados.has(c.id) &&
          Math.abs(money(Number(c.current_amount ?? 0) - Number(c.paid_amount ?? 0)) - abs) < 0.01
      );
      if (iguais.length === 0) {
        const ja = jaLancado(data, valor);
        if (ja) ja_conciliados.push({ data, valor, descricao, no_erp: ja });
        else sem_par.push({ data, valor, descricao });
        continue;
      }
      if (iguais.length > 1) {
        ambiguos.push({
          data,
          valor,
          descricao,
          titulos: iguais.map((c) => `${c.client_name ?? ""} ${c.description ?? ""}`.trim()),
        });
        continue;
      }
      const t = iguais[0];
      usados.add(t.id);
      if (!dry) {
        const { error: e } = await rpc.rpc("fn_settle_receivable", {
          p_tenant_id: tenant,
          p_receivable_id: t.id,
          p_amount: abs,
          p_interest_adjustment: 0,
          p_discount_adjustment: 0,
          p_payment_date: data,
          p_description: buildReceivableMovementDescription(t.description, t.client_name),
          p_reference_id: t.sales_order_id,
          p_created_by: null,
        });
        if (e) {
          sem_par.push({ data, valor, descricao, motivo: "erro na baixa: " + e.message });
          continue;
        }
      }
      baixados.push({
        tipo: "receber",
        data,
        valor,
        extrato: descricao,
        titulo: `${t.client_name ?? ""} ${t.description ?? ""}`.trim(),
        conta,
      });
    }
  }

  return apiOk({ dry_run: dry, baixados, sem_par, ambiguos, ja_conciliados });
}

export const GET = comLogDoRobo("robos", (r) => (r.method === "GET" ? "cobrador" : "financeiro"), getHandler);
export const POST = comLogDoRobo("robos", (r) => (r.method === "GET" ? "cobrador" : "financeiro"), postHandler);
