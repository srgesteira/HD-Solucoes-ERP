/**
 * Etiqueta de embalagem (volume) 100×50 mm + uma etiqueta FRÁGIL 100×50 junto de cada volume.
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

export const EMBALAGEM_CSS = `*{box-sizing:border-box}@page{size:100mm 50mm;margin:0}html,body{margin:0;padding:0;width:100mm;font-family:Arial,Helvetica,sans-serif;color:#000}
.s{width:100mm;height:50mm;padding:2mm 2.5mm;display:flex;gap:2mm;page-break-after:always;overflow:hidden}.s:last-child{page-break-after:auto}
.l{flex:1;min-width:0;display:flex;flex-direction:column;gap:0.6mm}
.top{display:flex;align-items:center;gap:2mm;border-bottom:0.4mm solid #000;padding-bottom:1mm}
.top img{height:9mm}.top .lt{font-size:4mm;font-weight:800}.cli{font-size:2.7mm;font-weight:700;line-height:1.15;flex:1;min-width:0}
.cod{font-size:3.6mm;font-weight:800;line-height:1.1}.desc{font-size:2.9mm;font-weight:700;line-height:1.15;max-height:6.8mm;overflow:hidden}
.inf{font-size:2.6mm;font-weight:700;line-height:1.25}
.r{width:27mm;display:flex;flex-direction:column;align-items:center;justify-content:space-between}
.v{width:100%;border:0.6mm solid #000;text-align:center;padding:0.6mm 0}.vk{font-size:2.4mm;font-weight:800;letter-spacing:.3mm}.vn{font-size:9mm;font-weight:800;line-height:1}.vt{font-size:2.6mm;font-weight:800}
.qt{font-size:3mm;font-weight:800;text-align:center}.r img{width:15mm;height:15mm}
.fg{width:100mm;height:50mm;padding:2.5mm;page-break-after:always;overflow:hidden;display:flex;align-items:center;gap:3mm}.fg:last-child{page-break-after:auto}
.fg svg{width:26mm;height:40mm;flex:0 0 26mm}.fgt{flex:1;text-align:center;border:0.8mm solid #000;padding:2mm 1mm}
.fg1{font-size:13mm;font-weight:900;letter-spacing:.6mm;line-height:1}.fg2{font-size:3.4mm;font-weight:800;margin-top:1.5mm}.fg3{font-size:3mm;font-weight:700;margin-top:1mm}
.etiqueta-print-root{margin:0;padding:0}`;

const TACA_SVG = `<svg viewBox="0 0 26 40" xmlns="http://www.w3.org/2000/svg"><path d="M5 2h16l-1 11c-.6 5-3.4 8-7 8s-6.4-3-7-8z" fill="#000"/><path d="M12 13l3-4-2-2 3-3" stroke="#fff" stroke-width="1.2" fill="none"/><rect x="12" y="21" width="2" height="12" fill="#000"/><rect x="6" y="33" width="14" height="2.5" rx="1" fill="#000"/></svg>`;

export function volumeHtml(d: VolumeData): string {
  const logo = d.logoDataUrl ? `<img src="${d.logoDataUrl}" alt="">` : `<div class="lt">${esc(d.empresa)}</div>`;
  const series = d.serieIni === d.serieFim ? `SÉRIE ${d.serieIni}` : `SÉRIES ${d.serieIni} A ${d.serieFim}`;
  const ped = [`PV: ${esc(d.pedido)}`, d.pedidoCliente ? `PED.: ${esc(d.pedidoCliente)}` : ""].filter(Boolean).join(" · ");
  return `<div class="s"><div class="l"><div class="top">${logo}<div class="cli">${esc(d.cliente ?? "")}</div></div>
<div class="cod">${esc(d.codigo)}</div><div class="desc">${esc(d.descricao)}</div>
<div class="inf">${ped}</div><div class="inf">${series} · LOTE: ${esc(d.lote)}</div></div>
<div class="r"><div class="v"><div class="vk">VOLUME</div><div class="vn">${d.volume}</div><div class="vt">DE ${d.totalVolumes}</div></div>
<div class="qt">QTD: ${d.quantidade} PÇ</div><img src="${d.qrDataUrl}" alt=""></div></div>`;
}

/** Etiqueta "FRÁGIL" 100×50 — sai uma junto com cada etiqueta de volume. */
export function fragilHtml(): string {
  return `<div class="fg">${TACA_SVG}<div class="fgt"><div class="fg1">FRÁGIL</div><div class="fg2">MANUSEAR COM CUIDADO</div><div class="fg3">NÃO EMPILHAR PESO</div></div></div>`;
}

export function volumesDocHtml(list: VolumeData[], withPrint: boolean, title = "Embalagem"): string {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${EMBALAGEM_CSS}</style></head><body><div class="etiqueta-print-root">${list.map((v) => volumeHtml(v) + fragilHtml()).join("")}</div>${withPrint ? PRINT_SCRIPT : ""}</body></html>`;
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
