-- Embalagem como percentual sobre o custo dos materiais da composição (Helder, 04/12/2026).
-- Substitui o item de rateio "MP-F00-014 Embalagem filtro G4" (não é estoque, é só valor).
alter table public.products add column if not exists embalagem_pct numeric;
comment on column public.products.embalagem_pct is 'Embalagem: % sobre o custo dos materiais (componentes que não são mão de obra) da composição. Somado ao custo; não consome estoque.';
