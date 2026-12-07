import type { UntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { lerFeriados } from "@/modules/agent/lib/feriados";
import { MODELOS_APROVADOS, followupInicio } from "@/modules/agent/lib/followup-modelos";

/**
 * Regra do relógio (Plano SOL — "ciclo fechado", OK do Helder 04/12/2026).
 *
 * Todo item aberto do ciclo tem DONO + PRÓXIMO PASSO + VENCE EM.
 *  - Se o item já tem isso registrado (relogio_itens, próxima ação do CRM, plano do PCP, previsão do PC,
 *    vencimento do título), vale o registrado.
 *  - Se não tem, o ERP aplica o prazo padrão da etapa e o item conta em "sem relógio" (meta: zero).
 * Leads do CRM ficam fora por enquanto (decisão do Helder, 04/12).
 *
 * Só leitura: quem age no vencimento são os robôs (PCP 7h30, Auditor 8h, Cobrador) e a HD Central.
 */

export type Etapa =
  | "cotacao"
  | "orcamento"
  | "pv"
  | "pc"
  | "requisicao"
  | "producao"
  | "expedicao"
  | "nf"
  | "receber"
  | "pagar"
  | "evento";

export const ETAPAS: Etapa[] = [
  "cotacao",
  "orcamento",
  "pv",
  "pc",
  "requisicao",
  "producao",
  "expedicao",
  "nf",
  "receber",
  "pagar",
  "evento",
];

/** Donos possíveis: robô (slug), "helder" ou "terceiro" (esperando cliente/fornecedor). */
export type ItemRelogio = {
  etapa: Etapa;
  ref: string;
  titulo: string;
  valor: number | null;
  dono: string;
  passo: string;
  vence_em: string;
  /** dias úteis de atraso (0 = vence hoje; negativo = ainda não venceu) */
  atraso_uteis: number;
  vencido: boolean;
  /** true quando nada estava registrado e o prazo é o padrão da etapa */
  sem_relogio: boolean;
  origem: "registrado" | "padrao";
};

export type Relogio = {
  hoje: string;
  por_etapa: Record<Etapa, { abertos: number; vencidos: number; sem_relogio: number }>;
  sem_relogio: number;
  vencidos: ItemRelogio[];
  itens: ItemRelogio[];
  /** PVs prontos para faturar (gatilho do Faturista) */
  faturar: Array<{ pv: string; cliente: string | null; total: number | null; motivo: string }>;
};

/** Prazos padrão por etapa, em dias úteis (proposta aprovada 04/12). */
export const PRAZO = {
  cotacao: 3,
  orcamento_toque: 5,
  pv_planejar: 1,
  pc_rascunho: 1,
  pc_confirmar: 2,
  /** PC recebido sem NF: cobrar a nota do fornecedor após 7 d.u. (Helder, 07/12). */
  pc_aguardando_nf: 7,
  requisicao_antecedencia: 5,
  requisicao_comprar: 1,
  expedido_entregue: 3,
  nf_tipo: 1,
  evento_medio: 1,
  evento_aguardando: 2,
} as const;

/** Orçamentos que nunca entram em follow-up automático (regras do COHD-contexto). */
export const ORCAMENTOS_FORA_DO_FOLLOWUP = new Set(["ORC-2026-0525"]);

const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export function criarCalendario(feriados: ReadonlySet<string>) {
  const util = (iso: string) => {
    const w = new Date(`${iso}T12:00:00Z`).getUTCDay();
    return w !== 0 && w !== 6 && !feriados.has(iso);
  };
  /** soma n dias úteis a uma data (n ≥ 0) */
  const somaUteis = (iso: string, n: number) => {
    let d = iso.slice(0, 10);
    let k = 0;
    while (k < n) {
      d = addDays(d, 1);
      if (util(d)) k++;
    }
    return d;
  };
  /** subtrai n dias úteis */
  const subUteis = (iso: string, n: number) => {
    let d = iso.slice(0, 10);
    let k = 0;
    while (k < n) {
      d = addDays(d, -1);
      if (util(d)) k++;
    }
    return d;
  };
  /** dias úteis de `de` (exclusive) até `ate` (inclusive); negativo se ate < de */
  const uteisEntre = (de: string, ate: string) => {
    if (ate === de) return 0;
    const s = ate > de ? 1 : -1;
    let n = 0;
    let d = de;
    while (d !== ate) {
      d = addDays(d, s);
      if (util(d)) n += s;
    }
    return n;
  };
  return { util, somaUteis, subUteis, uteisEntre };
}

type Override = { tipo: Etapa; ref: string; dono: string; proximo_passo: string; vence_em: string };

const iso = (v: unknown) => (typeof v === "string" && v.length >= 10 ? v.slice(0, 10) : null);

function lerPlano(txt: string | null | undefined): { etapa?: string; pronto?: string } | null {
  const t = (txt ?? "").trim();
  if (!t.startsWith("PCP |")) return null;
  const etapa = /etapa=(\w+)/.exec(t)?.[1];
  const pronto = /pronto=(\d{4}-\d{2}-\d{2})/.exec(t)?.[1];
  return { etapa, pronto };
}

export async function montarRelogio(db: UntypedAdmin, tenant: string, hoje: string): Promise<Relogio> {
  const cal = criarCalendario(await lerFeriados(db));
  const itens: ItemRelogio[] = [];
  const faturar: Relogio["faturar"] = [];

  const [ovR, oppR, quoR, pvR, pcR, reqR, nfR, recR, payR, evR] = await Promise.all([
    db.from("relogio_itens").select("tipo, ref, dono, proximo_passo, vence_em").eq("tenant_id", tenant),
    db
      .from("crm_opportunities")
      .select("id, title, stage, amount, quote_id, next_action, next_action_at, created_at, customer:customers(name, trade_name)")
      .eq("tenant_id", tenant)
      .in("stage", ["novo", "qualificado", "proposta", "negociacao"]),
    db
      .from("quotes")
      .select("id, quote_number, client_name, total, status, quote_date, updated_at, send_count")
      .eq("tenant_id", tenant)
      .in("status", ["draft", "sent", "approved", "revision"])
      .is("converted_to_sale_id", null),
    db
      .from("sales_orders")
      .select(
        "id, order_number, client_name, total, status, order_date, expected_delivery, updated_at, mrp_processed, invoice_document_type, fiscal_status, billing_closure, ready_for_invoice, pcp_reply_comercial_observation"
      )
      .eq("tenant_id", tenant)
      .in("status", ["pending", "confirmed", "in_production", "shipped", "delivered"]),
    db
      .from("purchase_orders")
      .select("id, po_number, status, total, order_date, expected_delivery, data_envio, supplier:suppliers(name)")
      .eq("tenant_id", tenant)
      .eq("is_suggestion", false)
      .in("status", ["draft", "sent", "confirmed", "partial"]),
    db
      .from("purchase_order_items")
      .select("id, description, need_date, created_at, product:products(technical_code, purchase_lead_time_days)")
      .eq("tenant_id", tenant)
      .eq("is_suggestion", false)
      .eq("status", "draft")
      .is("purchase_order_id", null),
    db.from("nfes").select("sales_order_id, status").eq("tenant_id", tenant).in("status", ["pending", "processing", "authorized"]),
    db
      .from("receivables")
      .select("id, client_name, document_number, description, current_amount, due_date, status")
      .eq("tenant_id", tenant)
      .eq("is_forecast", false)
      .in("status", ["pending", "partial", "overdue"])
      .lte("due_date", hoje),
    db
      .from("accounts_payable")
      .select("id, description, current_amount, due_date, status")
      .eq("tenant_id", tenant)
      .eq("is_forecast", false)
      .in("status", ["pending", "overdue"])
      .lte("due_date", hoje),
    db
      .from("eventos_hd")
      .select("id, robo, tipo, severidade, resumo, status, criado_em, aguardando_desde")
      .eq("tenant_id", tenant)
      .in("status", ["aberto", "em_atendimento", "aguardando_helder"]),
  ]);

  const erro = [oppR, quoR, pvR, pcR, reqR, nfR, recR, payR, evR].find((r) => r.error)?.error;
  if (erro) throw new Error(erro.message);

  const overrides = new Map<string, Override>();
  for (const o of ((ovR.error ? [] : ovR.data) ?? []) as Override[]) overrides.set(`${o.tipo}:${o.ref}`, o);

  const add = (
    etapa: Etapa,
    ref: string,
    titulo: string,
    valor: number | null,
    registrado: { dono: string; passo: string; vence_em: string } | null,
    padrao: { dono: string; passo: string; vence_em: string }
  ) => {
    const ov = overrides.get(`${etapa}:${ref}`);
    const r = ov ? { dono: ov.dono, passo: ov.proximo_passo, vence_em: iso(ov.vence_em) ?? padrao.vence_em } : registrado;
    const x = r ?? padrao;
    const atraso = cal.uteisEntre(x.vence_em, hoje);
    itens.push({
      etapa,
      ref,
      titulo,
      valor,
      dono: x.dono,
      passo: x.passo,
      vence_em: x.vence_em,
      atraso_uteis: atraso,
      vencido: x.vence_em < hoje,
      sem_relogio: !r,
      origem: r ? "registrado" : "padrao",
    });
  };

  // ---------------- cotação (sem orçamento) e orçamento ----------------
  type Opp = {
    id: string;
    title: string;
    stage: string;
    amount: number | null;
    quote_id: string | null;
    next_action: string | null;
    next_action_at: string | null;
    created_at: string;
    customer: { name: string; trade_name: string | null } | null;
  };
  const opps = (oppR.data ?? []) as unknown as Opp[];
  const oppPorQuote = new Map<string, Opp>();
  for (const o of opps) if (o.quote_id) oppPorQuote.set(o.quote_id, o);

  for (const o of opps.filter((x) => !x.quote_id && (x.stage === "novo" || x.stage === "qualificado"))) {
    const cli = o.customer?.trade_name || o.customer?.name || "?";
    const quando = iso(o.next_action_at);
    add(
      "cotacao",
      `opp:${o.id}`,
      `${cli} — ${o.title}`.slice(0, 120),
      o.amount ?? null,
      quando ? { dono: "helder", passo: o.next_action || "montar orçamento", vence_em: quando } : null,
      {
        dono: "helder",
        passo: o.next_action || "definir o que falta e a data prometida",
        vence_em: cal.somaUteis(iso(o.created_at)!, PRAZO.cotacao),
      }
    );
  }

  type Quote = {
    id: string;
    quote_number: string;
    client_name: string | null;
    total: number | null;
    status: string;
    quote_date: string | null;
    updated_at: string;
    send_count: number | null;
  };
  for (const q of (quoR.data ?? []) as Quote[]) {
    const o = oppPorQuote.get(q.id);
    const quando = iso(o?.next_action_at);
    const titulo = `${q.quote_number} ${q.client_name ?? ""}`.trim();
    if (q.status === "draft") {
      add(
        "cotacao",
        q.quote_number,
        titulo,
        q.total,
        quando ? { dono: "helder", passo: o?.next_action || "fechar e enviar o orçamento", vence_em: quando } : null,
        {
          dono: "helder",
          passo: "fechar preço e enviar o orçamento",
          vence_em: cal.somaUteis(iso(q.quote_date) ?? iso(q.updated_at)!, PRAZO.cotacao),
        }
      );
      continue;
    }
    // Dono do follow-up: robô "followup" só depois de ligado (FOLLOWUP_INICIO) e para orçamento enviado
    // a partir dessa data; antes disso a HD Central prepara; orçamento antigo/fora da regra = Helder.
    const inicio = followupInicio();
    const dono = ORCAMENTOS_FORA_DO_FOLLOWUP.has(q.quote_number)
      ? "helder"
      : !MODELOS_APROVADOS
        ? "hd_central"
        : iso(q.updated_at)! >= inicio
          ? "followup"
          : "helder";
    add(
      "orcamento",
      q.quote_number,
      titulo,
      q.total,
      quando ? { dono, passo: o?.next_action || "follow-up", vence_em: quando } : null,
      {
        dono,
        passo: "follow-up 1 no fio do orçamento",
        vence_em: cal.somaUteis(iso(q.updated_at)!, PRAZO.orcamento_toque),
      }
    );
  }

  // ---------------- PV, produção, expedição, NF ----------------
  type PVRow = {
    id: string;
    order_number: string;
    client_name: string | null;
    total: number | null;
    status: string;
    order_date: string | null;
    expected_delivery: string | null;
    updated_at: string;
    mrp_processed: boolean | null;
    invoice_document_type: string | null;
    fiscal_status: string | null;
    billing_closure: string | null;
    ready_for_invoice: boolean | null;
    pcp_reply_comercial_observation: string | null;
  };
  const comNota = new Set(((nfR.data ?? []) as Array<{ sales_order_id: string }>).map((n) => n.sales_order_id));
  const limiteEntregue = addDays(hoje, -30);
  for (const p of (pvR.data ?? []) as PVRow[]) {
    // PV entregue só interessa se mexeu no último mês (os antigos foram faturados fora do ERP).
    if (p.status === "delivered" && iso(p.updated_at)! < limiteEntregue) continue;
    const titulo = `${p.order_number} ${p.client_name ?? ""}`.trim();
    const base = iso(p.order_date) ?? iso(p.updated_at)!;
    const plano = lerPlano(p.pcp_reply_comercial_observation);
    const faturado = !!p.billing_closure || comNota.has(p.id);

    if (p.status === "pending" || ((p.status === "confirmed" || p.status === "in_production") && (!p.mrp_processed || !plano))) {
      const falta = [
        p.status === "pending" ? "confirmar o PV" : null,
        !p.mrp_processed ? "rodar o MRP" : null,
        !plano ? "gravar o plano no PCP" : null,
      ].filter(Boolean);
      add("pv", p.order_number, titulo, p.total, null, {
        dono: "hd_central",
        passo: falta.join(" + "),
        vence_em: cal.somaUteis(base, PRAZO.pv_planejar),
      });
    } else if (p.status === "confirmed" || p.status === "in_production") {
      const etapa = plano?.etapa ?? "planejar";
      if (etapa !== "pronto" && etapa !== "expedido") {
        const pronto = plano?.pronto ?? (p.expected_delivery ? cal.subUteis(p.expected_delivery, 2) : null);
        add(
          "producao",
          p.order_number,
          titulo,
          p.total,
          plano?.pronto ? { dono: "pcp", passo: `etapa ${etapa} → pronto`, vence_em: plano.pronto } : null,
          { dono: "pcp", passo: `etapa ${etapa} → pronto (sem data de pronto no plano)`, vence_em: pronto ?? hoje }
        );
      }
    }

    // NF: tipo de nota definido no mesmo dia em que o PV é confirmado
    if (!faturado && p.status !== "delivered" && !p.invoice_document_type) {
      add("nf", `${p.order_number}:tipo`, `${titulo} — tipo de nota`, p.total, null, {
        dono: "hd_central",
        passo: "definir o tipo de nota e fazer a conferência fiscal",
        vence_em: cal.somaUteis(base, PRAZO.nf_tipo),
      });
    }

    // Gatilho do Faturista: pronto / expedido / entregue e sem nota
    const pronto = p.ready_for_invoice || plano?.etapa === "pronto" || plano?.etapa === "expedido" || p.status === "shipped" || p.status === "delivered";
    if (pronto && !faturado) {
      const motivo =
        p.status === "shipped" || p.status === "delivered"
          ? `PV ${p.status === "shipped" ? "expedido" : "entregue"} sem NF`
          : plano?.etapa === "pronto" || plano?.etapa === "expedido"
            ? `plano do PCP em "${plano.etapa}"`
            : "material liberado pela produção";
      faturar.push({ pv: p.order_number, cliente: p.client_name, total: p.total, motivo });
      add("nf", p.order_number, titulo, p.total, null, {
        dono: "faturista",
        passo: "rascunho da NF + \"posso emitir?\" ao Helder",
        vence_em: hoje,
      });
    }

    if (p.status === "shipped") {
      add("expedicao", p.order_number, titulo, p.total, null, {
        dono: "hd_central",
        passo: "confirmar entrega com o cliente e marcar o PV como entregue",
        vence_em: cal.somaUteis(iso(p.updated_at)!, PRAZO.expedido_entregue),
      });
    }
  }

  // ---------------- PC ----------------
  type PCRow = {
    id: string;
    po_number: string;
    status: string;
    total: number | null;
    order_date: string | null;
    expected_delivery: string | null;
    data_envio: string | null;
    supplier: { name: string | null } | null;
  };
  for (const c of (pcR.data ?? []) as unknown as PCRow[]) {
    const titulo = `PC ${c.po_number} ${c.supplier?.name ?? ""}`.trim();
    const base = iso(c.data_envio) ?? iso(c.order_date) ?? hoje;
    if (c.status === "draft") {
      add("pc", c.po_number, titulo, c.total, null, {
        dono: "helder",
        passo: "aprovar e enviar o PC ao fornecedor",
        vence_em: cal.somaUteis(base, PRAZO.pc_rascunho),
      });
    } else if (c.status === "sent" && !iso(c.expected_delivery)) {
      add("pc", c.po_number, titulo, c.total, null, {
        dono: "pcp",
        passo: "cobrar a confirmação do fornecedor (prazo de entrega)",
        vence_em: cal.somaUteis(base, PRAZO.pc_confirmar),
      });
    } else {
      add(
        "pc",
        c.po_number,
        titulo,
        c.total,
        { dono: "pcp", passo: "chegada do material (cobrar se atrasar) e receber no ERP", vence_em: iso(c.expected_delivery)! },
        { dono: "pcp", passo: "chegada do material", vence_em: hoje }
      );
    }
  }

  // PC recebido sem nota (estágio "aguardando NF", 07/12): cobrar a NF do fornecedor.
  {
    const { data: semNf } = await db
      .from("purchase_orders")
      .select("id, po_number, total, actual_delivery, data_chegada_fisica, supplier:suppliers(name)")
      .eq("tenant_id", tenant)
      .eq("is_suggestion", false)
      .eq("status", "received")
      .eq("nf_status", "aguardando");
    type SemNf = {
      po_number: string;
      total: number | null;
      actual_delivery: string | null;
      data_chegada_fisica: string | null;
      supplier: { name: string | null } | null;
    };
    for (const c of (semNf ?? []) as unknown as SemNf[]) {
      const chegou = iso(c.data_chegada_fisica) ?? iso(c.actual_delivery) ?? hoje;
      add("pc", c.po_number, `PC ${c.po_number} ${c.supplier?.name ?? ""} — aguardando NF`.trim(), c.total, null, {
        dono: "comprador",
        passo: "cobrar a nota fiscal do fornecedor (material já chegou) e lançar a NF no PC",
        vence_em: cal.somaUteis(chegou, PRAZO.pc_aguardando_nf),
      });
    }
  }

  // ---------------- requisições ----------------
  type Req = {
    id: string;
    description: string | null;
    need_date: string | null;
    created_at: string;
    product: { technical_code: string | null; purchase_lead_time_days: number | null } | null;
  };
  for (const r of (reqR.data ?? []) as unknown as Req[]) {
    const prec = iso(r.need_date);
    const lead = Math.max(PRAZO.requisicao_antecedencia, Number(r.product?.purchase_lead_time_days ?? 0));
    add(
      "requisicao",
      r.id,
      `${r.product?.technical_code ?? ""} ${r.description ?? ""}`.trim().slice(0, 100),
      null,
      null,
      {
        dono: "comprador",
        // Helder 04/12: comprar SEMPRE o quanto antes. O prazo do comprador é 1 d.u. após a requisição nascer;
        // a data de necessidade do MRP é só o limite (se ela apertar antes disso, vale ela).
        passo:
          "comprar JÁ: virar PC pedindo ao fornecedor a data mais cedo possível e gravar essa data como chegada prevista" +
          (prec ? ` (limite p/ chegar: ${prec.slice(8, 10)}/${prec.slice(5, 7)})` : "") +
          " — ou marcar como estoque/consumo",
        vence_em: [cal.somaUteis(iso(r.created_at)!, PRAZO.requisicao_comprar), ...(prec ? [cal.subUteis(prec, lead)] : [])].sort()[0],
      }
    );
  }

  // ---------------- receber / pagar (só o que já venceu ou vence hoje) ----------------
  type Rec = { id: string; client_name: string | null; document_number: string | null; description: string | null; current_amount: number; due_date: string };
  for (const r of (recR.data ?? []) as Rec[]) {
    const dias = cal.uteisEntre(r.due_date, hoje);
    add(
      "receber",
      r.id,
      `${r.client_name ?? ""} ${r.document_number ?? r.description ?? ""}`.trim(),
      Number(r.current_amount),
      {
        dono: dias >= 7 ? "helder" : "cobrador",
        passo: dias >= 7 ? "cliente com 7+ d.u. de atraso: Helder decide (ligar/protesto)" : "rascunho de cobrança ao cliente (OK do Helder)",
        vence_em: r.due_date,
      },
      { dono: "cobrador", passo: "cobrar", vence_em: r.due_date }
    );
  }
  type Pay = { id: string; description: string; current_amount: number; due_date: string };
  for (const p of (payR.data ?? []) as Pay[]) {
    add(
      "pagar",
      p.id,
      p.description.slice(0, 80),
      Number(p.current_amount),
      { dono: "helder", passo: "pagar e mandar o comprovante (Cobrador lembra)", vence_em: p.due_date },
      { dono: "helder", passo: "pagar", vence_em: p.due_date }
    );
  }

  // ---------------- eventos da fila ----------------
  type Ev = { id: number; robo: string; tipo: string; severidade: string; resumo: string; status: string; criado_em: string; aguardando_desde: string | null };
  for (const e of (evR.data ?? []) as Ev[]) {
    if (e.severidade === "baixo") continue;
    const aguardando = e.status === "aguardando_helder";
    const base = iso(aguardando ? e.aguardando_desde ?? e.criado_em : e.criado_em)!;
    add(
      "evento",
      String(e.id),
      `#${e.id} ${e.robo}/${e.tipo} — ${String(e.resumo ?? "").slice(0, 90)}`,
      null,
      {
        dono: aguardando ? "helder" : "hd_central",
        passo: aguardando ? "responder (lembrete no resumo das 8h)" : "atender e fechar o evento",
        vence_em:
          e.severidade === "critico" && !aguardando
            ? base
            : cal.somaUteis(base, aguardando ? PRAZO.evento_aguardando : PRAZO.evento_medio),
      },
      { dono: "hd_central", passo: "atender", vence_em: base }
    );
  }

  const por_etapa = Object.fromEntries(ETAPAS.map((e) => [e, { abertos: 0, vencidos: 0, sem_relogio: 0 }])) as Relogio["por_etapa"];
  for (const i of itens) {
    por_etapa[i.etapa].abertos++;
    if (i.vencido) por_etapa[i.etapa].vencidos++;
    if (i.sem_relogio) por_etapa[i.etapa].sem_relogio++;
  }
  const vencidos = itens
    .filter((i) => i.vencido)
    .sort((a, b) => b.atraso_uteis - a.atraso_uteis || Number(b.valor ?? 0) - Number(a.valor ?? 0));

  return {
    hoje,
    por_etapa,
    sem_relogio: itens.filter((i) => i.sem_relogio).length,
    vencidos,
    itens,
    faturar,
  };
}

const NOME: Record<Etapa, string> = {
  cotacao: "Cotação",
  orcamento: "Orçamento enviado",
  pv: "PV (planejar)",
  pc: "Compra (PC)",
  requisicao: "Requisição",
  producao: "Produção",
  expedicao: "Expedição",
  nf: "NF",
  receber: "Receber",
  pagar: "Pagar",
  evento: "Eventos",
};

const brl = (n: number | null) => (n == null ? "" : ` R$${Number(n).toLocaleString("pt-BR", { maximumFractionDigits: 0 })}`);

/** Texto curto para o resumo das 8h (Auditor) e o PCP 7h30. `dono` filtra (ex.: "helder"). */
export function textoRelogio(r: Relogio, opts: { dono?: string; max?: number } = {}): string {
  const max = opts.max ?? 25;
  const L: string[] = [];
  L.push(`⏱ RELÓGIO ${r.hoje.slice(8, 10)}/${r.hoje.slice(5, 7)} · vencidos ${r.vencidos.length} · sem relógio: ${r.sem_relogio}`);
  for (const e of ETAPAS) {
    const x = r.por_etapa[e];
    if (!x.abertos) continue;
    L.push(`  ${NOME[e]}: ${x.abertos} abertos · ${x.vencidos} vencidos · ${x.sem_relogio} sem relógio`);
  }
  const lista = opts.dono ? r.vencidos.filter((i) => i.dono === opts.dono) : r.vencidos;
  if (lista.length) {
    L.push(opts.dono === "helder" ? "VENCIDOS COM VOCÊ (responda: ok / adiar p/ DD/MM / perdido)" : "VENCIDOS");
    lista.slice(0, max).forEach((i, k) =>
      L.push(`  ${k + 1}. [${NOME[i.etapa]}] ${i.titulo}${brl(i.valor)} · ${i.passo} · venceu ${i.vence_em.slice(8, 10)}/${i.vence_em.slice(5, 7)} (${i.atraso_uteis} d.u.) · dono ${i.dono}${i.sem_relogio ? " · sem relógio" : ""}`)
    );
    if (lista.length > max) L.push(`  … +${lista.length - max}`);
  }
  if (r.faturar.length) {
    L.push("FATURAR (pronto e sem NF)");
    for (const f of r.faturar) L.push(`  ${f.pv} ${f.cliente ?? ""}${brl(f.total)} · ${f.motivo}`);
  }
  return L.join("\n");
}
