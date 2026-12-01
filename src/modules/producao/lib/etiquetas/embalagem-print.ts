/**
 * Etiqueta de embalagem (volume) 100×150 mm — mesmo layout usado na Cold Control PV-22 (11/11/2026).
 * O usuário informa quantas peças vão por volume; o sistema divide o item em volumes
 * (ex.: 14 peças, 5 por volume → 5 + 5 + 4) com a faixa de séries de cada caixa.
 */
import { PRINT_SCRIPT } from "./label-print";

export type VolumeData = {
  volume: number;
  totalVolumes: number;
  codigo: string;
  descricao: string;
  quantidade: number;
  serieIni: number;
  serieFim: number;
  lote: string;
  cliente: string | null;
  pedido: string;
  pedidoCliente: string | null;
  logoDataUrl: string | null;
  qrDataUrl: string;
  empresa: string;
  site: string;
};

const esc = (v: unknown) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** Divide a quantidade em volumes: [5,5,4] para 14 com 5 por volume. */
export function dividirVolumes(quantidade: number, porVolume: number): number[] {
  const q = Math.max(1, Math.floor(quantidade));
  const n = Math.max(1, Math.min(q, Math.floor(porVolume) || q));
  const out: number[] = [];
  for (let r = q; r > 0; r -= n) out.push(Math.min(n, r));
  return out;
}

export const EMBALAGEM_CSS = `*{box-sizing:border-box}@page{size:100mm 150mm;margin:0}html,body{margin:0;padding:0;width:100mm;font-family:Arial,Helvetica,sans-serif;color:#000}
.s{width:100mm;height:150mm;padding:4mm;display:flex;flex-direction:column;border:0.6mm solid #000;page-break-after:always;overflow:hidden}.s:last-child{page-break-after:auto}
.h{display:flex;justify-content:space-between;align-items:center;border-bottom:0.5mm solid #000;padding-bottom:2.5mm;margin-bottom:2.5mm}
.h img{height:20mm}.h .lt{font-size:6mm;font-weight:800}.v{border:0.6mm solid #000;padding:1mm 3mm;text-align:center}.vk{font-size:2.8mm;font-weight:700;letter-spacing:.3mm}.vn{font-size:12mm;font-weight:800;line-height:1}.vt{font-size:3mm;font-weight:700}
.m{font-size:3.6mm;line-height:1.45;margin-bottom:3mm}.m b{font-weight:800}
table{width:100%;border-collapse:collapse}th,td{border:0.3mm solid #000;padding:1.5mm;font-size:3.3mm;text-align:left;vertical-align:top}th{background:#000;color:#fff;font-size:2.8mm;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.c{font-weight:800;display:block}.q{text-align:center;width:14mm;font-weight:800;font-size:4.5mm}
.f{margin-top:auto;border-top:0.5mm solid #000;padding-top:2.5mm;display:flex;align-items:center;gap:3mm}.f img{width:24mm;height:24mm}
.fb{flex:1;text-align:center}.fb1{font-size:4mm;font-weight:800}.fb2{font-size:2.8mm;margin-top:1mm}.fr{font-size:3.4mm;font-weight:800;text-align:center;border:0.4mm solid #000;padding:1.2mm;margin-top:2mm}
.etiqueta-print-root{margin:0;padding:0}`;

export function volumeHtml(d: VolumeData): string {
  const logo = d.logoDataUrl ? `<img src="${d.logoDataUrl}" alt="">` : `<div class="lt">${esc(d.empresa)}</div>`;
  const series = d.serieIni === d.serieFim ? `Série ${d.serieIni}` : `Séries ${d.serieIni} a ${d.serieFim}`;
  return `<div class="s"><div class="h">${logo}<div class="v"><div class="vk">VOLUME</div><div class="vn">${d.volume}</div><div class="vt">de ${d.totalVolumes}</div></div></div>
<div class="m">${d.cliente ? `<div><b>Cliente:</b> ${esc(d.cliente)}</div>` : ""}<div><b>PV:</b> ${esc(d.pedido)}${d.pedidoCliente ? ` &nbsp; <b>Pedido:</b> ${esc(d.pedidoCliente)}` : ""}</div></div>
<table><thead><tr><th>Descrição</th><th class="q">Qtd</th></tr></thead><tbody><tr><td><span class="c">${esc(d.codigo)}</span>${esc(d.descricao)}<br><span style="font-size:2.9mm">${series} · Lote ${esc(d.lote)}</span></td><td class="q">${d.quantidade}</td></tr></tbody></table>
<div class="fr">FRÁGIL · NÃO EMPILHAR PESO</div>
<div class="f"><img src="${d.qrDataUrl}" alt=""><div class="fb"><div class="fb1">${esc(d.empresa.toUpperCase())}</div><div class="fb2">${esc(d.site)}<br>Manual de instalação e troca de filtro no QR</div></div></div></div>`;
}

export function volumesDocHtml(list: VolumeData[], withPrint: boolean, title = "Embalagem"): string {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${EMBALAGEM_CSS}</style></head><body><div class="etiqueta-print-root">${list.map(volumeHtml).join("")}</div>${withPrint ? PRINT_SCRIPT : ""}</body></html>`;
}

/** Imprime num iframe escondido (sem pop-up), igual às outras etiquetas. */
export function printVolumesInIframe(list: VolumeData[], title: string): void {
  const html = volumesDocHtml(list, true, title);
  document.getElementById("hd-embalagem-print-frame")?.remove();
  const frame = document.createElement("iframe");
  frame.id = "hd-embalagem-print-frame";
  frame.setAttribute("aria-hidden", "true");
  Object.assign(frame.style, { position: "fixed", right: "0", bottom: "0", width: "0", height: "0", border: "0", visibility: "hidden" });
  document.body.appendChild(frame);
  const doc = frame.contentWindow?.document;
  if (!doc) throw new Error("Não foi possível preparar a impressão.");
  doc.open();
  doc.write(html);
  doc.close();
  window.setTimeout(() => frame.remove(), 10 * 60_000);
}
