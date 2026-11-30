-- Motivo da falha da HD Central (revisao semanal 30/11: o painel nao mostrava por que falhou).
alter table public.eventos_hd add column if not exists motivo_falha text;
