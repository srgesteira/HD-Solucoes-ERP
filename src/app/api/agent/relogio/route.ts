import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/shared/db/supabase/admin";
import { asUntypedAdmin, type UntypedAdmin } from "@/shared/db/supabase/untyped-tables";
import { apiError, apiOk } from "@/modules/core/lib/http";
import { getCurrentTenantId, isCurrentUserTenantAdmin } from "@/modules/core/lib/tenant";
import { todayIsoSaoPaulo } from "@/shared/utils/date";
import { authenticateAgent, comLogDoRobo, travaEfeitoExternoDoRobo } from "@/modules/agent/lib/governance";
import { lerFeriados } from "@/modules/agent/lib/feriados";
import { falhasDeEntrega, textoFalhas } from "@/modules/agent/lib/listas-robos";
import { ETAPAS, criarCalendario, montarRelogio, textoRelogio, PRAZO, type Etapa } from "@/modules/agent/lib/relogio";
import { MODELOS, MODELOS_APROVADOS, followupInicio, primeiroNome, type Toque } from "@/modules/agent/lib/followup-modelos";
import { loadTenantMailConfig } from "@/shared/utils/email/load-tenant-mail-config";
import { acharFio, sendMessage } from "@/modules/agent/lib/zoho-mailbox";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/agent/relogio — regra do relógio (dono + próximo passo + prazo em todo item aberto do ciclo).
 *
 * GET  [?formato=texto] [&dono=helder] [&etapa=pv] [&max=25]
 *      → por etapa (abertos/vencidos/sem relógio), lista de vencidos, "sem relógio: N" e PVs prontos para faturar.
 *        Só leitura. PCP 7h30 e Auditor 8h leem daqui.
 * POST { tipo, ref, dono, passo, vence_em, obs? }      → registra/atualiza o relógio de um item (HD Central/Helder).
 * POST { tipo, ref, remover: true }                     → apaga o registro (volta ao prazo padrão).
 * POST { acao: "followups", dry_run?: true, limite?: 10 } → envia os follow-ups de orçamento vencidos
 *      (modelos aprovados, no fio do orçamento). Só com MODELOS_APROVADOS e FOLLOWUP_INICIO definidos.
 */

async function resolveTenant(request: NextRequest): Promise<string | NextResponse> {
  if ((request.headers.get("authorization") ?? "").trim()) {
    const a = await authenticateAgent(request, "relogio", { skipWindow: request.method === "GET", skipRateLimit: request.method === "GET" });
    return a.ok ? a.tenantId : a.response;
  }
  if (!(await isCurrentUserTenantAdmin())) return apiError("Não autorizado", 401);
  return (await getCurrentTenantId()) ?? apiError("Tenant não encontrado", 403);
}

const isoOk = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

async function getHandler(request: NextRequest) {
  const tenant = await resolveTenant(request);
  if (typeof tenant !== "string") return tenant;
  const sp = request.nextUrl.searchParams;
  const db = asUntypedAdmin(createSupabaseAdminClient());
  try {
    const r = await montarRelogio(db, tenant, todayIsoSaoPaulo());
    const dono = sp.get("dono") ?? undefined;
    const etapa = sp.get("etapa") as Etapa | null;
    const max = Math.min(200, Math.max(1, Number(sp.get("max") ?? 25) || 25));
    if (sp.get("formato") === "texto") {
      // 07/12/2026: robô que rodou "sucesso" sem entregar entra no topo do resumo das 8h (Auditor lê este texto).
      const falhas = textoFalhas(await falhasDeEntrega(db, tenant).catch(() => []));
      return new NextResponse((falhas ? falhas + "\n" : "") + textoRelogio(r, { dono, max }), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    const filtra = <T extends { dono: string; etapa: Etapa }>(xs: T[]) =>
      xs.filter((i) => (!dono || i.dono === dono) && (!etapa || i.etapa === etapa));
    return apiOk({
      hoje: r.hoje,
      sem_relogio: r.sem_relogio,
      por_etapa: r.por_etapa,
      vencidos: filtra(r.vencidos).slice(0, max),
      total_vencidos: filtra(r.vencidos).length,
      faturar: r.faturar,
      falhas_entrega: await falhasDeEntrega(db, tenant).catch(() => []),
      ...(sp.get("itens") === "1" ? { itens: filtra(r.itens) } : {}),
    });
  } catch (e) {
    return apiError("Erro no relógio: " + (e instanceof Error ? e.message : String(e)), 500);
  }
}

async function registrar(db: UntypedAdmin, tenant: string, b: Record<string, unknown>, quem: string) {
  const tipo = String(b.tipo ?? "") as Etapa;
  const ref = String(b.ref ?? "").trim();
  if (!ETAPAS.includes(tipo) || !ref) return apiError(`Informe tipo (${ETAPAS.join(", ")}) e ref.`, 400);
  if (b.remover === true) {
    const { error } = await db.from("relogio_itens").delete().eq("tenant_id", tenant).eq("tipo", tipo).eq("ref", ref);
    return error ? apiError(error.message, 500) : apiOk({ removido: `${tipo}:${ref}` });
  }
  const dono = String(b.dono ?? "").trim().toLowerCase();
  const passo = String(b.passo ?? b.proximo_passo ?? "").trim();
  let vence = b.vence_em;
  if (!isoOk(vence) && Number(b.dias) > 0) vence = addDays(todayIsoSaoPaulo(), Number(b.dias));
  if (!dono || !passo || !isoOk(vence)) return apiError("Informe dono, passo e vence_em (AAAA-MM-DD) — adiar sempre com data.", 400);
  const { error } = await db.from("relogio_itens").upsert(
    {
      tenant_id: tenant,
      tipo,
      ref,
      dono,
      proximo_passo: passo.slice(0, 300),
      vence_em: vence,
      obs: b.obs ? String(b.obs).slice(0, 500) : null,
      atualizado_por: quem,
      atualizado_em: new Date().toISOString(),
    },
    { onConflict: "tenant_id,tipo,ref" }
  );
  return error ? apiError(error.message, 500) : apiOk({ registrado: { tipo, ref, dono, passo, vence_em: vence } });
}

/** Follow-up automático de orçamento: toque 1 (+5 d.u.), toque 2 (+10 d.u.), depois frio 30 dias. */
async function followups(request: NextRequest, db: UntypedAdmin, tenant: string, b: Record<string, unknown>) {
  const inicio = followupInicio();
  const dry = b.dry_run === true;
  if (!dry && (!MODELOS_APROVADOS || !isoOk(inicio))) {
    return apiError("Follow-up automático desligado: falta a aprovação dos modelos (MODELOS_APROVADOS) e/ou FOLLOWUP_INICIO.", 409);
  }
  if (!dry) {
    const trava = await travaEfeitoExternoDoRobo(request, tenant, "followup.enviar");
    if (trava) return trava;
  }
  const hoje = todayIsoSaoPaulo();
  const cal = criarCalendario(await lerFeriados(db));
  const limite = Math.min(10, Math.max(1, Number(b.limite ?? 10) || 10));
  const r = await montarRelogio(db, tenant, hoje);
  const alvo = r.vencidos.filter((i) => i.etapa === "orcamento" && i.dono === "followup");

  const { data: quotes } = await db
    .from("quotes")
    .select("id, quote_number, client_name, client_email, updated_at")
    .eq("tenant_id", tenant)
    .in("quote_number", alvo.map((i) => i.ref).concat(["-"]));
  const porNum = new Map(((quotes ?? []) as Array<{ id: string; quote_number: string; client_name: string | null; client_email: string | null; updated_at: string }>).map((q) => [q.quote_number, q]));
  const { data: feitos } = await db
    .from("orcamento_followups")
    .select("quote_id, toque, enviado_em")
    .eq("tenant_id", tenant)
    .in("quote_id", [...porNum.values()].map((q) => q.id).concat(["00000000-0000-0000-0000-000000000000"]));
  const toques = new Map<string, number>();
  for (const f of (feitos ?? []) as Array<{ quote_id: string; toque: number }>) toques.set(f.quote_id, Math.max(toques.get(f.quote_id) ?? 0, f.toque));

  const cfg = await loadTenantMailConfig(createSupabaseAdminClient(), tenant);
  if (!cfg) return apiError("SMTP/IMAP não configurado no ERP.", 500);

  const resultado: Array<Record<string, unknown>> = [];
  let enviados = 0;
  for (const item of alvo) {
    if (enviados >= limite) break;
    const q = porNum.get(item.ref);
    if (!q) continue;
    const feitosQ = toques.get(q.id) ?? 0;
    const reg = async (dono: string, passo: string, vence: string) =>
      dry ? null : registrar(db, tenant, { tipo: "orcamento", ref: q.quote_number, dono, passo, vence_em: vence }, "robo:followup");

    if (feitosQ >= 2) {
      // já está frio e o prazo de 30 dias venceu → Helder decide
      await reg("helder", "frio há 30 dias: retomar (modelo de retomada) ou marcar perdido?", hoje);
      resultado.push({ orcamento: q.quote_number, acao: "frio_venceu_helder" });
      continue;
    }
    const fio = await acharFio(cfg, q.quote_number);
    if (!fio.enviado) {
      await reg("helder", "e-mail do orçamento não achado no Enviados — follow-up manual", hoje);
      resultado.push({ orcamento: q.quote_number, acao: "sem_fio_helder" });
      continue;
    }
    if (fio.enviado.data.slice(0, 10) < inicio && !dry) {
      await reg("helder", "orçamento anterior ao follow-up automático: decidir (cobrar/frio/perdido)", hoje);
      resultado.push({ orcamento: q.quote_number, acao: "legado_helder" });
      continue;
    }
    if (fio.recebido && fio.recebido.data > fio.enviado.data) {
      await reg("helder", `cliente respondeu (${fio.recebido.de}) — ler e decidir`, hoje);
      resultado.push({ orcamento: q.quote_number, acao: "cliente_respondeu_helder", de: fio.recebido.de });
      continue;
    }
    const toque = (feitosQ + 1) as Toque;
    const para = fio.enviado.to.filter((x) => !/hdindustrial\.ind\.br$/i.test(x));
    if (!para.length) {
      await reg("helder", "fio sem destinatário externo — follow-up manual", hoje);
      resultado.push({ orcamento: q.quote_number, acao: "sem_destinatario_helder" });
      continue;
    }
    const texto = MODELOS[toque].texto({
      nome: primeiroNome(fio.enviado.nome),
      orcamento: q.quote_number,
      enviado_em: fio.enviado.data.slice(0, 10),
    });
    const cc = fio.enviado.cc.filter((x) => !/hdindustrial\.ind\.br$/i.test(x));
    if (dry) {
      resultado.push({ orcamento: q.quote_number, acao: `toque_${toque}`, para, cc, texto });
      continue;
    }
    const msg = await sendMessage(cfg, { to: para, cc, text: texto, reply: { folder: "sent", uid: fio.enviado.uid } });
    await db.from("orcamento_followups").insert({
      tenant_id: tenant,
      quote_id: q.id,
      toque,
      modelo: MODELOS[toque].id,
      para,
      message_id: /id (\S+)/.exec(msg)?.[1] ?? null,
    });
    if (toque === 1) await reg("followup", "follow-up 2 no fio do orçamento", cal.somaUteis(hoje, PRAZO.orcamento_toque));
    else await reg("followup", "frio — sem resposta a 2 follow-ups; retomar em 30 dias", addDays(hoje, 30));
    enviados++;
    resultado.push({ orcamento: q.quote_number, acao: `toque_${toque}_enviado`, para });
  }
  return apiOk({ dry_run: dry, enviados, resultado });
}

async function postHandler(request: NextRequest) {
  const tenant = await resolveTenant(request);
  if (typeof tenant !== "string") return tenant;
  let b: Record<string, unknown>;
  try {
    b = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError("JSON inválido", 400);
  }
  const db = asUntypedAdmin(createSupabaseAdminClient());
  try {
    if (b.acao === "followups") return await followups(request, db, tenant, b);
    const quem = (request.headers.get("x-robo") ?? "").trim() || "hd_central";
    return await registrar(db, tenant, b, quem);
  } catch (e) {
    return apiError("Erro no relógio: " + (e instanceof Error ? e.message : String(e)), 500);
  }
}

export const GET = comLogDoRobo("relogio", "hd_central", getHandler);
export const POST = comLogDoRobo("relogio", "hd_central", postHandler);
