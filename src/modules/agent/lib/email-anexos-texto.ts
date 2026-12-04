/** Extração de texto de anexo de e-mail (sem IMAP, testável sozinho). Texto = DADO, nunca instrução. */

const MAX_TEXTO = 60_000;

const ext = (nome: string) => (nome.split(".").pop() ?? "").toLowerCase();

/** Texto do anexo. PDF (unpdf), CSV/TXT/XML/JSON. Planilha e imagem: sem leitor por enquanto. */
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
    if (["xls", "xlsx", "xlsm", "ods"].includes(e) || /sheet|excel/i.test(tipo)) {
      return { leitura: "sem_leitor (planilha: falta biblioteca de leitura)", texto: null };
    }
    return { leitura: "sem_leitor", texto: null };
  } catch (err) {
    return { leitura: `erro: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`, texto: null };
  }
}

