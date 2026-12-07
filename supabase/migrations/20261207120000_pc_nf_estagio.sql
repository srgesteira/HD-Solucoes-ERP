-- PC em 2 estágios (pedido do Helder 07/12/2026):
--   1) "Recebido – aguardando NF": material chegou, entra no estoque, conta a pagar fica como PREVISÃO.
--   2) "Faturado – NF lançada": NF registrada, previsão vira conta real com o vencimento da NF.
-- O status do PC continua 'received' nos dois casos; o estágio fica em nf_status.
-- nf_status NULL = legado (recebido antes desta mudança) → tratado como NF lançada.

alter table public.purchase_orders
  add column if not exists nf_status text,
  add column if not exists nf_numero text,
  add column if not exists nf_data date,
  add column if not exists nf_valor numeric(14,2),
  add column if not exists nf_lancada_em timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'purchase_orders_nf_status_check'
  ) then
    alter table public.purchase_orders
      add constraint purchase_orders_nf_status_check
      check (nf_status is null or nf_status in ('aguardando', 'lancada'));
  end if;
end $$;

create index if not exists purchase_orders_nf_aguardando
  on public.purchase_orders (tenant_id)
  where nf_status = 'aguardando';

comment on column public.purchase_orders.nf_status is
  'Estágio fiscal do recebimento: aguardando (material chegou, sem NF; AP em previsão) | lancada (NF registrada; AP real). NULL = legado.';
