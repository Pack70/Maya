-- MAYA · assinaturas, pagamentos e afiliados. Dinheiro sempre em centavos.
-- Todas as regras financeiras vivem aqui; o servidor só chama funções (p jsonb) -> jsonb.
create table users(
  id uuid primary key default gen_random_uuid(), name text not null, email text not null unique,
  email_key text not null, pass_hash text not null, role text not null default 'user' check(role in('user','admin')),
  visitor text, ip_hash text, created_at timestamptz not null default now());
create table sessions(token_hash text primary key, user_id uuid not null references users on delete cascade, expires_at timestamptz not null);
create table settings(key text primary key, value jsonb not null);
insert into settings values ('rules', jsonb_build_object(
  'default_rate_bps',3000,'attribution','last','cookie_days',60,'hold_days',30,'grace_days',3,
  'min_payout_cents',5000,'payout_days',jsonb_build_array(10,25),'payout_auto_approve',false,
  'payout_fee_cents',0,'payout_fee_bps',0,'affiliate_auto_approve',false,'block_same_ip',true,
  'gateway_fee_bps',500,'fixed_cost_cents',0,'ai_cost_per_message_cents',1,'default_gateway','cakto'));
create table gateways(id text primary key, enabled boolean not null default false, credentials text,
  methods text[] not null default '{}', updated_at timestamptz not null default now());
insert into gateways(id,methods) values('cakto','{credit_card,pix}'),('mercadopago','{credit_card,account_money}'),('stripe','{credit_card}');
create table plans(id serial primary key, name text not null, price_cents int not null check(price_cents>=100),
  monthly_messages int not null check(monthly_messages>0), cakto_offer_id text, active boolean not null default true);
insert into plans(name,price_cents,monthly_messages) values('MAYA Pro',4990,1000);
create table affiliates(id uuid primary key default gen_random_uuid(), user_id uuid not null unique references users,
  code text not null unique, status text not null default 'pending' check(status in('pending','approved','rejected','blocked')),
  rate_bps int check(rate_bps between 0 and 9000), created_at timestamptz not null default now());
create table campaigns(id serial primary key, name text not null, rate_bps int not null check(rate_bps between 0 and 9000),
  starts_at timestamptz not null, ends_at timestamptz not null check(ends_at>starts_at), active boolean not null default true);
create table clicks(id uuid primary key default gen_random_uuid(), affiliate_id uuid not null references affiliates,
  visitor text, ip_hash text, source text, created_at timestamptz not null default now());
create index on clicks(affiliate_id);
create table referrals(customer_id uuid primary key references users, affiliate_id uuid not null references affiliates,
  click_id uuid, campaign_rate_bps int, source text, status text not null default 'active' check(status in('active','blocked')),
  block_reason text, created_at timestamptz not null default now());
create index on referrals(affiliate_id);
create table subscriptions(id uuid primary key default gen_random_uuid(), user_id uuid not null references users,
  plan_id int not null references plans, price_cents int not null, gateway text not null references gateways,
  provider_id text, offer_id text, status text not null default 'pending' check(status in('pending','active','past_due','suspended','canceled')),
  period_end timestamptz, canceled_at timestamptz, created_at timestamptz not null default now(), unique(gateway,provider_id));
create index on subscriptions(user_id);
create table payments(id uuid primary key default gen_random_uuid(), subscription_id uuid not null references subscriptions,
  gateway text not null, provider_id text not null, amount_cents int not null, refunded_cents int not null default 0,
  status text not null, affiliate_id uuid references affiliates, rate_bps int, paid_at timestamptz,
  created_at timestamptz not null default now(), unique(gateway,provider_id));
create index on payments(subscription_id); create index on payments(paid_at);
create table payout_methods(affiliate_id uuid primary key references affiliates, type text not null check(type in('pix','bank')), data jsonb not null);
create table payouts(id uuid primary key default gen_random_uuid(), affiliate_id uuid not null references affiliates,
  amount_cents int not null, fee_cents int not null, method jsonb not null, request_key text not null,
  status text not null check(status in('requested','approved','paid','rejected')), note text, receipt text,
  created_at timestamptz not null default now(), paid_at timestamptz, unique(affiliate_id,request_key));
-- Razão imutável: saldo = soma das linhas. Pendente = linhas com available_at no futuro.
create table ledger(id bigserial primary key, affiliate_id uuid not null references affiliates,
  payment_id uuid references payments, payout_id uuid references payouts,
  type text not null check(type in('commission','reversal','restore','payout','payout_return')),
  amount_cents int not null check(amount_cents<>0), available_at timestamptz not null default now(),
  created_at timestamptz not null default now());
create index on ledger(affiliate_id,available_at); create index on ledger(payment_id);
create table audit(id bigserial primary key, actor uuid, action text not null, data jsonb, created_at timestamptz not null default now());
-- avisos de gateways que não reenviam: guardados e reprocessados até dar certo
create table inbox(id bigserial primary key, gateway text not null, payload jsonb not null, attempts int not null default 0,
  next_at timestamptz not null default now(), done_at timestamptz, error text, created_at timestamptz not null default now());
create index on inbox(next_at) where done_at is null;
create table messages(id bigserial primary key, user_id uuid not null references users, role text not null, content text not null,
  created_at timestamptz not null default now());
create index on messages(user_id,created_at);

create function forbid_change() returns trigger language plpgsql as $$ begin raise exception 'registro imutável: lance um ajuste'; end $$;
create trigger ledger_immutable before update or delete on ledger for each row execute function forbid_change();
create trigger audit_immutable before update or delete on audit for each row execute function forbid_change();

create function fail(msg text) returns void language plpgsql as $$ begin raise exception '%', msg using errcode='P0001'; end $$;
create function rules() returns jsonb language sql stable as $$ select value from settings where key='rules' $$;
create function log_it(actor uuid, action text, data jsonb) returns void language sql as $$ insert into audit(actor,action,data) values(actor,action,data) $$;

-- ───── contas ─────
create function user_create(p jsonb) returns jsonb language plpgsql as $$
declare u users; c clicks; a affiliates; au users; r jsonb := rules(); why text; camp int;
begin
  if exists(select 1 from users where email=p->>'email') then perform fail('E-mail já cadastrado'); end if;
  insert into users(name,email,email_key,pass_hash,visitor,ip_hash,role) values(p->>'name',p->>'email',p->>'email_key',
    p->>'pass_hash',p->>'visitor',p->>'ip_hash',coalesce(p->>'role','user')) returning * into u;
  if p->>'click_id' is not null then
    select * into c from clicks where id=(p->>'click_id')::uuid and created_at > now() - make_interval(days=>(r->>'cookie_days')::int);
  end if;
  if c.id is not null then select * into a from affiliates where id=c.affiliate_id and status='approved';
  elsif coalesce(p->>'code','')<>'' then select * into a from affiliates where code=upper(p->>'code') and status='approved';
  end if;
  if a.id is not null then
    select * into au from users where id=a.user_id;
    why := case when au.email_key=u.email_key then 'mesmo e-mail do afiliado'
                when au.visitor is not null and au.visitor=u.visitor then 'mesmo navegador do afiliado'
                when (r->>'block_same_ip')::boolean and au.ip_hash=u.ip_hash then 'mesmo IP do afiliado' end;
    select max(rate_bps) into camp from campaigns where active and now() between starts_at and ends_at;
    insert into referrals(customer_id,affiliate_id,click_id,campaign_rate_bps,source,status,block_reason)
    values(u.id,a.id,c.id,camp,coalesce(c.source,'código'),case when why is null then 'active' else 'blocked' end,why);
  end if;
  return jsonb_build_object('id',u.id,'role',u.role);
end $$;
create function user_auth(p jsonb) returns jsonb language sql as $$
  select coalesce((select jsonb_build_object('id',id,'pass_hash',pass_hash) from users where email=p->>'email'),'null') $$;
create function session_create(p jsonb) returns jsonb language sql as $$
  delete from sessions where expires_at<now();
  insert into sessions values(p->>'token_hash',(p->>'user_id')::uuid,now()+interval '30 days') returning 'true'::jsonb $$;
create function session_delete(p jsonb) returns jsonb language sql as $$ delete from sessions where token_hash=p->>'token_hash'; select 'true'::jsonb $$;

create function has_access(uid uuid) returns subscriptions language sql stable as $$
  select s.* from subscriptions s where s.user_id=uid and s.status not in('pending','suspended')
    and s.period_end + make_interval(days=> case when s.status='canceled' then 0 else (rules()->>'grace_days')::int end) > now()
  order by s.period_end desc limit 1 $$;

create function me(p jsonb) returns jsonb language plpgsql as $$
declare u users; s subscriptions; acc subscriptions; a affiliates;
begin
  select u2.* into u from sessions x join users u2 on u2.id=x.user_id where x.token_hash=p->>'token_hash' and x.expires_at>now();
  if u.id is null then return 'null'; end if;
  acc := has_access(u.id);
  select * into s from subscriptions where user_id=u.id order by (status in('active','past_due')) desc, created_at desc limit 1;
  select * into a from affiliates where user_id=u.id;
  return jsonb_build_object('id',u.id,'name',u.name,'email',u.email,'role',u.role,'access',acc.id is not null,
    'subscription', case when s.id is null then null else to_jsonb(s)||jsonb_build_object('plan',(select name from plans where id=s.plan_id)) end,
    'affiliate', case when a.id is null then null else jsonb_build_object('id',a.id,'status',a.status,'code',a.code) end);
end $$;

-- ───── planos, gateways, assinaturas ─────
create function public_info(p jsonb) returns jsonb language sql as $$
  select jsonb_build_object(
    'plans',coalesce((select jsonb_agg(to_jsonb(x) order by price_cents) from plans x where active),'[]'),
    'gateways',coalesce((select jsonb_agg(jsonb_build_object('id',id,'methods',methods,'default',id=rules()->>'default_gateway')
        order by id<>rules()->>'default_gateway') from gateways where enabled and credentials is not null),'[]')) $$;
create function gateway_get(p jsonb) returns jsonb language sql as $$ select coalesce((select to_jsonb(g) from gateways g where id=p->>'id'),'null') $$;

create function sub_create(p jsonb) returns jsonb language plpgsql as $$
declare pl plans; g gateways; s subscriptions; uid uuid := (p->>'user_id')::uuid;
begin
  perform pg_advisory_xact_lock(hashtext('sub'||uid::text));
  if exists(select 1 from subscriptions where user_id=uid and status in('active','past_due','suspended')) then
    perform fail('Você já tem uma assinatura. Cancele-a antes de assinar outra.'); end if;
  select * into pl from plans where id=(p->>'plan_id')::int and active; if pl.id is null then perform fail('Plano indisponível'); end if;
  select * into g from gateways where id=coalesce(p->>'gateway',rules()->>'default_gateway') and enabled and credentials is not null;
  if g.id is null then perform fail('Pagamento indisponível no momento'); end if;
  if g.id='cakto' and coalesce(pl.cakto_offer_id,'')='' then perform fail('Este plano ainda não está disponível'); end if;
  insert into subscriptions(user_id,plan_id,price_cents,gateway,offer_id)
    values(uid,pl.id,pl.price_cents,g.id,case when g.id='cakto' then pl.cakto_offer_id end) returning * into s;
  return to_jsonb(s)||jsonb_build_object('plan',pl.name,'methods',g.methods,'credentials',g.credentials);
end $$;
create function sub_link(p jsonb) returns jsonb language sql as $$
  update subscriptions set provider_id=p->>'provider_id' where id=(p->>'id')::uuid and provider_id is null returning 'true'::jsonb $$;
create function sub_get(p jsonb) returns jsonb language sql as $$
  select coalesce((select to_jsonb(s)||jsonb_build_object('credentials',g.credentials) from subscriptions s join gateways g on g.id=s.gateway
    where case when p->>'id' is not null then s.id=(p->>'id')::uuid
      when p->>'payment_id' is not null then s.id=(select subscription_id from payments where gateway=p->>'gateway' and provider_id=p->>'payment_id') else s.gateway=p->>'gateway' and s.provider_id=p->>'provider_id' end),'null') $$;
create function inbox_add(p jsonb) returns jsonb language sql as $$
  insert into inbox(gateway,payload) values(p->>'gateway',p->'payload') returning to_jsonb(id) $$;
-- reserva avisos vencidos (espera crescente; desiste depois de 30 tentativas)
create function inbox_take(p jsonb) returns jsonb language sql as $$
  with due as (select id from inbox where done_at is null and attempts<30 and next_at<=now() order by id limit 10 for update skip locked),
  taken as (update inbox i set attempts=attempts+1, next_at=now()+make_interval(mins=>least(attempts*attempts+1,360))
    from due where i.id=due.id returning i.id,i.gateway,i.payload)
  select coalesce(jsonb_agg(to_jsonb(taken)),'[]') from taken $$;
create function inbox_done(p jsonb) returns jsonb language sql as $$
  update inbox set done_at=case when p->>'error' is null then now() end, error=p->>'error' where id=(p->>'id')::bigint;
  select 'true'::jsonb $$;
-- status vindo do gateway ou do admin: active | past_due | suspended | canceled
create function sub_status(p jsonb) returns jsonb language plpgsql as $$
declare s subscriptions; st text := p->>'status';
begin
  select * into s from subscriptions where id=(p->>'id')::uuid for update;
  if s.id is null or s.status='canceled' or s.status=st then return 'false'; end if;
  -- só um pagamento aprovado tira a assinatura de "pending"; admin pode reativar uma suspensa
  if st in('active','past_due') and (s.status='pending' or (s.status='suspended' and p->>'actor' is null)) then return 'false'; end if;
  update subscriptions set status=st, canceled_at=case when st='canceled' then now() end where id=s.id;
  perform log_it((p->>'actor')::uuid,'assinatura.'||st,jsonb_build_object('subscription',s.id,'antes',s.status));
  return 'true';
end $$;

-- ───── pagamentos e comissões ─────
-- Recebe o ESTADO ATUAL da cobrança no gateway e reconcilia. Repetir ou receber fora de ordem não duplica nada.
create function payment_apply(p jsonb) returns jsonb language plpgsql as $$
declare s subscriptions; pay payments; ref referrals; a affiliates; r jsonb := rules();
  st text := p->>'status'; amt int := (p->>'amount_cents')::int; ret int := coalesce((p->>'refunded_cents')::int,0);
  first_ok boolean; target int := 0; cur int; rel timestamptz;
begin
  select * into s from subscriptions where id=(p->>'subscription_id')::uuid for update;
  if s.id is null or s.gateway<>p->>'gateway' then perform fail('Assinatura desconhecida'); end if;
  select * into pay from payments where gateway=s.gateway and provider_id=p->>'provider_id' for update;
  if pay.id is null then
    insert into payments(subscription_id,gateway,provider_id,amount_cents,status) values(s.id,s.gateway,p->>'provider_id',amt,'pending') returning * into pay;
  elsif pay.subscription_id<>s.id then perform fail('Cobrança pertence a outra assinatura');
  end if;
  ret := least(greatest(ret,0),amt);
  if st='approved' and ret=amt then st := 'refunded'; end if;
  first_ok := st='approved' and pay.paid_at is null;
  -- um aviso atrasado de pendência/recusa nunca desfaz uma cobrança já paga
  if pay.paid_at is not null and st in('pending','rejected') then return jsonb_build_object('ignored',true); end if;
  if first_ok then
    select * into ref from referrals where customer_id=s.user_id and status='active';
    if ref.customer_id is not null then
      select * into a from affiliates where id=ref.affiliate_id and status='approved';
      if a.id is not null then
        pay.affiliate_id := a.id;
        pay.rate_bps := greatest(coalesce(a.rate_bps,(r->>'default_rate_bps')::int), coalesce(ref.campaign_rate_bps,0));
      end if;
    end if;
    pay.paid_at := coalesce((p->>'paid_at')::timestamptz,now());
    update subscriptions set period_end=greatest(coalesce(period_end,pay.paid_at),pay.paid_at)+interval '1 month',
      status=case when status in('canceled','suspended') then status else 'active' end where id=s.id;
  elsif st='rejected' then
    update subscriptions set status='past_due' where id=s.id and status='active';
  end if;
  update payments set status=st, amount_cents=amt, refunded_cents=case when st in('refunded','charged_back') then amt else ret end,
    affiliate_id=pay.affiliate_id, rate_bps=pay.rate_bps, paid_at=pay.paid_at where id=pay.id;
  if pay.affiliate_id is not null then
    if st='approved' then target := round(round(amt*pay.rate_bps/10000.0) * (amt-ret) / amt); end if;
    select coalesce(sum(amount_cents),0), min(available_at) into cur, rel from ledger where payment_id=pay.id;
    rel := coalesce(rel, pay.paid_at + make_interval(days=>(r->>'hold_days')::int));
    if target<>cur then
      insert into ledger(affiliate_id,payment_id,type,amount_cents,available_at) values(pay.affiliate_id,pay.id,
        case when first_ok then 'commission' when target<cur then 'reversal' else 'restore' end, target-cur, rel);
    end if;
  end if;
  perform log_it(null,'pagamento.'||st,jsonb_build_object('payment',pay.id,'valor',amt,'estornado',ret));
  return jsonb_build_object('payment_id',pay.id,'status',st);
end $$;

-- ───── afiliados ─────
create function balances(aid uuid) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'pending',coalesce(sum(amount_cents) filter(where available_at>now()),0),
    'available',coalesce(sum(amount_cents) filter(where available_at<=now()),0),
    'earned',coalesce(sum(amount_cents) filter(where type in('commission','reversal','restore')),0),
    'received',(select coalesce(sum(amount_cents-fee_cents),0) from payouts where affiliate_id=aid and status='paid'))
  from ledger where affiliate_id=aid $$;
create function next_pay_date() returns date language sql stable as $$
  select min(d)::date from generate_series(current_date, current_date+62, interval '1 day') d
  where extract(day from d)::int in (select value::int from jsonb_array_elements_text(rules()->'payout_days')) $$;

create function affiliate_apply(p jsonb) returns jsonb language plpgsql as $$
declare a affiliates;
begin
  insert into affiliates(user_id,code,status) values((p->>'user_id')::uuid, upper(substr(md5(gen_random_uuid()::text),1,8)),
    case when (rules()->>'affiliate_auto_approve')::boolean then 'approved' else 'pending' end)
  on conflict(user_id) do nothing;
  select * into a from affiliates where user_id=(p->>'user_id')::uuid; return to_jsonb(a);
end $$;
create function click_record(p jsonb) returns jsonb language plpgsql as $$
declare a affiliates; cid uuid;
begin
  select * into a from affiliates where code=upper(p->>'code') and status='approved';
  if a.id is null then return 'null'; end if;
  -- repetição do mesmo visitante em 1h não conta como clique novo
  select id into cid from clicks where affiliate_id=a.id and visitor=p->>'visitor' and created_at>now()-interval '1 hour' limit 1;
  if cid is null then
    insert into clicks(affiliate_id,visitor,ip_hash,source) values(a.id,p->>'visitor',p->>'ip_hash',p->>'source') returning id into cid;
  end if;
  return jsonb_build_object('click_id',cid,'attribution',rules()->>'attribution','cookie_days',(rules()->>'cookie_days')::int);
end $$;
create function my_affiliate(uid uuid) returns affiliates language plpgsql as $$
declare a affiliates; begin
  select * into a from affiliates where user_id=uid; if a.id is null or a.status<>'approved' then perform fail('Cadastro de afiliado não aprovado'); end if;
  return a; end $$;
create function affiliate_dashboard(p jsonb) returns jsonb language plpgsql as $$
declare a affiliates := my_affiliate((p->>'user_id')::uuid); clk int; ind int; buyers int;
begin
  select count(*) into clk from clicks where affiliate_id=a.id;
  select count(*) into ind from referrals where affiliate_id=a.id and status='active';
  select count(distinct s.user_id) into buyers from payments x join subscriptions s on s.id=x.subscription_id where x.affiliate_id=a.id;
  return jsonb_build_object('code',a.code,'rate_bps',coalesce(a.rate_bps,(rules()->>'default_rate_bps')::int),
    'clicks',clk,'referred',ind,'buyers',buyers,'conversion', case when ind=0 then 0 else round(100.0*buyers/ind,1) end,
    'active',(select count(*) from referrals r where r.affiliate_id=a.id and r.status='active' and (has_access(r.customer_id)).id is not null),
    'sales',(select count(*) from payments where affiliate_id=a.id and status='approved'),
    'balance',balances(a.id),'next_payment',next_pay_date(),'min_payout_cents',(rules()->>'min_payout_cents')::int,
    'hold_days',(rules()->>'hold_days')::int,'fee_cents',(rules()->>'payout_fee_cents')::int,'fee_bps',(rules()->>'payout_fee_bps')::int,
    'method',(select to_jsonb(m) from payout_methods m where affiliate_id=a.id),
    'ledger',coalesce((select jsonb_agg(x) from (select type,amount_cents,available_at,created_at from ledger where affiliate_id=a.id order by id desc limit 100) x),'[]'),
    'payouts',coalesce((select jsonb_agg(x) from (select amount_cents,fee_cents,status,note,receipt,created_at,paid_at from payouts where affiliate_id=a.id order by created_at desc limit 50) x),'[]'));
end $$;
create function payout_method_set(p jsonb) returns jsonb language plpgsql as $$
declare a affiliates := my_affiliate((p->>'user_id')::uuid);
begin
  insert into payout_methods values(a.id,p->>'type',p->'data') on conflict(affiliate_id) do update set type=excluded.type,data=excluded.data;
  perform log_it((p->>'user_id')::uuid,'saque.dados_alterados',jsonb_build_object('affiliate',a.id));
  return 'true';
end $$;
create function payout_request(p jsonb) returns jsonb language plpgsql as $$
declare a affiliates := my_affiliate((p->>'user_id')::uuid); r jsonb := rules(); amt int := (p->>'amount_cents')::int;
  m payout_methods; fee int; po payouts;
begin
  perform pg_advisory_xact_lock(hashtext('wallet'||a.id::text));
  select * into po from payouts where affiliate_id=a.id and request_key=p->>'request_key';
  if po.id is not null then return to_jsonb(po); end if;
  select * into m from payout_methods where affiliate_id=a.id;
  if m.affiliate_id is null then perform fail('Cadastre uma forma de recebimento'); end if;
  if amt is null or amt < (r->>'min_payout_cents')::int then perform fail('Valor abaixo do mínimo de saque'); end if;
  if amt > (balances(a.id)->>'available')::int then perform fail('Saldo disponível insuficiente'); end if;
  fee := (r->>'payout_fee_cents')::int + round(amt*(r->>'payout_fee_bps')::int/10000.0);
  if fee>=amt then perform fail('Valor não cobre a taxa de saque'); end if;
  insert into payouts(affiliate_id,amount_cents,fee_cents,method,request_key,status)
    values(a.id,amt,fee,to_jsonb(m),p->>'request_key',case when (r->>'payout_auto_approve')::boolean then 'approved' else 'requested' end) returning * into po;
  insert into ledger(affiliate_id,payout_id,type,amount_cents) values(a.id,po.id,'payout',-amt);
  perform log_it((p->>'user_id')::uuid,'saque.solicitado',jsonb_build_object('payout',po.id,'valor',amt));
  return to_jsonb(po);
end $$;

-- ───── administração ─────
create function admin_payout(p jsonb) returns jsonb language plpgsql as $$
declare po payouts; st text := p->>'status';
begin
  select * into po from payouts where id=(p->>'id')::uuid for update;
  if po.id is null then perform fail('Saque não encontrado'); end if;
  if not ((po.status='requested' and st in('approved','rejected')) or (po.status='approved' and st in('paid','rejected'))) then
    perform fail('Mudança de status não permitida'); end if;
  if st='paid' and coalesce(trim(p->>'receipt'),'')='' then perform fail('Informe o identificador do comprovante'); end if;
  if st='paid' and (balances(po.affiliate_id)->>'available')::int < 0 then
    perform fail('Saldo negativo por estorno: recuse este saque'); end if;
  update payouts set status=st, note=p->>'note', receipt=p->>'receipt', paid_at=case when st='paid' then now() end where id=po.id;
  if st='rejected' then insert into ledger(affiliate_id,payout_id,type,amount_cents) values(po.affiliate_id,po.id,'payout_return',po.amount_cents); end if;
  perform log_it((p->>'actor')::uuid,'saque.'||st,jsonb_build_object('payout',po.id));
  return 'true';
end $$;
create function admin_affiliate(p jsonb) returns jsonb language plpgsql as $$
begin
  update affiliates set status=coalesce(p->>'status',status),
    rate_bps=case when p ? 'rate_bps' then (p->>'rate_bps')::int else rate_bps end where id=(p->>'id')::uuid;
  perform log_it((p->>'actor')::uuid,'afiliado.alterado',p-'actor'); return 'true';
end $$;
create function admin_referral(p jsonb) returns jsonb language plpgsql as $$
begin
  update referrals set status=p->>'status', block_reason=case when p->>'status'='blocked' then 'bloqueado pelo administrador' end
    where customer_id=(p->>'id')::uuid;
  perform log_it((p->>'actor')::uuid,'indicacao.'||(p->>'status'),jsonb_build_object('customer',p->>'id')); return 'true';
end $$;
create function admin_rules(p jsonb) returns jsonb language plpgsql as $$
begin
  if p ? 'rules' then
    update settings set value=value||(p->'rules') where key='rules';
    perform log_it((p->>'actor')::uuid,'regras.alteradas',p->'rules');
  end if;
  return rules();
end $$;
create function admin_plan(p jsonb) returns jsonb language plpgsql as $$
begin
  if p->>'id' is null then insert into plans(name,price_cents,monthly_messages,cakto_offer_id)
    values(p->>'name',(p->>'price_cents')::int,(p->>'monthly_messages')::int,p->>'cakto_offer_id');
  else update plans set name=p->>'name',price_cents=(p->>'price_cents')::int,monthly_messages=(p->>'monthly_messages')::int,cakto_offer_id=p->>'cakto_offer_id',
    active=(p->>'active')::boolean where id=(p->>'id')::int; end if;
  perform log_it((p->>'actor')::uuid,'plano.salvo',p-'actor'); return 'true';
end $$;
create function admin_campaign(p jsonb) returns jsonb language plpgsql as $$
begin
  if p->>'id' is null then insert into campaigns(name,rate_bps,starts_at,ends_at)
    values(p->>'name',(p->>'rate_bps')::int,(p->>'starts_at')::timestamptz,(p->>'ends_at')::timestamptz);
  else update campaigns set active=(p->>'active')::boolean where id=(p->>'id')::int; end if;
  perform log_it((p->>'actor')::uuid,'campanha.salva',p-'actor'); return 'true';
end $$;
create function admin_gateway(p jsonb) returns jsonb language plpgsql as $$
begin
  update gateways set enabled=(p->>'enabled')::boolean, methods=array(select jsonb_array_elements_text(p->'methods')),
    credentials=coalesce(p->>'credentials',credentials), updated_at=now() where id=p->>'id';
  if (p->>'default')::boolean then update settings set value=value||jsonb_build_object('default_gateway',p->>'id') where key='rules'; end if;
  perform log_it((p->>'actor')::uuid,'gateway.alterado',jsonb_build_object('id',p->>'id','enabled',p->>'enabled','novas_credenciais',p->>'credentials' is not null));
  return 'true';
end $$;

create function admin_list(p jsonb) returns jsonb language plpgsql stable as $$
declare k text := p->>'kind'; q text; out jsonb; off int := greatest(coalesce((p->>'page')::int,0),0)*50;
begin
  q := case k
   when 'affiliates' then 'select a.id,u.name,u.email,a.code,a.status,a.rate_bps,a.created_at,
      (select count(*) from referrals r where r.affiliate_id=a.id) referred, balances(a.id) balance
      from affiliates a join users u on u.id=a.user_id order by (a.status=''pending'') desc, a.created_at desc'
   when 'referrals' then 'select r.customer_id id,c.name customer,c.email,u.name affiliate,r.source,r.status,r.block_reason,r.created_at,
      (select s.status from subscriptions s where s.user_id=r.customer_id order by s.created_at desc limit 1) subscription
      from referrals r join users c on c.id=r.customer_id join affiliates a on a.id=r.affiliate_id join users u on u.id=a.user_id order by r.created_at desc'
   when 'commissions' then 'select l.id,u.name affiliate,l.type,l.amount_cents,l.available_at,l.created_at,c.email customer
      from ledger l join affiliates a on a.id=l.affiliate_id join users u on u.id=a.user_id left join payments x on x.id=l.payment_id
      left join subscriptions s on s.id=x.subscription_id left join users c on c.id=s.user_id order by l.id desc'
   when 'payouts' then 'select p.id,u.name affiliate,p.amount_cents,p.fee_cents,p.method,p.status,p.receipt,p.note,p.created_at,p.paid_at
      from payouts p join affiliates a on a.id=p.affiliate_id join users u on u.id=a.user_id order by (p.status in(''requested'',''approved'')) desc,p.created_at desc'
   when 'payments' then 'select x.id,u.email,x.gateway,x.provider_id,x.amount_cents,x.refunded_cents,x.status,x.paid_at,x.created_at
      from payments x join subscriptions s on s.id=x.subscription_id join users u on u.id=s.user_id order by x.created_at desc'
   when 'subscriptions' then 'select s.id,u.email,pl.name plan,s.price_cents,s.gateway,s.status,s.period_end,s.created_at
      from subscriptions s join users u on u.id=s.user_id join plans pl on pl.id=s.plan_id order by s.created_at desc'
   when 'plans' then 'select * from plans order by id'
   when 'campaigns' then 'select * from campaigns order by id desc'
   when 'gateways' then 'select id,enabled,methods,credentials is not null configured,id=rules()->>''default_gateway'' "default" from gateways order by id'
   when 'inbox' then 'select id,gateway,created_at,attempts,done_at,error from inbox order by (done_at is null) desc,id desc'
   when 'audit' then 'select a.id,a.created_at,coalesce(u.email,''sistema'') actor,a.action,a.data from audit a left join users u on u.id=a.actor order by a.id desc'
  end;
  if q is null then perform fail('Lista desconhecida'); end if;
  execute format('select coalesce(jsonb_agg(t),''[]'') from (select * from (%s) z limit 50 offset %s) t', q, off) into out;
  return out;
end $$;

-- mês corrente no fuso de São Paulo
create function admin_overview(p jsonb) returns jsonb language plpgsql stable as $$
declare m0 timestamptz := date_trunc('month', now() at time zone 'America/Sao_Paulo') at time zone 'America/Sao_Paulo';
  r jsonb := rules(); rev bigint; aff_rev bigint; comm bigint; msgs bigint;
begin
  select coalesce(sum(amount_cents-refunded_cents),0), coalesce(sum(amount_cents-refunded_cents) filter(where affiliate_id is not null),0)
    into rev, aff_rev from payments where paid_at>=m0;
  select coalesce(sum(l.amount_cents),0) into comm from ledger l join payments x on x.id=l.payment_id where x.paid_at>=m0;
  select count(*) into msgs from messages where role='assistant' and created_at>=m0;
  return jsonb_build_object('revenue',rev,'affiliate_revenue',aff_rev,'commissions_month',comm,
    'mrr',(select coalesce(sum(price_cents),0) from subscriptions where status='active' and period_end>now()),
    'active',(select count(*) from subscriptions where status='active' and period_end>now()),
    'new',(select count(*) from (select s.user_id from payments x join subscriptions s on s.id=x.subscription_id where x.paid_at is not null group by 1 having min(x.paid_at)>=m0) t),
    'canceled',(select count(*) from subscriptions where canceled_at>=m0 and period_end is not null),
    'commissions_total',(select coalesce(sum(amount_cents),0) from ledger where type in('commission','reversal','restore')),
    'commissions_pending',(select coalesce(sum(amount_cents),0) from ledger where available_at>now()),
    'payouts_paid',(select coalesce(sum(amount_cents-fee_cents),0) from payouts where status='paid'),
    'payouts_open',(select count(*) from payouts where status in('requested','approved')),
    'profit', rev - round(rev*(r->>'gateway_fee_bps')::int/10000.0) - comm - msgs*(r->>'ai_cost_per_message_cents')::numeric - (r->>'fixed_cost_cents')::bigint,
    'history',(select jsonb_agg(jsonb_build_object('month',to_char(d,'MM/YY'),'revenue',(select coalesce(sum(amount_cents-refunded_cents),0) from payments
        where to_char(paid_at at time zone 'America/Sao_Paulo','MM/YY')=to_char(d,'MM/YY'))) order by d)
      from generate_series(date_trunc('month',now())-interval '5 months',date_trunc('month',now()),interval '1 month') d));
end $$;

-- ───── assistente ─────
create function chat_context(p jsonb) returns jsonb language plpgsql as $$
declare uid uuid := (p->>'user_id')::uuid; s subscriptions := has_access(uid); lim int; used int;
begin
  select monthly_messages into lim from plans where id=s.plan_id;
  select count(*) into used from messages where user_id=uid and role='user' and created_at>date_trunc('month',now());
  return jsonb_build_object('access',s.id is not null,'limit',coalesce(lim,0),'used',used,
    'history',coalesce((select jsonb_agg(jsonb_build_object('role',role,'content',content) order by id)
      from (select * from messages where user_id=uid order by id desc limit 20) t),'[]'));
end $$;
create function chat_save(p jsonb) returns jsonb language sql as $$
  insert into messages(user_id,role,content) values((p->>'user_id')::uuid,'user',p->>'question'),((p->>'user_id')::uuid,'assistant',p->>'answer');
  select 'true'::jsonb $$;

-- ───── permissões: nada acessível pelas chaves públicas do Supabase ─────
do $$ declare t record; begin
  for t in select tablename from pg_tables where schemaname='public' loop execute format('alter table public.%I enable row level security',t.tablename); end loop;
  revoke execute on all functions in schema public from public;
  if exists(select 1 from pg_roles where rolname='service_role') then
    revoke execute on all functions in schema public from anon, authenticated;
    revoke all on all tables in schema public from anon, authenticated;
    grant execute on all functions in schema public to service_role;
  end if;
end $$;
-- fixa o caminho de busca de todas as funções
do $$ declare f record; begin
  for f in select oid::regprocedure as sig from pg_proc where pronamespace='public'::regnamespace loop
    execute format('alter function %s set search_path = public, pg_temp', f.sig);
  end loop;
end $$;
