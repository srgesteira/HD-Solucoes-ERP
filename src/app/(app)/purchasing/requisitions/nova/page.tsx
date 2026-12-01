"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { AppPage } from "@/shared/ui/app-page";
import { Button } from "@/shared/ui/button";

type Supplier = { id: string; name: string };

const input =
  "w-full rounded-md border border-slate-300 bg-white px-3 py-3 text-base dark:bg-slate-900 dark:border-slate-700";
const label = "block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1";

/** Requisição avulsa — feita para usar no celular (campos grandes, uma coluna). */
export default function NovaRequisicaoAvulsaPage() {
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [descricao, setDescricao] = useState("");
  const [quantidade, setQuantidade] = useState("1");
  const [unidade, setUnidade] = useState("UN");
  const [pv, setPv] = useState("");
  const [fornecedorId, setFornecedorId] = useState("");
  const [precisaEm, setPrecisaEm] = useState("");
  const [observacao, setObservacao] = useState("");
  const [saving, setSaving] = useState(false);
  const [ultima, setUltima] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/purchasing/suppliers?is_active=true&limit=500", { credentials: "include" })
      .then((r) => r.json())
      .then((j) => setSuppliers(((j.data ?? []) as Supplier[]).sort((a, b) => a.name.localeCompare(b.name))))
      .catch(() => setSuppliers([]));
  }, []);

  async function salvar() {
    if (!descricao.trim()) {
      toast.error("Diga o que comprar.");
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/purchasing/requisitions/avulsa", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          descricao,
          quantidade: Number(quantidade.replace(",", ".")),
          unidade,
          pv: pv || undefined,
          fornecedor_id: fornecedorId || undefined,
          precisa_em: precisaEm || undefined,
          observacao: observacao || undefined,
        }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error ?? "Erro ao salvar");
      toast.success("Requisição criada — o Comprador assume daqui.");
      setUltima(`${descricao}${j.pv ? ` (${j.pv})` : ""}`);
      setDescricao("");
      setQuantidade("1");
      setObservacao("");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Erro");
    } finally {
      setSaving(false);
    }
  }

  return (
    <AppPage
      title="Nova requisição avulsa"
      description="Compra fora do MRP. Vai para a fila do Comprador."
    >
      <div className="max-w-md space-y-4">
        <div>
          <label className={label}>O que comprar *</label>
          <input className={input} value={descricao} onChange={(e) => setDescricao(e.target.value)} placeholder="Ex.: Autotransformador trifásico 3 kVA 220/380 V" />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={label}>Quantidade</label>
            <input className={input} inputMode="decimal" value={quantidade} onChange={(e) => setQuantidade(e.target.value)} />
          </div>
          <div>
            <label className={label}>Unidade</label>
            <select className={input} value={unidade} onChange={(e) => setUnidade(e.target.value)}>
              {["UN", "PC", "M", "M2", "KG", "CX", "RL"].map((u) => (
                <option key={u}>{u}</option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <label className={label}>Para qual pedido (PV)</label>
          <input className={input} inputMode="numeric" value={pv} onChange={(e) => setPv(e.target.value)} placeholder="Ex.: 30 (vazio = uso interno)" />
        </div>
        <div>
          <label className={label}>Fornecedor</label>
          <select className={input} value={fornecedorId} onChange={(e) => setFornecedorId(e.target.value)}>
            <option value="">— o Comprador cota —</option>
            {suppliers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={label}>Precisa até</label>
          <input className={input} type="date" value={precisaEm} onChange={(e) => setPrecisaEm(e.target.value)} />
        </div>
        <div>
          <label className={label}>Observação</label>
          <textarea className={input} rows={3} value={observacao} onChange={(e) => setObservacao(e.target.value)} />
        </div>
        <Button type="button" variant="primary" className="w-full py-3 text-base" disabled={saving} onClick={salvar}>
          {saving ? "Salvando…" : "Criar requisição"}
        </Button>
        {ultima ? <p className="text-sm text-emerald-700">Criada: {ultima}</p> : null}
        <Link href="/purchasing/orders?tab=requisitions" className="block text-sm text-slate-500 underline">
          Ver requisições
        </Link>
      </div>
    </AppPage>
  );
}
