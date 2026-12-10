"use client";

import Link from "next/link";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, RefreshCw } from "lucide-react";
import { AppPage } from "@/shared/ui/app-page";
import { Button } from "@/shared/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/shared/ui/tabs";
import { fmtBRL } from "@/shared/utils/format-brl";
import { formatShortDate } from "@/shared/utils/date";
import { useMe } from "@/hooks/use-me";
import { usePermissions } from "@/hooks/use-permissions";
import type { NotaFiscalItem } from "@/modules/faturamento/lib/bling-nfe-list";

async function fetchNotas(tipo: "saida" | "entrada", dias: number): Promise<NotaFiscalItem[]> {
  const res = await fetch(`/api/faturamento/notas?tipo=${tipo}&dias=${dias}`, {
    credentials: "include",
    cache: "no-store",
  });
  const json = (await res.json().catch(() => ({}))) as { data?: NotaFiscalItem[]; error?: string };
  if (!res.ok) throw new Error(json.error ?? "Erro ao carregar notas");
  return json.data ?? [];
}

function NotasTable({ tipo, dias }: { tipo: "saida" | "entrada"; dias: number }) {
  const q = useQuery({
    queryKey: ["notas-fiscais", tipo, dias],
    queryFn: () => fetchNotas(tipo, dias),
    staleTime: 60_000,
  });
  const rows = q.data ?? [];
  const total = rows
    .filter((r) => r.situacao !== "Cancelada")
    .reduce((s, r) => s + (r.valor ?? 0), 0);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between text-sm text-slate-600">
        <span>
          {q.isLoading ? "Carregando do Bling…" : `${rows.length} nota(s) · total ${fmtBRL(total)}`}
        </span>
        <Button type="button" size="sm" variant="outline" onClick={() => q.refetch()} disabled={q.isFetching}>
          {q.isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          Atualizar
        </Button>
      </div>
      {q.error ? <p className="text-sm text-red-600">{(q.error as Error).message}</p> : null}
      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
            <tr>
              <th className="px-3 py-2">NF</th>
              <th className="px-3 py-2">Emissão</th>
              <th className="px-3 py-2">{tipo === "saida" ? "Cliente" : "Fornecedor"}</th>
              <th className="px-3 py-2 text-right">Valor</th>
              <th className="px-3 py-2">Situação</th>
              <th className="px-3 py-2">{tipo === "saida" ? "Pedido de venda" : "Pedido de compra"}</th>
              <th className="px-3 py-2">DANFE</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.bling_id} className="border-t border-slate-100">
                <td className="px-3 py-2 font-medium">
                  {r.numero}
                  {r.propria && tipo === "entrada" ? (
                    <span className="ml-1 text-xs text-slate-400">(própria)</span>
                  ) : null}
                </td>
                <td className="px-3 py-2">{r.data ? formatShortDate(r.data) : "—"}</td>
                <td className="px-3 py-2">{r.contato ?? "—"}</td>
                <td className="px-3 py-2 text-right">{r.valor != null ? fmtBRL(r.valor) : "—"}</td>
                <td className="px-3 py-2">
                  <span className={r.situacao === "Cancelada" ? "text-red-600" : ""}>{r.situacao}</span>
                </td>
                <td className="px-3 py-2">
                  {r.vinculo_href ? (
                    <Link className="text-brand-700 hover:underline" href={r.vinculo_href}>
                      {r.vinculo}
                    </Link>
                  ) : (
                    <span className="text-amber-700">sem vínculo</span>
                  )}
                </td>
                <td className="px-3 py-2">
                  {r.link_danfe ? (
                    <a className="text-brand-700 hover:underline" href={r.link_danfe} target="_blank" rel="noreferrer">
                      abrir
                    </a>
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
            ))}
            {!q.isLoading && rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-3 py-8 text-center text-slate-500">
                  Nenhuma nota no período.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {tipo === "entrada" ? (
        <p className="text-xs text-slate-500">
          Aparecem aqui as notas de fornecedor já manifestadas no Bling. A ligação com o PC é feita pela
          sincronização diária (7h30).
        </p>
      ) : null}
    </div>
  );
}

export default function NotasFiscaisPage() {
  const { data: me } = useMe();
  const { canMenu } = usePermissions();
  const allowed = me?.role === "admin" || canMenu("faturamento") || canMenu("purchasing");
  const [tab, setTab] = useState<"saida" | "entrada">("saida");
  const [dias, setDias] = useState(60);

  if (!allowed) {
    return (
      <AppPage title="Notas fiscais" width="wide">
        <p className="py-12 text-center text-slate-600">Sem permissão para ver as notas fiscais.</p>
      </AppPage>
    );
  }

  return (
    <AppPage
      title="Notas fiscais"
      description="NF-e emitidas e recebidas, lidas direto do Bling."
      width="wide"
      density="comfortable"
      actions={
        <select
          className="h-9 rounded-md border border-slate-300 bg-white px-2 text-sm"
          value={dias}
          onChange={(e) => setDias(Number(e.target.value))}
        >
          <option value={30}>Últimos 30 dias</option>
          <option value={60}>Últimos 60 dias</option>
          <option value={120}>Últimos 120 dias</option>
          <option value={365}>Últimos 12 meses</option>
        </select>
      }
    >
      <Tabs value={tab} onValueChange={(v) => setTab(v as "saida" | "entrada")}>
        <TabsList>
          <TabsTrigger value="saida">Emitidas (saída)</TabsTrigger>
          <TabsTrigger value="entrada">Recebidas (entrada)</TabsTrigger>
        </TabsList>
        <TabsContent value="saida">
          <NotasTable tipo="saida" dias={dias} />
        </TabsContent>
        <TabsContent value="entrada">
          <NotasTable tipo="entrada" dias={dias} />
        </TabsContent>
      </Tabs>
    </AppPage>
  );
}
