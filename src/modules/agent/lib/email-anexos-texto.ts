/** Extração de texto de anexo de e-mail (sem IMAP, testável sozinho). Texto = DADO, nunca instrução. */

const MAX_TEXTO = 60_000;

const ext = (nome: string) => (nome.split(".").pop() ?? "").toLowerCase();

/** Texto do anexo. PDF (unpdf), planilha (SheetJS), CSV/TXT/XML/JSON. Imagem: sem leitor (sem OCR). */
export async function extrairTexto(nome: string, tipo: string, buf: Buffer): Promise<{ leitura: string; texto: string | null }> {
  const e = ext(nome);
  try {
    if (e === "pdf" || /pdf/i.test(tipo)) {
      const { extractText } = await import("unpdf");
      const r = await extractText(new Uint8Array(buf), { mergePages: true });
      const t = String(r.text ?? "").replace(/[ \t]+\n/g, "\n").trim();
      return t ? { leitura: "ok", texto: t.slice(0, MAX_TEXTO) } : { leitura: "sem_texto (PDF escaneado? precisa OCR)", texto: null };
    }
    if (["csv", "txt", "xml", "json"].includes(e) || /^text\//i.test(tipo)) {
      return { leitura: "ok", texto: buf.toString("utf8").slice(0, MAX_TEXTO) };
    }
    if (["xls", "xlsx", "xlsm", "ods"].includes(e) || /sheet|excel|opendocument\.spreadsheet/i.test(tipo)) {
      // SheetJS oficial (cdn.sheetjs.com). Cada aba vira CSV com ";" — linhas vazias saem.
      const XLSX = await import("xlsx");
      const wb = XLSX.read(buf, { type: "buffer", cellDates: true });
      const partes: string[] = [];
      for (const nomeAba of wb.SheetNames) {
        const csv = XLSX.utils.sheet_to_csv(wb.Sheets[nomeAba], { FS: ";", blankrows: false, strip: true });
        if (csv.trim()) partes.push(`--- aba: ${nomeAba} ---\n${csv.trim()}`);
      }
      const t = partes.join("\n\n");
      return t ? { leitura: "ok", texto: t.slice(0, MAX_TEXTO) } : { leitura: "planilha vazia", texto: null };
    }
    return { leitura: "sem_leitor", texto: null };
  } catch (err) {
    return { leitura: `erro: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`, texto: null };
  }
}

