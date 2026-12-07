begin;
do $$
declare
  a uuid:=gen_random_uuid(); other uuid:=gen_random_uuid();
  joan uuid; beer uuid; outside uuid; bought uuid; combined_name uuid;
  operation uuid:=gen_random_uuid(); result jsonb;
begin
  insert into auth.users(id) values(a),(other);
  perform public.server_tx_create_household(a,gen_random_uuid(),'Shopping edit','A');
  perform public.server_tx_create_household(other,gen_random_uuid(),'Other shopping','B');
  joan:=(public.server_tx_add_shopping_item(a,gen_random_uuid(),'ジョアン','undecided',null,null,null)->>'shopping_item_id')::uuid;
  beer:=(public.server_tx_add_shopping_item(a,gen_random_uuid(),'いいビール','undecided',null,null,null)->>'shopping_item_id')::uuid;
  outside:=(public.server_tx_add_shopping_item(other,gen_random_uuid(),'ジョアン','undecided',null,null,null)->>'shopping_item_id')::uuid;
  result:=public.server_tx_edit_line_shopping_list(a,operation,array['サランラップ'],array['ジョアンといいビール']);
  if result is distinct from '{"status":"updated","added":["サランラップ"],"removed":["ジョアン","いいビール"]}'::jsonb
    or result is distinct from public.server_tx_edit_line_shopping_list(a,operation,array['サランラップ'],array['ジョアンといいビール'])
    or (select count(*) from public.shopping_items where title='サランラップ' and created_by=a)<>1
    or (select count(*) from public.shopping_items where id in (joan,beer) and status='cancelled' and purchased_at is null)<>2
    or (select status from public.shopping_items where id=outside)<>'wanted'
    or exists(select 1 from public.shopping_events where shopping_item_id in (joan,beer) and event_type='purchased') then
    raise exception 'FAIL combined shopping intent, scope, or replay: %',result;
  end if;

  bought:=(public.server_tx_add_shopping_item(a,gen_random_uuid(),'注文品','undecided',null,null,null)->>'shopping_item_id')::uuid;
  perform public.server_tx_shopping_action_v2(a,gen_random_uuid(),bought,'ordered',1,null);
  result:=public.server_tx_edit_line_shopping_list(a,gen_random_uuid(),array['追加しない品'],array['注文品']);
  if result->>'status'<>'needs_item' or exists(select 1 from public.shopping_items where title='追加しない品')
    or (select status from public.shopping_items where id=bought)<>'ordered' then raise exception 'FAIL ordered item or partial write'; end if;

  combined_name:=(public.server_tx_add_shopping_item(a,gen_random_uuid(),'塩と胡椒セット','undecided',null,null,null)->>'shopping_item_id')::uuid;
  result:=public.server_tx_edit_line_shopping_list(a,gen_random_uuid(),'{}',array['塩と胡椒セット']);
  if result->'removed'<>'["塩と胡椒セット"]'::jsonb or (select status from public.shopping_items where id=combined_name)<>'cancelled' then
    raise exception 'FAIL exact combined name';
  end if;
  perform public.server_tx_add_shopping_item(a,gen_random_uuid(),'パン','undecided',null,null,null);
  perform public.server_tx_add_shopping_item(a,gen_random_uuid(),'パン','undecided',null,null,null);
  result:=public.server_tx_edit_line_shopping_list(a,gen_random_uuid(),'{}',array['パン']);
  if result->>'status'<>'needs_item' or (select count(*) from public.shopping_items where title='パン' and status='wanted')<>2 then raise exception 'FAIL ambiguous name'; end if;

  if has_function_privilege('authenticated','public.server_tx_edit_line_shopping_list(uuid,uuid,text[],text[])','execute')
    or not has_function_privilege('service_role','public.server_tx_edit_line_shopping_list(uuid,uuid,text[],text[])','execute') then raise exception 'FAIL batch grants'; end if;
end $$;
rollback;
