import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { getCurrentTenantId, isCurrentUserTenantAdmin } from "@/modules/core/lib/tenant";
import { comLogDoRobo } from "@/modules/agent/lib/governance";
import { getBlingConnectionStatus } from "@/modules/fiscal/lib/bling/bling-client";
import { syncInboundNfeInboxFromBling, type BlingInboxMeta } from "@/modules/faturamento/lib/bling-received-nfe";
import { syncInboundNfeInboxFromFocus } from "@/modules/faturamento/lib/inbound-nfe-inbox-service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * NF-e de fornecedor (entrada) para a HD Central e o PCP — 14/12/2026, fluxo do Helder:
 * "todo dia ver no Bling as notas emitidas contra a gente e ligar ao pedido de compra".
 * Autorização: Bearer AGENT_API_KEY, ou sessão de administrador.
 *
 * O cron das 7h30 (/api/faturamento/entrada/inbox/sync-bling) já grava as notas em
 * inbound_nfe_inbox, sugere o PC do fornecedor e, se o PC já foi recebido, lança a NF nele
 * (previsão vira conta real). Esta rota mostra o resultado e deixa sincronizar na hora.
 *
 * GET  ?dias=7                → notas emitidas nos últimos N dias (1–120), mais recentes primeiro, com:
 *                               fornecedor, nº, data, valor, PC sugerido (nº, status, nf_status) e a "situacao":
 *                                 nf_lancada_no_pc      → ligada e lançada (nada a fazer)
 *                                 pc_aguardando_material → PC sugerido ainda não recebido: confirmar chegada
 *                                                         e receber com a NF (/api/agent/compras acao receber)
 *                                 sem_pc                → nota sem PC: conferir (conta a pagar pela NF, se houver)
 *                                 ignorada
 *     &pendentes=1             → só as que pedem ação (pc_aguardando_material e sem_pc)
 * POST { acao: "sincronizar", dias?: 45 } → roda agora a mesma sincronização do cron (Bling → inbox).
 * POST { acao: "manifestar" }  → Helder 14/12/2026 ("pode aceitar as notas"): pela Focus NFe (MDe) dá ciência da
 *                               operação em toda NF-e emitida contra o CNPJ e baixa o XML; em seguida roda a
 *                               sincronização do Bling (que liga ao PC e lança a NF no PC recebido).
 */

type Admin = ReturnType<typeof createSupabaseAdminClient>;

async function resolveTenant(request: NextRequest, admin: Admin): Promise<string | NextResponse> {
  const key = (process.env.AGENT_API_KEY ?? "").trim();
  const sent = (request.headers.get("authorization") ?? "").trim().replace(/^bearer\s+/i, "").trim();
  if (key && sent && sent === key) {
    const { data } = await admin.from("tenants").select("id").limit(1);
    return data?.[0]?.id ?? apiError("Tenant não encontrado", 403);
  }
  if (!(await isCurrentUserTenantAdmin())) return apiError("Não autorizado", 401);
  return (await getCurrentTenantId()) ?? apiError("Tenant não encontrado", 403);
}

type Linha = {
  id: string;
  access_key: string;
  issuer_name: string | null;
  issuer_document: string | null;
  issue_date: string | null;
  total_amount: number | null;
  status: string;
  purchase_order_id: string | null;
  json_payload: Partial<BlingInboxMeta> | null;
  updated_at: string | null;
};
type Pc = { id: string; po_number: string; status: string; nf_status: string | null; expected_delivery: string | null };

async function getHandler(request: NextRequest): Promise<NextResponse> {
  const admin = createSupabaseAdminClient();
  const tenant = await resolveTenant(request, admin);
  if (tenant instanceof NextResponse) return tenant;
  const db = asUntypedAdmin(admin);
  const sp = request.nextUrl.searchParams;
  const dias = Math.min(120, Math.max(1, Number(sp.get("dias")) || 7));
  const desde = new Date(Date.now() - dias * 86_400_000).toISOString().slice(0, 10);

  const { data, error } = await db
    .from("inbound_nfe_inbox")
    .select("id, access_key, issuer_name, issuer_document, issue_date, total_amount, status, purchase_order_id, json_payload, updated_at")
    .eq("tenant_id", tenant)
    .gte("issue_date", desde)
    .order("issue_date", { ascending: false })
    .limit(200);
  if (error) return apiError("Erro ao ler as notas de entrada", 500, error.message);
  const linhas = (data ?? []) as Linha[];

  const pcIds = [...new Set(linhas.map((l) => l.purchase_order_id).filter((x): x is string => !!x))];
  const pcs = new Map<string, Pc>();
  if (pcIds.length) {
    const { data: p } = await db
      .from("purchase_orders")
      .select("id, po_number, status, nf_status, expected_delivery")
      .eq("tenant_id", tenant)
      .in("id", pcIds);
    for (const x of (p ?? []) as Pc[]) pcs.set(x.id, x);
  }

  const notas = linhas.map((l) => {
    const meta = l.json_payload ?? {};
    const pc = l.purchase_order_id ? pcs.get(l.purchase_order_id) ?? null : null;
    let situacao: string;
    if (l.status === "ignored") situacao = "ignorada";
    else if (pc && pc.nf_status === "lancada") situacao = "nf_lancada_no_pc";
    else if (pc) situacao = "pc_aguardando_material";
    else situacao = "sem_pc";
    return {
      numero: meta.numero ?? l.access_key.slice(25, 34).replace(/^0+/, ""),
      fornecedor: l.issuer_name,
      cnpj: l.issuer_document,
      emissao: l.issue_date,
      valor: l.total_amount,
      situacao,
      pc: pc ? { numero: pc.po_number, status: pc.status, nf_status: pc.nf_status, previsao: pc.expected_delivery } : null,
      parcelas: meta.parcelas ?? [],
      nota: meta.payables_note ?? null,
      danfe: meta.link_danfe ?? null,
      chave: l.access_key,
      sincronizado_em: meta.synced_at ?? l.updated_at,
    };
  });

  const pendentes = sp.get("pendentes") === "1";
  const lista = pendentes ? notas.filter((n) => n.situacao === "pc_aguardando_material" || n.situacao === "sem_pc") : notas;
  const resumo: Record<string, number> = {};
  for (const n of notas) resumo[n.situacao] = (resumo[n.situacao] ?? 0) + 1;
  const ultima = notas.reduce<string | null>((m, n) => (n.sincronizado_em && (!m || n.sincronizado_em > m) ? n.sincronizado_em : m), null);

  return apiOk({ dias, desde, total: lista.length, resumo, ultima_sincronizacao: ultima, notas: lista });
}

async function postHandler(request: NextRequest): Promise<NextResponse> {
  const admin = createSupabaseAdminClient();
  const tenant = await resolveTenant(request, admin);
  if (tenant instanceof NextResponse) return tenant;
  const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const acao = String(b.acao ?? "");
  if (acao !== "sincronizar" && acao !== "manifestar") return apiError('acao inválida: use "sincronizar" ou "manifestar".', 400);
  let focus: unknown = null;
  if (acao === "manifestar") {
    try {
      focus = await syncInboundNfeInboxFromFocus(admin, tenant);
    } catch (e) {
      return apiError("Manifestação pela Focus não disponível: " + (e instanceof Error ? e.message : String(e)), 409);
    }
  }
  const st = await getBlingConnectionStatus(admin, tenant);
  if (!st.connected) return apiError("Bling não está conectado no ERP.", 409);
  const dias = Number(b.dias);
  const r = await syncInboundNfeInboxFromBling(admin, tenant, { days: Number.isFinite(dias) && dias > 0 ? dias : undefined });
  return apiOk(acao === "manifestar" ? { focus, bling: r } : r);
}

export const GET = comLogDoRobo("notas-entrada", "hd_central", getHandler);
export const POST = comLogDoRobo("notas-entrada", "hd_central", postHandler);
