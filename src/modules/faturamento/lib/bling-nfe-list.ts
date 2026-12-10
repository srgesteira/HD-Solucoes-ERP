/**
 * Lista de NF-e direto do Bling (emitidas e recebidas) para a tela
 * Faturamento › Notas fiscais e para os robôs — sem precisar abrir o Bling.
 *
 * - Emitidas (saída): GET /nfe?tipo=1 — inclui notas emitidas fora do ERP.
 * - Recebidas (entrada): GET /nfe?tipo=0 — notas de fornecedor já manifestadas/importadas
 *   no Bling (Suprimentos › Notas de entrada). Cruzadas com `inbound_nfe_inbox` (PC ligado).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/modules/core/types/database";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { blingGet } from "@/modules/fiscal/lib/bling/bling-client";

type Admin = SupabaseClient<Database>;

type BlingRow = {
  id: number;
  tipo?: number;
  situacao?: number;
  numero?: string;
  serie?: string | number;
  dataEmissao?: string;
  chaveAcesso?: string;
  valorNota?: number;
  linkDanfe?: string;
  contato?: { nome?: string; numeroDocumento?: string };
  naturezaOperacao?: { id?: number };
};

export type NotaFiscalItem = {
  bling_id: number;
  tipo: "saida" | "entrada";
  numero: string;
  serie: string | null;
  data: string | null;
  contato: string | null;
  documento: string | null;
  valor: number | null;
  situacao: string;
  chave: string | null;
  link_danfe: string | null;
  /** Saída: PV do ERP. Entrada: PC ligado. */
  vinculo: string | null;
  vinculo_href: string | null;
  propria: boolean;
};

const SITUACAO: Record<number, string> = {
  1: "Pendente",
  2: "Cancelada",
  3: "Aguardando recibo",
  4: "Rejeitada",
  5: "Autorizada",
  6: "Emitida DANFE",
  7: "Registrada",
  8: "Aguardando protocolo",
  9: "Denegada",
  10: "Consulta situação",
  11: "Bloqueada",
};

const digits = (s: unknown) => String(s ?? "").replace(/\D/g, "");

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function listBling(
  admin: Admin,
  tenantId: string,
  tipo: 0 | 1,
  sinceIso: string
): Promise<BlingRow[]> {
  const out: BlingRow[] = [];
  for (let pagina = 1; pagina <= 5; pagina++) {
    const qs = new URLSearchParams({
      tipo: String(tipo),
      pagina: String(pagina),
      limite: "100",
      dataEmissaoInicial: `${sinceIso} 00:00:00`,
    });
    const res = await blingGet<{ data?: BlingRow[] }>(admin, tenantId, `/nfe?${qs.toString()}`);
    const rows = res?.data ?? [];
    out.push(...rows);
    if (rows.length < 100) break;
  }
  return out;
}

/** Completa valor/DANFE das notas que a listagem do Bling não traz (detalhe, 3 por vez). */
async function fillDetails(admin: Admin, tenantId: string, rows: BlingRow[]): Promise<void> {
  const missing = rows.filter((r) => r.valorNota == null).slice(0, 60);
  for (let i = 0; i < missing.length; i += 3) {
    await Promise.all(
      missing.slice(i, i + 3).map(async (r) => {
        try {
          const det = await blingGet<{ data?: BlingRow }>(admin, tenantId, `/nfe/${r.id}`);
          const d = det?.data;
          if (d) {
            r.valorNota = d.valorNota ?? r.valorNota;
            r.linkDanfe = d.linkDanfe ?? r.linkDanfe;
            r.serie = d.serie ?? r.serie;
          }
        } catch {
          /* segue sem o valor */
        }
      })
    );
  }
}

export async function listNotasFiscais(
  admin: Admin,
  tenantId: string,
  opts: { tipo: "saida" | "entrada"; dias?: number }
): Promise<NotaFiscalItem[]> {
  const dias = Math.min(Math.max(opts.dias ?? 60, 1), 365);
  const since = ymd(new Date(Date.now() - dias * 86_400_000));
  const rows = await listBling(admin, tenantId, opts.tipo === "saida" ? 1 : 0, since);
  await fillDetails(admin, tenantId, rows);

  const { data: settings } = await admin
    .from("company_settings")
    .select("cnpj")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  const ownCnpj = digits(settings?.cnpj);

  const keys = rows.map((r) => digits(r.chaveAcesso)).filter((k) => k.length === 44);
  const vinculo = new Map<string, { label: string; href: string }>();

  if (keys.length && opts.tipo === "saida") {
    const { data: nfes } = await admin
      .from("nfes")
      .select("nfe_key, nfe_number, sales_order_id")
      .eq("tenant_id", tenantId)
      .in("nfe_key", keys);
    const soIds = [...new Set((nfes ?? []).map((n) => n.sales_order_id).filter(Boolean))] as string[];
    const soNum = new Map<string, string>();
    if (soIds.length) {
      const { data: sos } = await admin
        .from("sales_orders")
        .select("id, order_number" as "id")
        .in("id", soIds);
      for (const s of (sos ?? []) as unknown as Array<{ id: string; order_number: string }>) {
        soNum.set(s.id, s.order_number);
      }
    }
    for (const n of nfes ?? []) {
      if (n.nfe_key && n.sales_order_id) {
        vinculo.set(n.nfe_key, {
          label: soNum.get(n.sales_order_id) ?? "PV",
          href: `/sales/orders/${n.sales_order_id}`,
        });
      }
    }
  }

  if (keys.length && opts.tipo === "entrada") {
    const db = asUntypedAdmin(admin);
    const { data: inbox } = await db
      .from("inbound_nfe_inbox")
      .select("access_key, purchase_order_id")
      .eq("tenant_id", tenantId)
      .in("access_key", keys);
    const poIds = [
      ...new Set(
        ((inbox ?? []) as Array<{ purchase_order_id: string | null }>)
          .map((r) => r.purchase_order_id)
          .filter(Boolean)
      ),
    ] as string[];
    const poNum = new Map<string, string>();
    if (poIds.length) {
      const { data: pos } = await admin.from("purchase_orders").select("id, po_number").in("id", poIds);
      for (const p of pos ?? []) poNum.set(p.id, p.po_number);
    }
    for (const r of (inbox ?? []) as Array<{ access_key: string; purchase_order_id: string | null }>) {
      if (r.purchase_order_id) {
        vinculo.set(r.access_key, {
          label: `PC ${poNum.get(r.purchase_order_id) ?? ""}`.trim(),
          href: `/purchasing/orders/${r.purchase_order_id}`,
        });
      }
    }
  }

  // Entrada: NF lançada à mão no PC (sem passar pela caixa) — liga pelo número da NF.
  const porNumero = new Map<string, { label: string; href: string }>();
  if (opts.tipo === "entrada" && rows.length) {
    const nums = [...new Set(rows.map((r) => String(r.numero ?? "").replace(/^0+/, "")).filter(Boolean))];
    const { data: pos } = await admin
      .from("purchase_orders")
      .select("id, po_number, nf_numero" as "id")
      .eq("tenant_id", tenantId)
      .in("nf_numero" as "id", nums);
    for (const p of (pos ?? []) as unknown as Array<{ id: string; po_number: string; nf_numero: string }>) {
      porNumero.set(String(p.nf_numero).replace(/^0+/, ""), {
        label: `PC ${p.po_number}`,
        href: `/purchasing/orders/${p.id}`,
      });
    }
  }

  return rows
    .map((r): NotaFiscalItem => {
      const key = digits(r.chaveAcesso);
      const v =
        (key ? vinculo.get(key) : undefined) ??
        porNumero.get(String(r.numero ?? "").replace(/^0+/, ""));
      return {
        bling_id: r.id,
        tipo: opts.tipo,
        numero: String(r.numero ?? "").replace(/^0+/, "") || String(r.numero ?? ""),
        serie: r.serie != null ? String(r.serie) : null,
        data: (r.dataEmissao ?? "").slice(0, 10) || null,
        contato: r.contato?.nome ?? null,
        documento: digits(r.contato?.numeroDocumento) || null,
        valor: r.valorNota != null && Number.isFinite(Number(r.valorNota)) ? Number(r.valorNota) : null,
        situacao: SITUACAO[Number(r.situacao)] ?? `Situação ${r.situacao ?? "?"}`,
        chave: key || null,
        link_danfe: r.linkDanfe ?? null,
        vinculo: v?.label ?? null,
        vinculo_href: v?.href ?? null,
        propria: Boolean(ownCnpj && key.length === 44 && key.slice(6, 20) === ownCnpj),
      };
    })
    .sort((a, b) => (b.data ?? "").localeCompare(a.data ?? "") || Number(b.numero) - Number(a.numero));
}

/** Uma linha por nota — formato curto para os robôs. */
export function notasAsText(items: NotaFiscalItem[]): string {
  return items
    .map((n) =>
      [
        n.tipo === "saida" ? "SAÍDA" : "ENTRADA",
        `NF ${n.numero}`,
        n.data ?? "-",
        n.contato ?? "-",
        n.valor != null ? `R$ ${n.valor.toFixed(2)}` : "R$ ?",
        n.situacao,
        n.vinculo ?? "sem vínculo",
      ].join(" | ")
    )
    .join("\n");
}
